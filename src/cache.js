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
      // Extra params (top_p, stop, tools, ...) change the answer, so they
      // are part of the cache key too.
      extra: payload.extra ?? null,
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
  constructor(dataDir, { maxFileBytes = 5 * 1024 * 1024 } = {}) {
    this.dataDir = dataDir || '';
    this.filePath = dataDir ? path.join(dataDir, 'usage.jsonl') : '';
    this.maxFileBytes = maxFileBytes;
    this.byApp = new Map();
    if (this.dataDir) {
      fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
      this._loadExisting();
    }
  }

  // Restore per-app totals from previous runs so /status does not reset
  // to empty on every restart. Malformed lines are skipped.
  _loadExisting() {
    let text;
    try {
      text = fs.readFileSync(this.filePath, 'utf8');
    } catch {
      return;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      this._accumulate(entry);
    }
  }

  _accumulate(entry) {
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
  }

  // Rotate usage.jsonl once it grows past maxFileBytes so it never grows
  // without bound. The old file is kept as usage-<timestamp>.jsonl.
  _maybeRotate() {
    if (!this.filePath) return;
    try {
      const size = fs.statSync(this.filePath).size;
      if (size < this.maxFileBytes) return;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      fs.renameSync(this.filePath, path.join(this.dataDir, `usage-${stamp}.jsonl`));
    } catch {
      // Missing file or rename race: appending below will recreate it.
    }
  }

  record(entry) {
    this._accumulate(entry);

    if (this.filePath) {
      this._maybeRotate();
      const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n';
      fs.appendFile(this.filePath, line, { mode: 0o600 }, () => {});
    }
  }

  summary() {
    return Object.fromEntries(this.byApp.entries());
  }
}
