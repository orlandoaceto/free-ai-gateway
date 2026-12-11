#!/usr/bin/env node
// Provider health check: sends a tiny prompt to the first route of each
// enabled provider and reports which provider/model pairs actually work.
// Loads gateway.env the same way the server does (DATA_DIR/gateway.env,
// otherwise ./gateway.env). Prints no keys. Usage: npm run check-providers
import { buildProviders, TASK_PROFILES } from '../src/providers.js';
import { loadEnvFile } from '../src/server.js';

loadEnvFile(process.env);

const TIMEOUT_MS = Number(process.env.CHECK_TIMEOUT_MS || 25000);
const providers = buildProviders(process.env);

// First route per provider, in profile order (fast, smart, json, long).
const firstRouteByProvider = new Map();
for (const profile of [TASK_PROFILES.fast, TASK_PROFILES.smart, TASK_PROFILES.json, TASK_PROFILES.long]) {
  for (const route of profile) {
    if (!firstRouteByProvider.has(route.provider)) {
      firstRouteByProvider.set(route.provider, route);
    }
  }
}

function pad(s, n) {
  return String(s).padEnd(n);
}

async function checkOne(provider, route) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const started = Date.now();
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
    const res = await fetch(`${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: route.model,
        messages: [{ role: 'user', content: 'Say ok' }],
        max_tokens: 5,
      }),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      return { status: 'failed', ms: Date.now() - started, error: `HTTP ${res.status}: ${text.slice(0, 120)}` };
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { status: 'failed', ms: Date.now() - started, error: 'non-JSON response' };
    }
    const content = parsed?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      return { status: 'failed', ms: Date.now() - started, error: 'empty message content' };
    }
    return { status: 'ok', ms: Date.now() - started, error: '' };
  } catch (err) {
    return {
      status: 'failed',
      ms: Date.now() - started,
      error: err.name === 'AbortError' ? `timeout after ${TIMEOUT_MS}ms` : String(err.message).slice(0, 120),
    };
  } finally {
    clearTimeout(timer);
  }
}

const enabled = Object.values(providers).filter((p) => p.enabled);
if (enabled.length === 0) {
  console.log('No providers enabled. Add keys to gateway.env (see gateway.env.example) or set ENABLE_KEYLESS_PROVIDERS=true.');
  process.exit(2);
}

console.log(pad('provider', 12) + pad('model', 42) + pad('status', 8) + pad('latency', 10) + 'error');
console.log('-'.repeat(100));

let okCount = 0;
for (const provider of enabled) {
  const route = firstRouteByProvider.get(provider.id);
  if (!route) {
    console.log(pad(provider.id, 12) + pad('-', 42) + pad('skipped', 8) + pad('-', 10) + 'no route in any profile');
    continue;
  }
  const result = await checkOne(provider, route);
  if (result.status === 'ok') okCount += 1;
  console.log(
    pad(provider.id, 12) +
      pad(route.model, 42) +
      pad(result.status, 8) +
      pad(`${result.ms}ms`, 10) +
      result.error
  );
}

console.log(`\n${okCount}/${enabled.length} providers ok`);
process.exit(okCount > 0 ? 0 : 1);
