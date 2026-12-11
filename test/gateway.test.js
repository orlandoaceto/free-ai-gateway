import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGatewayServer, loadEnvFile } from '../src/server.js';
import { extractJson, sanitizeExtra } from '../src/router.js';
import { UsageLogger } from '../src/cache.js';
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


test('providers no longer use the forbidden Requesty model or dead Kilo model', async () => {
  const { TASK_PROFILES } = await import('../src/providers.js');
  const all = Object.values(TASK_PROFILES).flat();
  assert.equal(all.filter((r) => r.provider === 'requesty' && r.model === 'nvidia/nemotron-3-ultra-550b-a55b').length, 0);
  assert.equal(all.filter((r) => r.provider === 'kilo' && r.model === 'baidu/ernie-5.5-flash-preview:free').length, 0);
  assert.ok(all.some((r) => r.provider === 'requesty' && r.model === 'google/gemma-4-31b-it'));
  assert.ok(all.some((r) => r.provider === 'kilo' && r.model === 'kilo-auto/free'));
});

test('sanitizeExtra forwards valid OpenAI params and drops invalid ones', () => {
  const extra = sanitizeExtra({
    top_p: 0.9,
    stop: ['\n', 'END'],
    presence_penalty: 0.5,
    frequency_penalty: -0.5,
    seed: 42,
    logprobs: true,
    top_logprobs: 3,
    tools: [{ type: 'function', function: { name: 'get_weather', parameters: {} } }],
    tool_choice: 'auto',
    model: 'should-be-ignored',
  });
  assert.deepEqual(extra, {
    top_p: 0.9,
    stop: ['\n', 'END'],
    presence_penalty: 0.5,
    frequency_penalty: -0.5,
    seed: 42,
    logprobs: true,
    top_logprobs: 3,
    tools: [{ type: 'function', function: { name: 'get_weather', parameters: {} } }],
    tool_choice: 'auto',
  });
  assert.deepEqual(sanitizeExtra({ top_p: 2, presence_penalty: 99, seed: 1.5, stop: 42, tools: 'nope' }), {});
  assert.deepEqual(sanitizeExtra(null), {});
});

test('chat completions forwards top_p/stop/tools to upstream and returns tool calls', async () => {
  const upstreamBodies = [];
  const toolReply = {
    id: 'chatcmpl-tool',
    object: 'chat.completion',
    model: 'mock-model',
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Recife"}' } }],
      },
      finish_reason: 'tool_calls',
    }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
  const mockFetch = async (url, init) => {
    upstreamBodies.push(JSON.parse(init.body));
    return makeMockResponse(200, toolReply);
  };
  const srv = await startTestServer({
    env: { GROQ_API_KEY: 'test-groq', ENABLE_KEYLESS_PROVIDERS: 'false' },
    fetchImpl: mockFetch,
  });
  try {
    const res = await fetch(`${srv.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'fast',
        messages: [{ role: 'user', content: 'weather?' }],
        top_p: 0.9,
        stop: ['END'],
        presence_penalty: 0.2,
        seed: 7,
        tools: [{ type: 'function', function: { name: 'get_weather', parameters: {} } }],
        tool_choice: 'auto',
        top_p_invalid: 5,
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.choices[0].message.tool_calls[0].function.name, 'get_weather');
    assert.equal(upstreamBodies.length, 1);
    const sent = upstreamBodies[0];
    assert.equal(sent.top_p, 0.9);
    assert.deepEqual(sent.stop, ['END']);
    assert.equal(sent.presence_penalty, 0.2);
    assert.equal(sent.seed, 7);
    assert.equal(sent.tools[0].function.name, 'get_weather');
    assert.equal(sent.tool_choice, 'auto');
    assert.equal(sent.top_p_invalid, undefined);
  } finally {
    await srv.close();
  }
});

test('UsageLogger restores totals from usage.jsonl and rotates oversized files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-usage-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'usage.jsonl'),
      JSON.stringify({ ts: '2026-12-11T00:00:00.000Z', app: 'reports', task: 'fast', provider: 'groq', model: 'm', cached: false, ok: true, latencyMs: 10, usage: { prompt_tokens: 5, completion_tokens: 7 } }) + '\n' +
      JSON.stringify({ ts: '2026-12-11T00:01:00.000Z', app: 'reports', task: 'fast', provider: 'groq', model: 'm', cached: true, ok: true, latencyMs: 0 }) + '\n' +
      'not json at all\n' +
      JSON.stringify({ ts: '2026-12-11T00:02:00.000Z', app: 'other', task: 'fast', provider: 'groq', model: 'm', cached: false, ok: false, latencyMs: 0 }) + '\n',
      'utf8'
    );
    const logger = new UsageLogger(dir);
    assert.deepEqual(logger.summary(), {
      reports: { requests: 2, cached: 1, failed: 0, promptTokens: 5, completionTokens: 7 },
      other: { requests: 1, cached: 0, failed: 1, promptTokens: 0, completionTokens: 0 },
    });

    // Rotation: tiny max size forces a rename on the next record.
    const small = new UsageLogger(dir, { maxFileBytes: 10 });
    small.record({ app: 'reports', task: 'fast', provider: 'groq', model: 'm', cached: false, ok: true, latencyMs: 1 });
    const rotated = fs.readdirSync(dir).filter((f) => f.startsWith('usage-') && f.endsWith('.jsonl'));
    assert.equal(rotated.length, 1);
    assert.ok(fs.statSync(path.join(dir, 'usage.jsonl')).size < 500);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('per-app daily limit returns 429 for new calls but cached hits still work', async () => {
  const mockFetch = async () => makeMockResponse(200, openaiReply('hello'));
  const srv = await startTestServer({
    env: {
      GROQ_API_KEY: 'test-groq',
      ENABLE_KEYLESS_PROVIDERS: 'false',
      PER_APP_DAILY_LIMIT: '1',
      DEFAULT_CACHE_TTL_SEC: '300',
    },
    fetchImpl: mockFetch,
  });
  try {
    const post = (prompt) => fetch(`${srv.baseUrl}/v1/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app: 'limited-app', task: 'fast', prompt }),
    });
    const r1 = await post('first prompt');
    assert.equal(r1.status, 200);
    const r2 = await post('a different prompt');
    assert.equal(r2.status, 429);
    const j2 = await r2.json();
    assert.match(j2.error, /daily limit/i);
    // Cached hit for the first prompt does not count against the limit.
    const r3 = await post('first prompt');
    assert.equal(r3.status, 200);
    assert.equal((await r3.json()).cached, true);
    const st = await (await fetch(`${srv.baseUrl}/status`)).json();
    assert.equal(st.perAppDailyLimit, 1);
    assert.equal(st.dailyUsage['limited-app'].used, 1);
  } finally {
    await srv.close();
  }
});

test('GET / returns the status dashboard HTML', async () => {
  const mockFetch = async () => makeMockResponse(200, openaiReply('hi'));
  const srv = await startTestServer({
    env: { GROQ_API_KEY: 'test-groq', ENABLE_KEYLESS_PROVIDERS: 'false' },
    fetchImpl: mockFetch,
  });
  try {
    const res = await fetch(`${srv.baseUrl}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    const html = await res.text();
    assert.match(html, /free-ai-gateway/);
    assert.match(html, /\/status/);
  } finally {
    await srv.close();
  }
});

test('streaming delivers tool calls in a final chunk with finish_reason tool_calls', async () => {
  const toolChunk = (delta) => `data: ${JSON.stringify({
    id: 'chatcmpl-test',
    object: 'chat.completion.chunk',
    model: 'mock-model',
    choices: [{ index: 0, delta, finish_reason: null }],
  })}\n\n`;
  const mockFetch = async () => sseResponse([
    toolChunk({ content: 'hi' }),
    toolChunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_wea', arguments: '{"city":' } }] }),
    toolChunk({ tool_calls: [{ index: 0, function: { name: 'ther', arguments: '"Recife"}' } }] }),
    'data: [DONE]\n\n',
  ]);
  const srv = await startTestServer({
    env: { GROQ_API_KEY: 'test-groq', ENABLE_KEYLESS_PROVIDERS: 'false' },
    fetchImpl: mockFetch,
  });
  try {
    const res = await fetch(`${srv.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'fast',
        messages: [{ role: 'user', content: 'weather?' }],
        stream: true,
        tools: [{ type: 'function', function: { name: 'get_weather', parameters: {} } }],
      }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /get_weather/);
    assert.match(text, /Recife/);
    assert.match(text, /"finish_reason":"tool_calls"/);
    assert.match(text, /\[DONE\]/);
  } finally {
    await srv.close();
  }
});
