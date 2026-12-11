import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { buildProviders, TASK_PROFILES } from './providers.js';
import { FailoverRouter } from './router.js';
import { ResponseCache, UsageLogger } from './cache.js';

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

function sendJson(res, status, data, extraHeaders = {}) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        const err = new Error('Request body too large (max 1 MB)');
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('Invalid JSON request body');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

export function createGatewayServer({ env = process.env, fetchImpl = fetch } = {}) {
  const providers = buildProviders(env);
  const timeoutMs = Number(env.UPSTREAM_TIMEOUT_MS || 25000);
  const defaultCacheTtlSec = Number(env.DEFAULT_CACHE_TTL_SEC ?? 300);
  const gatewayApiKey = (env.GATEWAY_API_KEY || '').trim();
  const dataDir = (env.DATA_DIR || '').trim();

  const router = new FailoverRouter({ providers, timeoutMs, fetchImpl });
  const cache = new ResponseCache({ maxEntries: 500 });
  const usageLogger = new UsageLogger(dataDir);
  const startedAt = new Date().toISOString();

  function checkAuth(req) {
    if (!gatewayApiKey) return true;
    const auth = req.headers.authorization || '';
    return auth === `Bearer ${gatewayApiKey}`;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const method = req.method || 'GET';

    try {
      // Liveness probe (always unauthenticated on localhost)
      if (method === 'GET' && url.pathname === '/health') {
        const enabledProviders = Object.values(providers).filter((p) => p.enabled).map((p) => p.id);
        return sendJson(res, 200, {
          ok: true,
          service: 'free-ai-gateway',
          startedAt,
          enabledProviders,
          enabledCount: enabledProviders.length,
        });
      }

      if (!checkAuth(req)) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      }

      if (method === 'GET' && url.pathname === '/status') {
        return sendJson(res, 200, {
          ok: true,
          service: 'free-ai-gateway',
          startedAt,
          uptimeSec: Math.floor(process.uptime()),
          profiles: Object.keys(TASK_PROFILES),
          cache: cache.stats(),
          usageByApp: usageLogger.summary(),
          providers: router.getStatus(),
        });
      }

      if (method === 'GET' && url.pathname === '/v1/models') {
        const models = Object.keys(TASK_PROFILES).map((id) => ({
          id,
          object: 'model',
          owned_by: 'free-ai-gateway',
        }));
        return sendJson(res, 200, { object: 'list', data: models });
      }

      // Ergonomic completion endpoint with built-in caching and JSON extraction
      if (method === 'POST' && url.pathname === '/v1/complete') {
        const body = await readJsonBody(req);
        const app = String(body.app || req.headers['x-app'] || 'unknown').slice(0, 64);
        const task = body.task || (body.json ? 'json' : 'fast');
        const requireJson = Boolean(body.json);
        const cacheTtlSec =
          body.cacheTtlSec !== undefined ? Number(body.cacheTtlSec) : defaultCacheTtlSec;

        let messages = Array.isArray(body.messages) ? body.messages : null;
        if (!messages) {
          if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
            return sendJson(res, 400, { ok: false, error: 'Provide either "prompt" or "messages"' });
          }
          messages = [];
          const sys = body.system ? String(body.system) : '';
          const jsonHint = requireJson
            ? 'Respond ONLY with valid JSON. Do not include markdown fences or extra commentary.'
            : '';
          const fullSystem = [sys, jsonHint].filter(Boolean).join('\n\n');
          if (fullSystem) messages.push({ role: 'system', content: fullSystem });
          messages.push({ role: 'user', content: body.prompt });
        }

        const cacheKey = cache.makeKey({
          task,
          messages,
          json: requireJson,
          temperature: body.temperature,
          maxTokens: body.maxTokens,
        });

        if (cacheTtlSec > 0) {
          const hit = cache.get(cacheKey);
          if (hit) {
            usageLogger.record({
              app,
              task,
              provider: hit.provider,
              model: hit.model,
              cached: true,
              ok: true,
              latencyMs: 0,
            });
            return sendJson(res, 200, { ...hit, cached: true, latencyMs: 0 });
          }
        }

        const result = await router.complete({
          model: task,
          messages,
          temperature: body.temperature,
          maxTokens: body.maxTokens,
          requireJson,
        });

        const responsePayload = {
          ok: true,
          text: result.text,
          ...(requireJson ? { data: result.data } : {}),
          provider: result.provider,
          model: result.model,
          cached: false,
          latencyMs: result.latencyMs,
          attempts: result.attempts,
          usage: result.usage,
        };

        if (cacheTtlSec > 0) {
          cache.set(cacheKey, responsePayload, cacheTtlSec);
        }

        usageLogger.record({
          app,
          task,
          provider: result.provider,
          model: result.model,
          cached: false,
          ok: true,
          latencyMs: result.latencyMs,
          usage: result.usage,
        });

        return sendJson(res, 200, responsePayload);
      }

      // Standard OpenAI-compatible chat completions endpoint
      if (method === 'POST' && url.pathname === '/v1/chat/completions') {
        const body = await readJsonBody(req);
        const app = String(req.headers['x-app'] || body.user || 'openai-client').slice(0, 64);
        if (!Array.isArray(body.messages) || body.messages.length === 0) {
          return sendJson(res, 400, {
            error: { message: 'messages must be a non-empty array', type: 'invalid_request_error' },
          });
        }
        if (body.stream) {
          return sendJson(res, 400, {
            error: {
              message: 'stream=true is not supported yet; use non-streaming requests',
              type: 'invalid_request_error',
            },
          });
        }

        const requireJson = body.response_format?.type === 'json_object';
        const result = await router.complete({
          model: body.model || 'auto',
          messages: body.messages,
          temperature: body.temperature,
          maxTokens: body.max_tokens,
          requireJson,
          responseFormat: body.response_format || null,
        });

        usageLogger.record({
          app,
          task: body.model || 'auto',
          provider: result.provider,
          model: result.model,
          cached: false,
          ok: true,
          latencyMs: result.latencyMs,
          usage: result.usage,
        });

        return sendJson(
          res,
          200,
          {
            ...result.raw,
            x_gateway: {
              provider: result.provider,
              model: result.model,
              attempts: result.attempts,
              latencyMs: result.latencyMs,
            },
          },
          {
            'X-Gateway-Provider': result.provider,
            'X-Gateway-Model': result.model,
          }
        );
      }

      return sendJson(res, 404, { ok: false, error: `Route not found: ${method} ${url.pathname}` });
    } catch (err) {
      const status = err.status || 500;
      return sendJson(res, status, {
        ok: false,
        error: err.message || 'Internal server error',
        ...(err.attempts ? { attempts: err.attempts } : {}),
      });
    }
  });

  return { server, router, cache, usageLogger };
}

// Direct CLI entrypoint
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 3400);
  const { server } = createGatewayServer();
  server.listen(port, host, () => {
    console.log(`[free-ai-gateway] listening on http://${host}:${port}`);
  });
}
