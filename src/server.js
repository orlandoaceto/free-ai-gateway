import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { buildProviders, TASK_PROFILES } from './providers.js';
import { FailoverRouter, sanitizeExtra } from './router.js';
import { ResponseCache, UsageLogger } from './cache.js';

const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

/**
 * Zero-dependency .env loader for local `npm start` runs.
 * Reads key=value lines from DATA_DIR/gateway.env when DATA_DIR is set,
 * otherwise from ./gateway.env in the working directory.
 * Never overwrites variables that are already set (e.g. by systemd's
 * EnvironmentFile, the shell, or a test harness). Skips blank lines and
 * comments, strips surrounding quotes, and tolerates CRLF line endings.
 * Missing file = no-op.
 */
export function loadEnvFile(env = process.env) {
  const file = env.DATA_DIR
    ? path.join(env.DATA_DIR, 'gateway.env')
    : path.join(process.cwd(), 'gateway.env');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in env)) env[key] = value;
  }
}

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


// Self-contained status dashboard (GET /). No external assets: it fetches
// /status from the same origin and renders providers, cache and usage.
const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>free-ai-gateway</title>
<style>body{font-family:system-ui,sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem;color:#222}
h1{font-size:1.4rem}h2{font-size:1.1rem;margin-top:1.5rem}table{border-collapse:collapse;width:100%}
th,td{border:1px solid #ccc;padding:.35rem .5rem;text-align:left;font-size:.9rem}
th{background:#f0f0f0}.ok{color:green}.bad{color:#b00}.muted{color:#666;font-size:.85rem}
#err{color:#b00}</style></head>
<body><h1>free-ai-gateway</h1><p class="muted" id="meta">Loading…</p><p id="err"></p>
<h2>Providers</h2><table id="providers"><thead><tr><th>Provider</th><th>Enabled</th><th>OK</th><th>Rate-limited</th><th>Errors</th><th>Cooldowns</th></tr></thead><tbody></tbody></table>
<h2>Cache</h2><p id="cache"></p>
<h2>Usage by app</h2><table id="usage"><thead><tr><th>App</th><th>Requests</th><th>Cached</th><th>Failed</th><th>Prompt tokens</th><th>Completion tokens</th></tr></thead><tbody></tbody></table>
<p class="muted">Daily limit: <span id="limit"></span> · Auto-refreshes every 10s. <a href="/status">/status JSON</a></p>
<script>
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function load() {
  try {
    const key = new URLSearchParams(location.search).get('key');
    const res = await fetch('/status', key ? { headers: { Authorization: 'Bearer ' + key } } : {});
    if (!res.ok) { document.getElementById('err').textContent = 'Status returned HTTP ' + res.status + ' — add ?key=YOUR_GATEWAY_API_KEY to the URL if a key is set.'; return; }
    const d = await res.json();
    document.getElementById('meta').textContent = 'Uptime ' + d.uptimeSec + 's · started ' + esc(d.startedAt) + ' · profiles: ' + esc(d.profiles.join(', '));
    document.getElementById('cache').textContent = d.cache.entries + ' entries · ' + d.cache.hits + ' hits · ' + d.cache.misses + ' misses · hit rate ' + d.cache.hitRate;
    document.getElementById('limit').textContent = d.perAppDailyLimit > 0 ? d.perAppDailyLimit + ' upstream calls/app/day' : 'off (unlimited)';
    document.querySelector('#providers tbody').innerHTML = d.providers.map((p) =>
      '<tr><td>' + esc(p.id) + '</td><td class="' + (p.enabled ? 'ok' : 'bad') + '">' + (p.enabled ? 'yes' : 'no') + '</td><td>' + p.stats.ok + '</td><td>' + p.stats.rateLimited + '</td><td>' + p.stats.errors + '</td><td>' + esc(p.cooldowns.map((c) => c.model + ' (' + c.retryInSec + 's)').join(', ')) + '</td></tr>').join('');
    document.querySelector('#usage tbody').innerHTML = Object.entries(d.usageByApp).map(([app, u]) =>
      '<tr><td>' + esc(app) + '</td><td>' + u.requests + '</td><td>' + u.cached + '</td><td>' + u.failed + '</td><td>' + u.promptTokens + '</td><td>' + u.completionTokens + '</td></tr>').join('') || '<tr><td colspan="6">No usage yet</td></tr>';
  } catch (e) { document.getElementById('err').textContent = 'Could not load /status: ' + e.message; }
}
load(); setInterval(load, 10000);
</script></body></html>`;

export function createGatewayServer({ env = process.env, fetchImpl = fetch } = {}) {
  loadEnvFile(env);
  const providers = buildProviders(env);
  const timeoutMs = Number(env.UPSTREAM_TIMEOUT_MS || 25000);
  const totalTimeoutMs = Number(env.FAILOVER_TOTAL_TIMEOUT_MS || 90000);
  const maxAttempts = Number(env.FAILOVER_MAX_ATTEMPTS || 6);
  const defaultCacheTtlSec = Number(env.DEFAULT_CACHE_TTL_SEC ?? 300);
  const gatewayApiKey = (env.GATEWAY_API_KEY || '').trim();
  const dataDir = (env.DATA_DIR || '').trim();

  const router = new FailoverRouter({ providers, timeoutMs, fetchImpl, totalTimeoutMs, maxAttempts });
  const cache = new ResponseCache({ maxEntries: 500 });
  const usageLogger = new UsageLogger(dataDir);
  const startedAt = new Date().toISOString();

  // Opt-in per-app daily limit (PER_APP_DAILY_LIMIT, 0 = off/unlimited).
  // Counts only non-cached upstream calls, per app, per UTC day. Cached
  // hits are free and never count against the limit.
  const perAppDailyLimit = Math.max(0, Math.floor(Number(env.PER_APP_DAILY_LIMIT || 0)));
  const dailyCounts = new Map(); // app -> { date: 'YYYY-MM-DD', used: n }
  function checkDailyLimit(app) {
    if (perAppDailyLimit <= 0) return true;
    const today = new Date().toISOString().slice(0, 10);
    const entry = dailyCounts.get(app);
    if (!entry || entry.date !== today) {
      dailyCounts.set(app, { date: today, used: 1 });
      return true;
    }
    if (entry.used >= perAppDailyLimit) return false;
    entry.used += 1;
    return true;
  }
  function dailyUsage() {
    return Object.fromEntries(dailyCounts.entries());
  }

  function checkAuth(req, url) {
    if (!gatewayApiKey) return true;
    const auth = req.headers.authorization || '';
    if (auth === `Bearer ${gatewayApiKey}`) return true;
    // Dashboard convenience: ?key=... lets a browser open GET / and /status
    // without setting an Authorization header. Only for the local dashboard.
    return url?.searchParams?.get('key') === gatewayApiKey;
  }

  // Record a failed upstream attempt so /status failed counts are real.
  function recordFailure({ app, task, provider, model, error }) {
    usageLogger.record({
      app,
      task,
      provider: provider || 'unknown',
      model: model || task,
      cached: false,
      ok: false,
      latencyMs: 0,
      error: String(error || 'upstream failed').slice(0, 200),
    });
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

      if (!checkAuth(req, url)) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      }

      if (method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(DASHBOARD_HTML);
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
          perAppDailyLimit,
          dailyUsage: dailyUsage(),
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

        // Sampling params are forwarded; tools are not (this endpoint
        // returns plain text/JSON, it has nowhere to put tool calls).
        const extra = sanitizeExtra({ ...body, tools: undefined, tool_choice: undefined });
        const cacheKey = cache.makeKey({
          task,
          messages,
          json: requireJson,
          temperature: body.temperature,
          maxTokens: body.maxTokens,
          extra,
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

        if (!checkDailyLimit(app)) {
          return sendJson(res, 429, { ok: false, error: `Per-app daily limit reached (${perAppDailyLimit} upstream calls/day for app "${app}")` });
        }

        let result;
        try {
          result = await router.complete({
            model: task,
            messages,
            temperature: body.temperature,
            maxTokens: body.maxTokens,
            requireJson,
            extra,
          });
        } catch (err) {
          recordFailure({
            app,
            task,
            provider: err.attempts?.[err.attempts.length - 1]?.provider,
            model: task,
            error: err.message,
          });
          throw err;
        }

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
        const model = body.model || 'auto';
        if (!Array.isArray(body.messages) || body.messages.length === 0) {
          return sendJson(res, 400, {
            error: { message: 'messages must be a non-empty array', type: 'invalid_request_error' },
          });
        }

        const requireJson = body.response_format?.type === 'json_object';
        const extra = sanitizeExtra(body);

        if (body.stream && !checkDailyLimit(app)) {
          return sendJson(res, 429, {
            error: { message: `Per-app daily limit reached (${perAppDailyLimit} upstream calls/day for app "${app}")`, type: 'rate_limit_error' },
          });
        }

        // Streaming (SSE). Failover happens before the first chunk; once
        // streaming has started the response belongs to that provider.
        // Streaming responses are not cached.
        if (body.stream) {
          const completionId = `chatcmpl-${crypto.randomUUID().slice(0, 8)}`;
          const created = Math.floor(Date.now() / 1000);
          let started = false;
          let streamModel = model;
          let fullText = '';
          let doneMeta = null;
          try {
            for await (const event of router.completeStream({
              model,
              messages: body.messages,
              temperature: body.temperature,
              maxTokens: body.max_tokens,
              requireJson,
              responseFormat: body.response_format || null,
              extra,
            })) {
              if (event.type === 'chunk') {
                if (!started) {
                  started = true;
                  res.writeHead(200, {
                    'Content-Type': 'text/event-stream; charset=utf-8',
                    'Cache-Control': 'no-cache',
                    Connection: 'keep-alive',
                  });
                }
                streamModel = event.model || streamModel;
                fullText += event.text;
                const chunk = {
                  id: completionId,
                  object: 'chat.completion.chunk',
                  created,
                  model: streamModel,
                  choices: [{ index: 0, delta: { content: event.text }, finish_reason: null }],
                };
                res.write(`data: ${JSON.stringify(chunk)}\n\n`);
              } else if (event.type === 'done') {
                doneMeta = event;
                streamModel = event.model || streamModel;
              }
            }
          } catch (err) {
            if (!started) {
              recordFailure({ app, task: model, provider: err.attempts?.[err.attempts.length - 1]?.provider, model, error: err.message });
              const status = err.status || 503;
              return sendJson(res, status, {
                error: { message: err.message || 'All providers failed', type: 'server_error' },
                ...(err.attempts ? { attempts: err.attempts } : {}),
              });
            }
            // Mid-stream failure: the client already has partial output.
            recordFailure({ app, task: model, provider: doneMeta?.provider, model: streamModel, error: err.message });
            res.write(`data: ${JSON.stringify({ error: { message: err.message, type: 'server_error' } })}\n\n`);
            return res.end();
          }

          if (!started) {
            // Upstream returned nothing without throwing (should not happen).
            recordFailure({ app, task: model, model, error: 'Upstream returned empty stream' });
            return sendJson(res, 503, {
              error: { message: 'Upstream returned empty stream', type: 'server_error' },
            });
          }

          if (doneMeta?.toolCalls) {
            const toolChunk = {
              id: completionId,
              object: 'chat.completion.chunk',
              created,
              model: streamModel,
              choices: [{ index: 0, delta: { tool_calls: doneMeta.toolCalls }, finish_reason: null }],
            };
            res.write(`data: ${JSON.stringify(toolChunk)}\n\n`);
          }
          const finishChunk = {
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: streamModel,
            choices: [{ index: 0, delta: {}, finish_reason: doneMeta?.toolCalls ? 'tool_calls' : 'stop' }],
          };
          res.write(`data: ${JSON.stringify(finishChunk)}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          usageLogger.record({
            app,
            task: model,
            provider: doneMeta?.provider || 'unknown',
            model: streamModel,
            cached: false,
            ok: true,
            latencyMs: doneMeta?.latencyMs || 0,
            usage: doneMeta?.usage || null,
          });
          return;
        }

        // Non-streaming: cache identical requests like /v1/complete.
        const cacheKey = cache.makeKey({
          task: model,
          messages: body.messages,
          json: requireJson,
          temperature: body.temperature,
          maxTokens: body.max_tokens,
          extra,
        });

        if (defaultCacheTtlSec > 0) {
          const hit = cache.get(cacheKey);
          if (hit) {
            usageLogger.record({
              app,
              task: model,
              provider: hit.x_gateway?.provider || 'unknown',
              model: hit.x_gateway?.model || model,
              cached: true,
              ok: true,
              latencyMs: 0,
            });
            return sendJson(
              res,
              200,
              {
                ...hit,
                x_gateway: { ...hit.x_gateway, cached: true, latencyMs: 0 },
              },
              {
                'X-Gateway-Provider': hit.x_gateway?.provider || '',
                'X-Gateway-Model': hit.x_gateway?.model || '',
              }
            );
          }
        }

        if (!checkDailyLimit(app)) {
          return sendJson(res, 429, {
            error: { message: `Per-app daily limit reached (${perAppDailyLimit} upstream calls/day for app "${app}")`, type: 'rate_limit_error' },
          });
        }

        let result;
        try {
          result = await router.complete({
            model,
            messages: body.messages,
            temperature: body.temperature,
            maxTokens: body.max_tokens,
            requireJson,
            responseFormat: body.response_format || null,
            extra,
          });
        } catch (err) {
          recordFailure({
            app,
            task: model,
            provider: err.attempts?.[err.attempts.length - 1]?.provider,
            model,
            error: err.message,
          });
          throw err;
        }

        usageLogger.record({
          app,
          task: model,
          provider: result.provider,
          model: result.model,
          cached: false,
          ok: true,
          latencyMs: result.latencyMs,
          usage: result.usage,
        });

        const responsePayload = {
          ...result.raw,
          x_gateway: {
            provider: result.provider,
            model: result.model,
            attempts: result.attempts,
            latencyMs: result.latencyMs,
          },
        };

        if (defaultCacheTtlSec > 0) {
          cache.set(cacheKey, responsePayload, defaultCacheTtlSec);
        }

        return sendJson(
          res,
          200,
          responsePayload,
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

  return { server, router, cache, usageLogger, providers, perAppDailyLimit };
}

// Direct CLI entrypoint
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 3400);
  const { server, providers } = createGatewayServer();
  const enabled = Object.values(providers).filter((p) => p.enabled);
  console.log(`[free-ai-gateway] enabled providers (${enabled.length}): ${enabled.map((p) => p.id).join(', ') || 'none'}`);
  if (enabled.length === 0) {
    console.warn('[free-ai-gateway] WARNING: no providers enabled — add keys to gateway.env (see gateway.env.example) or set ENABLE_KEYLESS_PROVIDERS=true.');
  }
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost' && !process.env.GATEWAY_API_KEY) {
    console.warn('[free-ai-gateway] WARNING: listening on a non-loopback host without GATEWAY_API_KEY — anyone who can reach it can use your keys. Set GATEWAY_API_KEY or bind to 127.0.0.1.');
  }
  server.listen(port, host, () => {
    console.log(`[free-ai-gateway] listening on http://${host}:${port}`);
  });
  // Graceful shutdown (systemd sends SIGTERM on stop/restart).
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[free-ai-gateway] ${signal} received, shutting down…`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
