# free-ai-gateway

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT) [![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D%2020-green.svg)](https://nodejs.org/) [![Dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json) [![GitHub stars](https://img.shields.io/github/stars/orlandoaceto/free-ai-gateway.svg)](https://github.com/orlandoaceto/free-ai-gateway/stargazers)

A zero-dependency, self-hosted **free-tier AI failover gateway** with an OpenAI-compatible API.
Point all your apps (web backends, bots, cron jobs, scripts, prototypes) at one local endpoint. The gateway automatically rotates across free-tier providers on `429` / `5xx` / timeouts, caches identical prompts, and tracks usage per app. It listens on `127.0.0.1:3400` by default, so it's only reachable from the machine it runs on.

> **Disclaimer:** This project is not affiliated with or endorsed by any of the providers listed. Each provider's free tier has its own terms (rate limits, permitted use, account rules); you are responsible for complying with them. Use your own accounts only.

## Features
- **Zero-key out of the box:** works immediately using anonymous/keyless endpoints (`OVH`, `Kilo`, `BlockRun`).
- **Plug in any free keys:** supports 9 renewing/permanent free-tier keys (`Groq`, `Google AI Studio`, `Z.AI`, `Cloudflare`, `Requesty`, `OpenRouter`, `Vercel AI Gateway`, `AIHubMix`, `NVIDIA NIM`). Unused `*insert ...*` placeholders are safely ignored.
- **Automatic failover & cooldowns:** rotates on HTTP `429` (respecting `Retry-After`), `5xx`, timeouts, or invalid JSON.
- **Failover budget:** stops after 90 seconds or 6 attempts by default (`FAILOVER_TOTAL_TIMEOUT_MS`, `FAILOVER_MAX_ATTEMPTS`), so a request fails fast instead of walking every route. A `404` (model not found) cools that route down for 1 hour; a `401`/`403` (bad key) disables that provider for the rest of the run and shows up as `disabled` / `authFailed` in `/status`.
- **Streaming:** `POST /v1/chat/completions` supports `stream: true` (SSE, OpenAI-style chunks, `[DONE]` at the end). Failover happens before the first chunk is sent; once streaming has started, the response stays with that provider.
- **Task profiles:** `fast`, `smart`, `json`, `long`, `auto` (or explicit `provider:model`).
- **Built-in TTL cache + per-app stats:** logs usage by `app` / `X-App` to `~/ai-gateway-data/usage.jsonl`. Identical non-streaming requests are cached on both `POST /v1/complete` and `POST /v1/chat/completions`, and failed calls are counted in `/status`. Usage totals are restored from `usage.jsonl` on startup, and the file rotates to `usage-<timestamp>.jsonl` once it passes 5 MB.
- **OpenAI passthrough:** `top_p`, `stop`, `presence_penalty`, `frequency_penalty`, `seed`, `logprobs`, and (on chat completions) `tools` / `tool_choice` are forwarded to the upstream provider. Invalid values are dropped. `/v1/complete` forwards the sampling params, not tools.
- **Per-app daily limit (opt-in):** set `PER_APP_DAILY_LIMIT` (e.g. `200`) to cap upstream calls per app per UTC day. Cached hits never count. Exceeding it returns HTTP 429.
- **Status dashboard:** open `http://127.0.0.1:3400/` in a browser for providers, cache hit rate, and usage by app. If `GATEWAY_API_KEY` is set, add `?key=...` to the URL.
- **Two APIs:** ergonomic `POST /v1/complete` and OpenAI-compatible `POST /v1/chat/completions`.
- **Provider health check:** `npm run check-providers` sends a tiny prompt to the first route of each enabled provider and reports which ones actually work (see below).

## Quickstart (any Linux VPS with Node >= 20)

```bash
git clone https://github.com/orlandoaceto/free-ai-gateway.git
cd free-ai-gateway
cp gateway.env.example gateway.env
nano gateway.env        # paste any free keys you want (signup links are inside the file)
bash scripts/setup.sh   # installs a systemd user service on 127.0.0.1:3400 & verifies health
```

To add or rotate keys later, edit `~/ai-gateway-data/gateway.env` and run:
```bash
systemctl --user restart ai-gateway
curl -s http://127.0.0.1:3400/health
```

Running it locally without systemd also works — the server loads `gateway.env` from the working directory (or `DATA_DIR/gateway.env` when `DATA_DIR` is set) on startup:
```bash
cp gateway.env.example gateway.env   # fill in keys, then
npm start
```

### Check your providers

After adding keys, verify each provider/model actually responds before relying on it:

```bash
npm run check-providers
```

It prints a table like `provider | model | status | latency | error` and exits non-zero if no provider works. It never prints keys. The probe uses `max_tokens: 100` because reasoning models spend their first tokens thinking (e.g. 26 reasoning tokens for a "Say ok" reply) — a 5-token probe returns empty content even when the provider works. If a reply has reasoning content but no text, the error column says so, with the reasoning token count.

**Verified live 2026-12-11:** Requesty's `nvidia/nemotron-3-ultra-550b-a55b` returns HTTP 403 `{"origin":"provider","message":"Forbidden"}` while the same key works with `google/gemma-4-31b-it`, so Requesty routes now use Gemma. Kilo's `baidu/ernie-5.5-flash-preview:free` returns 404 (that ID does not exist; the bare ID is a paid model requiring sign-in), while `kilo-auto/free` works anonymously, so the Baidu routes were removed. Gemini / OpenRouter / OVH returned 429 in the same check — rate/quota, not a code problem.

## Optional: let Claude Code collect the keys for you

Signing up for nine providers by hand takes a while. If you use [Claude Code](https://code.claude.com), it can do most of the clicking through your own browser while you handle captchas, email/phone verification and 2FA.

**You'll need:**
- A paid Claude plan (Pro or higher). The free plan doesn't include Claude Code, and browser control doesn't work with API-key billing.
- Claude Code, signed in with that Claude account via `/login`
- The [Claude in Chrome](https://chromewebstore.google.com/detail/claude/fcoeoabgfenejglbffodgkkbkcdhcgfn) extension in Chrome or Edge
- To run it on your **desktop** (not the VPS, and not inside WSL), with this repo cloned locally
- Ideally, be already logged into Google/GitHub in that browser, since most providers offer one-click SSO

Start Claude Code from the repo folder with browser access:

```bash
claude --chrome
```

Then paste this prompt:

```text
Help me fill in gateway.env with free-tier API keys for this gateway.

1. Read gateway.env.example to get the list of providers and their signup/key links.
   Copy it to gateway.env if it doesn't exist yet, and make sure gateway.env is in .gitignore.
2. For each provider with a placeholder still in gateway.env, one at a time:
   - Open its key page in my browser and sign in with my existing Google/GitHub session when possible.
   - If you hit a captcha, email/phone verification, 2FA, or a terms acceptance, stop and
     tell me exactly what to do, then wait for me to say "done".
   - Create one API key named "free-ai-gateway" and put it in gateway.env.
   - Verify it with one minimal API request (smallest model, a short prompt).
     If it fails, tell me why and ask whether to retry or skip.
3. Never choose a paid plan, start a trial that needs a card, or enter payment details.
   If a provider requires that, skip it and tell me.
4. Don't print full keys in the terminal; show only the last 4 characters.
5. When done, show a table: provider | status (ok / skipped / failed) | notes.
6. Finally, ask me whether to copy gateway.env to my VPS
   (scp to ~/ai-gateway-data/gateway.env) and run
   `systemctl --user restart ai-gateway && curl -s http://127.0.0.1:3400/health` over ssh.
```

> Use this only for your own accounts, and check each provider's terms. Dashboards change often, so expect Claude to ask you for help now and then.

## Endpoints (`http://127.0.0.1:3400`)

| Endpoint | Purpose |
|---|---|
| `GET /` | Status dashboard (HTML) |
| `GET /health` | Liveness + enabled provider list |
| `GET /status` | Providers, cooldowns, cache hit rate, per-app usage, daily limit |
| `GET /v1/models` | OpenAI-compatible list of task profiles |
| `POST /v1/complete` | Simple prompt/JSON endpoint with caching |
| `POST /v1/chat/completions` | OpenAI SDK drop-in (`baseURL: "http://127.0.0.1:3400/v1"`) |

## Usage Examples

### 1. Quick test from the shell
```bash
curl -s http://127.0.0.1:3400/v1/complete \
  -H 'Content-Type: application/json' \
  -d '{"app":"cli","task":"fast","prompt":"Give me a haiku about uptime."}'
```

### 2. Strict JSON classification (support ticket triage)
```js
const res = await fetch('http://127.0.0.1:3400/v1/complete', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    app: 'helpdesk',
    task: 'json',
    json: true,
    cacheTtlSec: 86400, // identical tickets are answered from cache for 24h
    system: 'Classify the support ticket. Reply only with JSON: {"category":"billing|bug|feature|other","priority":"low|medium|high"}',
    prompt: ticketText,
  }),
});
const { data, provider, cached } = await res.json();
// data → { category: "bug", priority: "high" }
```

### 3. Summarizing structured data (daily metrics report)
```js
const res = await fetch('http://127.0.0.1:3400/v1/complete', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    app: 'reports',
    task: 'smart',
    cacheTtlSec: 3600,
    system: 'You are a data analyst. Given today\'s metrics, list 3 actionable insights and 1 warning.',
    prompt: JSON.stringify(dailyMetrics),
  }),
});
const { text, provider } = await res.json();
```

### 4. OpenAI SDK drop-in (Node)
```js
import OpenAI from 'openai';

const ai = new OpenAI({
  baseURL: 'http://127.0.0.1:3400/v1',
  apiKey: 'local', // ignored by the gateway
  defaultHeaders: { 'X-App': 'my-chatbot' }, // per-app usage stats
});

const reply = await ai.chat.completions.create({
  model: 'fast', // or 'smart', 'json', 'long', 'groq:openai/gpt-oss-120b'
  messages: [{ role: 'user', content: 'Summarize this article in one sentence: ...' }],
});
console.log(reply.choices[0].message.content);
```

### 5. OpenAI SDK drop-in (Python)
```python
from openai import OpenAI

ai = OpenAI(
    base_url="http://127.0.0.1:3400/v1",
    api_key="local",  # ignored by the gateway
    default_headers={"X-App": "nightly-job"},
)

reply = ai.chat.completions.create(
    model="long",
    messages=[{"role": "user", "content": open("changelog.md").read() + "\n\nWrite release notes."}],
)
print(reply.choices[0].message.content)
```

### 6. Streaming (Node)
```js
const stream = await ai.chat.completions.create({
  model: 'fast',
  messages: [{ role: 'user', content: 'Count to five, slowly.' }],
  stream: true,
});
for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta?.content || '');
}
```

### 7. Function calling (Node)
```js
const reply = await ai.chat.completions.create({
  model: 'fast',
  messages: [{ role: 'user', content: "What's the weather in Recife?" }],
  tools: [{
    type: 'function',
    function: {
      name: 'get_weather',
      description: 'Get the current weather for a city',
      parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
    },
  }],
  tool_choice: 'auto',
});
console.log(reply.choices[0].message.tool_calls);
// Streaming works too: tool calls arrive in a final chunk with finish_reason "tool_calls".
```

## License

MIT. See [LICENSE](LICENSE).

## Credits
Provider list based on [awesome-free-ai-apis](https://github.com/RitOnchain/awesome-free-ai-apis) by @RitOnchain (CC BY 4.0).
