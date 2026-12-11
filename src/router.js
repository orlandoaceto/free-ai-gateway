import { resolveRoutes } from './providers.js';

/**
 * Extracts and parses JSON from an LLM response, tolerating markdown code fences
 * or brief prose wrapping around a JSON object/array.
 */
export function extractJson(text) {
  if (typeof text !== 'string') throw new Error('Empty response text');
  const trimmed = text.trim();

  // 1. Direct parse
  try {
    return JSON.parse(trimmed);
  } catch {
    // continue
  }

  // 2. Markdown ```json ... ``` fence
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // continue
    }
  }

  // 3. First {...} or [...] block
  const objStart = trimmed.indexOf('{');
  const objEnd = trimmed.lastIndexOf('}');
  if (objStart !== -1 && objEnd > objStart) {
    try {
      return JSON.parse(trimmed.slice(objStart, objEnd + 1));
    } catch {
      // continue
    }
  }

  const arrStart = trimmed.indexOf('[');
  const arrEnd = trimmed.lastIndexOf(']');
  if (arrStart !== -1 && arrEnd > arrStart) {
    try {
      return JSON.parse(trimmed.slice(arrStart, arrEnd + 1));
    } catch {
      // continue
    }
  }

  throw new Error('Response is not valid JSON');
}

function parseRetryAfterMs(headers, bodyText) {
  if (/daily|per day|quota|neurons/i.test(bodyText || '')) {
    return 15 * 60 * 1000; // 15 min cooldown on likely daily cap
  }
  const retryHeader = headers?.get?.('retry-after');
  if (retryHeader) {
    const secs = Number(retryHeader);
    // Only trust relative Retry-After values <= 300s (some servers send epoch timestamps)
    if (Number.isFinite(secs) && secs > 0 && secs <= 300) {
      return secs * 1000;
    }
  }
  return 60 * 1000; // 60s default on per-minute 429
}

export class FailoverRouter {
  constructor({ providers, timeoutMs = 25000, fetchImpl = fetch } = {}) {
    this.providers = providers;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
    this.cooldowns = new Map(); // routeKey -> { until, reason }
    this.stats = new Map(); // providerId -> { ok, rateLimited, errors, lastError }
  }

  _routeKey(route) {
    return `${route.provider}:${route.model}`;
  }

  _getProviderStats(providerId) {
    if (!this.stats.has(providerId)) {
      this.stats.set(providerId, { ok: 0, rateLimited: 0, errors: 0, lastError: null });
    }
    return this.stats.get(providerId);
  }

  _setCooldown(route, ms, reason) {
    this.cooldowns.set(this._routeKey(route), {
      until: Date.now() + ms,
      reason,
    });
  }

  _isCoolingDown(route) {
    const cd = this.cooldowns.get(this._routeKey(route));
    if (!cd) return false;
    if (Date.now() >= cd.until) {
      this.cooldowns.delete(this._routeKey(route));
      return false;
    }
    return true;
  }

  async _callRoute(route, { messages, temperature, maxTokens, requireJson, responseFormat }) {
    const provider = this.providers[route.provider];
    const url = `${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const headers = {
      'Content-Type': 'application/json',
      ...(provider.extraHeaders || {}),
    };
    if (provider.apiKey) {
      headers.Authorization = `Bearer ${provider.apiKey}`;
    }

    const body = {
      model: route.model,
      messages,
    };
    if (temperature !== undefined && temperature !== null) body.temperature = temperature;
    if (maxTokens !== undefined && maxTokens !== null) body.max_tokens = maxTokens;
    if (responseFormat) {
      body.response_format = responseFormat;
    } else if (requireJson && route.supportsJsonMode) {
      body.response_format = { type: 'json_object' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const rawText = await res.text();
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}: ${rawText.slice(0, 240)}`);
        err.status = res.status;
        err.headers = res.headers;
        err.bodyText = rawText;
        throw err;
      }

      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        const err = new Error(`Upstream returned non-JSON body: ${rawText.slice(0, 160)}`);
        err.status = 502;
        throw err;
      }

      const content = parsed?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || content.trim() === '') {
        const err = new Error('Upstream returned empty message content');
        err.status = 502;
        throw err;
      }

      return { raw: parsed, text: content };
    } finally {
      clearTimeout(timer);
    }
  }

  async complete({
    model = 'auto',
    messages,
    temperature,
    maxTokens,
    requireJson = false,
    responseFormat = null,
  }) {
    const allRoutes = resolveRoutes(model, this.providers);
    if (allRoutes.length === 0) {
      const err = new Error(`No enabled providers available for model/profile "${model}"`);
      err.status = 503;
      throw err;
    }

    // Prefer routes not currently in cooldown; if all are cooling down, try them anyway as last resort
    const readyRoutes = allRoutes.filter((r) => !this._isCoolingDown(r));
    const orderedRoutes = readyRoutes.length > 0 ? readyRoutes : allRoutes;

    const attempts = [];
    const startedAt = Date.now();

    for (const route of orderedRoutes) {
      const pStats = this._getProviderStats(route.provider);
      const t0 = Date.now();
      try {
        const result = await this._callRoute(route, {
          messages,
          temperature,
          maxTokens,
          requireJson,
          responseFormat,
        });

        let jsonData = null;
        if (requireJson) {
          jsonData = extractJson(result.text);
        }

        pStats.ok += 1;
        pStats.lastError = null;
        return {
          provider: route.provider,
          model: result.raw?.model || route.model,
          requestedModel: route.model,
          text: result.text,
          data: jsonData,
          raw: result.raw,
          usage: result.raw?.usage || null,
          latencyMs: Date.now() - startedAt,
          attempts: attempts.length + 1,
        };
      } catch (err) {
        const status = err.status || (err.name === 'AbortError' ? 504 : 500);
        const msg = err.name === 'AbortError' ? `Timeout after ${this.timeoutMs}ms` : err.message;
        attempts.push({
          provider: route.provider,
          model: route.model,
          status,
          error: msg.slice(0, 200),
          ms: Date.now() - t0,
        });

        pStats.lastError = `${status}: ${msg.slice(0, 120)}`;
        if (status === 429) {
          pStats.rateLimited += 1;
          this._setCooldown(route, parseRetryAfterMs(err.headers, err.bodyText), '429 rate limit');
        } else if (status === 401 || status === 403) {
          pStats.errors += 1;
          this._setCooldown(route, 10 * 60 * 1000, `HTTP ${status} auth error`);
        } else if (status >= 500 || err.name === 'AbortError') {
          pStats.errors += 1;
          this._setCooldown(route, 30 * 1000, `HTTP ${status}`);
        } else {
          // Invalid JSON or 4xx model issue: brief cooldown, move to next route
          pStats.errors += 1;
          this._setCooldown(route, 30 * 1000, msg.slice(0, 80));
        }
      }
    }

    const err = new Error('All free-tier providers failed or are rate-limited');
    err.status = 503;
    err.attempts = attempts;
    throw err;
  }

  getStatus() {
    const now = Date.now();
    const providerList = Object.values(this.providers).map((p) => {
      const st = this._getProviderStats(p.id);
      const activeCooldowns = [];
      for (const [k, cd] of this.cooldowns.entries()) {
        if (k.startsWith(`${p.id}:`) && cd.until > now) {
          activeCooldowns.push({
            model: k.slice(p.id.length + 1),
            retryInSec: Math.ceil((cd.until - now) / 1000),
            reason: cd.reason,
          });
        }
      }
      return {
        id: p.id,
        name: p.name,
        enabled: p.enabled,
        requiresKey: p.requiresKey,
        hasKey: Boolean(p.apiKey && p.apiKey !== 'anonymous' && p.apiKey !== 'free'),
        notes: p.notes,
        stats: st,
        cooldowns: activeCooldowns,
      };
    });
    return providerList;
  }
}
