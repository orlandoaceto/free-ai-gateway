import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGatewayServer, loadEnvFile } from '../src/server.js';
import { extractJson } from '../src/router.js';
import { buildProviders } from '../src/providers.js';

function makeMockResponse(status, body, headers = {}) {
  const headerMap = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headerMap.get(k.toLowerCase()) ?? null },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

function openaiReply(content, model = 'mock-model') {
  return {
    id: 'chatcmpl-test',
    object: 'chat.completion',
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 15, total_tokens: 25 },
  };
}

function sseChunk(content, model = 'gemini-3.5-flash') {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-test',
    object: 'chat.completion.chunk',
    model,
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  })}\n\n`;
}

function sseResponse(chunks) {
  async function* gen() {
    for (const chunk of chunks) yield Buffer.from(chunk);
  }
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => {
      throw new Error('text() should not be called for SSE responses');
    },
    body: gen(),
  };
}

async function startTestServer(opts) {
  const gw = createGatewayServer(opts);
  await new Promise((resolve) => gw.server.listen(0, '127.0.0.1', resolve));
  const { port } = gw.server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => gw.server.close(resolve)),
  };
}

test('extractJson handles plain JSON, markdown fences, and wrapped prose', () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('```json\n{"priority":"medium"}\n```'), { priority: 'medium' });
  assert.deepEqual(extractJson('Here is the result:\n{"ok":true}\nDone.'), { ok: true });
  assert.throws(() => extractJson('not json at all'));
});

test('fails over on 429 and caches subsequent identical request', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, model: body.model });
    // First provider (groq) returns 429
    if (url.includes('api.groq.com')) {
      return makeMockResponse(429, 'rate limit exceeded', { 'Retry-After': '60' });
    }
    // Second provider (gemini) succeeds
    if (url.includes('generativelanguage.googleapis.com')) {
      return makeMockResponse(
        200,
        openaiReply('{"category":"bug","priority":"high"}', 'gemini-3.5-flash')
      );
    }
    return makeMockResponse(500, 'unexpected');
  };

  const srv = await startTestServer({
    env: {
      GROQ_API_KEY: 'test-groq',
      GEMINI_API_KEY: 'test-gemini',
      ENABLE_KEYLESS_PROVIDERS: 'false',
      DEFAULT_CACHE_TTL_SEC: '300',
    },
    fetchImpl: mockFetch,
  });

  try {
    const reqBody = {
      app: 'helpdesk',
      task: 'json',
      json: true,
      prompt: 'Classify this support ticket.',
    };

    const r1 = await fetch(`${srv.baseUrl}/v1/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(reqBody),
    });
    const j1 = await r1.json();
    assert.equal(r1.status, 200);
    assert.equal(j1.ok, true);
    assert.equal(j1.provider, 'gemini');
    assert.equal(j1.cached, false);
    assert.deepEqual(j1.data, { category: 'bug', priority: 'high' });
    assert.equal(calls.length, 2); // groq 429 -> gemini 200

    // Second identical call should hit cache without calling upstream
    const r2 = await fetch(`${srv.baseUrl}/v1/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(reqBody),
    });
    const j2 = await r2.json();
    assert.equal(r2.status, 200);
    assert.equal(j2.cached, true);
    assert.deepEqual(j2.data, { category: 'bug', priority: 'high' });
    assert.equal(calls.length, 2); // unchanged!

    // Status reflects cooldown on groq and usage for helpdesk
    const st = await (await fetch(`${srv.baseUrl}/status`)).json();
    assert.equal(st.service, 'free-ai-gateway');
    assert.equal(st.usageByApp.helpdesk.requests, 2);
    assert.equal(st.usageByApp.helpdesk.cached, 1);
    const groqStatus = st.providers.find((p) => p.id === 'groq');
    assert.equal(groqStatus.stats.rateLimited, 1);
    assert.equal(groqStatus.cooldowns.length, 1);
  } finally {
    await srv.close();
  }
});

test('fails over when first provider returns invalid JSON in json mode', async () => {
  const mockFetch = async (url) => {
    if (url.includes('api.groq.com')) {
      return makeMockResponse(200, openaiReply('Sorry I cannot output JSON right now.'));
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      return makeMockResponse(200, openaiReply('```json\n{"total":42}\n```'));
    }
    return makeMockResponse(500, 'err');
  };

  const srv = await startTestServer({
    env: {
      GROQ_API_KEY: 'test-groq',
      GEMINI_API_KEY: 'test-gemini',
      ENABLE_KEYLESS_PROVIDERS: 'false',
    },
    fetchImpl: mockFetch,
  });

  try {
    const res = await fetch(`${srv.baseUrl}/v1/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: 'json', json: true, prompt: 'count' }),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.provider, 'gemini');
    assert.deepEqual(body.data, { total: 42 });
  } finally {
    await srv.close();
  }
});

test('OpenAI-compatible /v1/chat/completions works and respects GATEWAY_API_KEY', async () => {
  const mockFetch = async () => makeMockResponse(200, openaiReply('Daily report OK'));

  const srv = await startTestServer({
    env: {
      GROQ_API_KEY: 'test-groq',
      ENABLE_KEYLESS_PROVIDERS: 'false',
      GATEWAY_API_KEY: 'secret-123',
    },
    fetchImpl: mockFetch,
  });

  try {
    // Missing auth -> 401
    const unauth = await fetch(`${srv.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'smart', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(unauth.status, 401);

    // Valid auth -> 200
    const ok = await fetch(`${srv.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-123',
        'X-App': 'reports',
      },
      body: JSON.stringify({ model: 'smart', messages: [{ role: 'user', content: 'hi' }] }),
    });
    const data = await ok.json();
    assert.equal(ok.status, 200);
    assert.equal(data.choices[0].message.content, 'Daily report OK');
    assert.equal(data.x_gateway.provider, 'groq');
  } finally {
    await srv.close();
  }
});

test('buildProviders ignores boilerplate placeholder strings', () => {
  const providers = buildProviders({
    GROQ_API_KEY: '*insert your API key of Groq*',
    GEMINI_API_KEY: 'real-gemini-key',
    ENABLE_KEYLESS_PROVIDERS: 'false',
  });
  assert.equal(providers.groq.enabled, false);
  assert.equal(providers.groq.apiKey, '');
  assert.equal(providers.gemini.enabled, true);
  assert.equal(providers.gemini.apiKey, 'real-gemini-key');
});

test('failover stops after FAILOVER_MAX_ATTEMPTS', async () => {
  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    return makeMockResponse(500, 'boom');
  };

  const srv = await startTestServer({
    env: {
      GROQ_API_KEY: 'test-groq',
      GEMINI_API_KEY: 'test-gemini',
      ENABLE_KEYLESS_PROVIDERS: 'false',
      FAILOVER_MAX_ATTEMPTS: '2',
    },
    fetchImpl: mockFetch,
  });

  try {
    const res = await fetch(`${srv.baseUrl}/v1/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: 'fast', prompt: 'hi' }),
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.attempts.length, 2);
    assert.equal(calls, 2);
  } finally {
    await srv.close();
  }
});

test('failover stops after FAILOVER_TOTAL_TIMEOUT_MS', async () => {
  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 60));
    return makeMockResponse(500, 'boom');
  };

  const srv = await startTestServer({
    env: {
      GROQ_API_KEY: 'test-groq',
      GEMINI_API_KEY: 'test-gemini',
      ENABLE_KEYLESS_PROVIDERS: 'false',
      FAILOVER_TOTAL_TIMEOUT_MS: '20',
    },
    fetchImpl: mockFetch,
  });

  try {
    const res = await fetch(`${srv.baseUrl}/v1/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: 'fast', prompt: 'hi' }),
    });
    assert.equal(res.status, 503);
    assert.equal(calls, 1); // first attempt took 60ms, past the 20ms budget
  } finally {
    await srv.close();
  }
});

test('streaming returns SSE chunks and [DONE], failing over before the first chunk', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push(url);
    if (url.includes('api.groq.com')) {
      return makeMockResponse(500, 'groq down');
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      return sseResponse([sseChunk('Hello '), sseChunk('world'), 'data: [DONE]\n\n']);
    }
    return makeMockResponse(500, 'unexpected');
  };

  const srv = await startTestServer({
    env: {
      GROQ_API_KEY: 'test-groq',
      GEMINI_API_KEY: 'test-gemini',
      ENABLE_KEYLESS_PROVIDERS: 'false',
    },
    fetchImpl: mockFetch,
  });

  try {
    const res = await fetch(`${srv.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'fast',
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
      }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    const text = await res.text();
    assert.match(text, /Hello /);
    assert.match(text, /world/);
    assert.match(text, /\[DONE\]/);
    assert.match(text, /finish_reason":\s*"stop"/);
    assert.equal(calls.length, 3); // groq x2 failed, gemini streamed
  } finally {
    await srv.close();
  }
});

test('non-streaming chat completions are cached on the second identical call', async () => {
  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    return makeMockResponse(200, openaiReply('Cached report'));
  };

  const srv = await startTestServer({
    env: {
      GROQ_API_KEY: 'test-groq',
      ENABLE_KEYLESS_PROVIDERS: 'false',
      DEFAULT_CACHE_TTL_SEC: '300',
    },
    fetchImpl: mockFetch,
  });

  try {
    const reqBody = {
      model: 'smart',
      messages: [{ role: 'user', content: 'give me the report' }],
    };
    const r1 = await fetch(`${srv.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-App': 'reports' },
      body: JSON.stringify(reqBody),
    });
    const j1 = await r1.json();
    assert.equal(r1.status, 200);
    assert.equal(j1.choices[0].message.content, 'Cached report');
    assert.equal(calls, 1);

    const r2 = await fetch(`${srv.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-App': 'reports' },
      body: JSON.stringify(reqBody),
    });
    const j2 = await r2.json();
    assert.equal(r2.status, 200);
    assert.equal(j2.choices[0].message.content, 'Cached report');
    assert.equal(j2.x_gateway.cached, true);
    assert.equal(calls, 1); // no second upstream call

    const st = await (await fetch(`${srv.baseUrl}/status`)).json();
    assert.equal(st.usageByApp.reports.requests, 2);
    assert.equal(st.usageByApp.reports.cached, 1);
  } finally {
    await srv.close();
  }
});

test('failed calls are recorded in usage', async () => {
  const mockFetch = async () => makeMockResponse(500, 'all down');

  const srv = await startTestServer({
    env: {
      GROQ_API_KEY: 'test-groq',
      ENABLE_KEYLESS_PROVIDERS: 'false',
    },
    fetchImpl: mockFetch,
  });

  try {
    const res = await fetch(`${srv.baseUrl}/v1/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app: 'failing-app', task: 'fast', prompt: 'hi' }),
    });
    assert.equal(res.status, 503);

    const st = await (await fetch(`${srv.baseUrl}/status`)).json();
    assert.equal(st.usageByApp['failing-app'].requests, 1);
    assert.equal(st.usageByApp['failing-app'].failed, 1);
  } finally {
    await srv.close();
  }
});

test('404 cools a route down for an hour and 401 disables the provider', async () => {
  const mockFetch = async (url) => {
    if (url.includes('api.groq.com')) {
      return makeMockResponse(404, 'model not found');
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      return makeMockResponse(401, 'bad key');
    }
    return makeMockResponse(500, 'unexpected');
  };

  const srv = await startTestServer({
    env: {
      GROQ_API_KEY: 'test-groq',
      GEMINI_API_KEY: 'test-gemini',
      ENABLE_KEYLESS_PROVIDERS: 'false',
    },
    fetchImpl: mockFetch,
  });

  try {
    const res = await fetch(`${srv.baseUrl}/v1/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: 'fast', prompt: 'hi' }),
    });
    assert.equal(res.status, 503);

    const st = await (await fetch(`${srv.baseUrl}/status`)).json();
    const groq = st.providers.find((p) => p.id === 'groq');
    // 404 -> 1h cooldown on both groq routes
    assert.ok(groq.cooldowns.length >= 1);
    assert.ok(groq.cooldowns.every((c) => c.retryInSec > 3000));
    const gemini = st.providers.find((p) => p.id === 'gemini');
    // 401 -> disabled for the session, surfaced in /status
    assert.equal(gemini.enabled, false);
    assert.equal(gemini.disabled, true);
    assert.equal(gemini.authFailed, true);
  } finally {
    await srv.close();
  }
});

test('loadEnvFile loads gateway.env without overwriting set vars', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-env-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'gateway.env'),
      '# comment\r\nGROQ_API_KEY=test-from-file\r\nQUOTED="hello world"\r\nEMPTY=\r\n',
      'utf8'
    );
    const env = { DATA_DIR: dir, GROQ_API_KEY: 'already-set' };
    loadEnvFile(env);
    assert.equal(env.GROQ_API_KEY, 'already-set'); // already set wins
    assert.equal(env.QUOTED, 'hello world'); // quotes stripped, CRLF tolerated
    assert.equal(env.EMPTY, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
