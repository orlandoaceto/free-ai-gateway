import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Lightweight TTL response cache (in-memory Map with LRU cap)
 * + append-only JSONL usage logger for per-app visibility.
 */
export class ResponseCache {
  constructor({ maxEntries = 500 } = {}) {
    this.maxEntries = maxEntries;
    this.store = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  makeKey(payload) {
    const normalized = JSON.stringify({
      task: payload.task,
      messages: payload.messages,
      json: Boolean(payload.json),
      temperature: payload.temperature ?? null,
      maxTokens: payload.maxTokens ?? null,
    });
    return crypto.createHash('sha256').update(normalized).digest('hex');
  }

  get(key) {
    const entry = this.store.get(key);
    if (!entry) {
      this.misses += 1;
      return null;
    }
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      this.misses += 1;
      return null;
    }
    // Refresh LRU order
    this.store.delete(key);
    this.store.set(key, entry);
    this.hits += 1;
    return entry.value;
  }

  set(key, value, ttlSec) {
    if (!ttlSec || ttlSec <= 0) return;
    if (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.set(key, {
      value,
      expiresAt: Date.now() + ttlSec * 1000,
    });
  }

  stats() {
    const total = this.hits + this.misses;
    return {
      entries: this.store.size,
      maxEntries: this.maxEntries,
      hits: this.hits,
      misses: this.misses,
      hitRate: total > 0 ? Number((this.hits / total).toFixed(3)) : 0,
    };
  }
}

export class UsageLogger {
  constructor(dataDir) {
    this.dataDir = dataDir || '';
    this.filePath = dataDir ? path.join(dataDir, 'usage.jsonl') : '';
    this.byApp = new Map();
    if (this.dataDir) {
      fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    }
  }

  record(entry) {
    const app = entry.app || 'unknown';
    const current = this.byApp.get(app) || {
      requests: 0,
      cached: 0,
      failed: 0,
      promptTokens: 0,
      completionTokens: 0,
    };
    current.requests += 1;
    if (entry.cached) current.cached += 1;
    if (!entry.ok) current.failed += 1;
    current.promptTokens += entry.usage?.prompt_tokens || 0;
    current.completionTokens += entry.usage?.completion_tokens || 0;
    this.byApp.set(app, current);

    if (this.filePath) {
      const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n';
      fs.appendFile(this.filePath, line, { mode: 0o600 }, () => {});
    }
  }

  summary() {
    return Object.fromEntries(this.byApp.entries());
  }
}
