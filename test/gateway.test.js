import test from 'node:test';
import assert from 'node:assert/strict';
import { createGatewayServer } from '../src/server.js';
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
