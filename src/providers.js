/**
 * Verified free-tier OpenAI-compatible provider registry & task routing profiles.
 * Last verified against RitOnchain/awesome-free-ai-apis (2026-12-10).
 *
 * Keyed providers are tried first (higher limits & reliability).
 * Keyless providers act as automatic zero-setup fallbacks when ENABLE_KEYLESS_PROVIDERS !== 'false'.
 */

function cleanKey(val) {
  const s = (val || '').trim();
  if (!s) return '';
  if (s.startsWith('*insert ') || /^your[-_]/i.test(s) || s === 'REPLACE_ME') return '';
  return s;
}

export function buildProviders(env = process.env) {
  const keylessEnabled = String(env.ENABLE_KEYLESS_PROVIDERS ?? 'true').toLowerCase() !== 'false';

  const groqKey = cleanKey(env.GROQ_API_KEY);
  const geminiKey = cleanKey(env.GEMINI_API_KEY);
  const zAiKey = cleanKey(env.Z_AI_API_KEY);
  const cfKey = cleanKey(env.CLOUDFLARE_API_KEY);
  const cfAccount = cleanKey(env.CLOUDFLARE_ACCOUNT_ID);
  const requestyKey = cleanKey(env.REQUESTY_API_KEY);
  const openrouterKey = cleanKey(env.OPENROUTER_API_KEY);
  const vercelKey = cleanKey(env.VERCEL_AI_GATEWAY_API_KEY);
  const aihubmixKey = cleanKey(env.AIHUBMIX_API_KEY);
  const nvidiaKey = cleanKey(env.NVIDIA_API_KEY);
  const kiloKey = cleanKey(env.KILO_API_KEY);
  const blockrunKey = cleanKey(env.BLOCKRUN_API_KEY);
  const ovhKey = cleanKey(env.OVH_API_KEY);

  return {
    groq: {
      id: 'groq',
      name: 'Groq',
      baseUrl: 'https://api.groq.com/openai/v1',
      apiKey: groqKey,
      requiresKey: true,
      enabled: Boolean(groqKey),
      notes: '30 RPM, 1K RPD, 200K TPD, LPU speed (no card)',
    },
    gemini: {
      id: 'gemini',
      name: 'Google AI Studio',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: geminiKey,
      requiresKey: true,
      enabled: Boolean(geminiKey),
      notes: '1M context on Gemini Flash + Gemma 4, daily reset (no card)',
    },
    z_ai: {
      id: 'z_ai',
      name: 'Z.AI (GLM Flash)',
      baseUrl: 'https://api.z.ai/api/paas/v4',
      apiKey: zAiKey,
      requiresKey: true,
      enabled: Boolean(zAiKey),
      notes: '~1 RPS, ~1K RPD on Flash models, daily reset (no card)',
    },
    cloudflare: {
      id: 'cloudflare',
      name: 'Cloudflare Workers AI',
      baseUrl: cfAccount ? `https://api.cloudflare.com/client/v4/accounts/${cfAccount}/ai/v1` : '',
      apiKey: cfKey,
      requiresKey: true,
      enabled: Boolean(cfKey && cfAccount),
      notes: '10,000 neurons/day, daily reset (no card)',
    },
    requesty: {
      id: 'requesty',
      name: 'Requesty',
      baseUrl: 'https://router.requesty.ai/v1',
      apiKey: requestyKey,
      requiresKey: true,
      enabled: Boolean(requestyKey),
      notes: '20 RPM, 200 RPD (1K with credits), daily reset (no card)',
    },
    openrouter: {
      id: 'openrouter',
      name: 'OpenRouter (:free)',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: openrouterKey,
      requiresKey: true,
      enabled: Boolean(openrouterKey),
      extraHeaders: {
        'X-Title': 'free-ai-gateway',
      },
      notes: '20 RPM, 50 RPD (1K RPD with $10 top-up), daily reset (no card)',
    },
    vercel: {
      id: 'vercel',
      name: 'Vercel AI Gateway',
      baseUrl: 'https://ai-gateway.vercel.sh/v1',
      apiKey: vercelKey,
      requiresKey: true,
      enabled: Boolean(vercelKey),
      notes: '$5/month renewing credit (requires a credit card on file)',
    },
    aihubmix: {
      id: 'aihubmix',
      name: 'AIHubMix (:free)',
      baseUrl: 'https://aihubmix.com/v1',
      apiKey: aihubmixKey,
      requiresKey: true,
      enabled: Boolean(aihubmixKey),
      notes: '5 RPM, 100 RPD, 1M TPD, daily reset (no card)',
    },
    nvidia: {
      id: 'nvidia',
      name: 'NVIDIA NIM',
      baseUrl: 'https://integrate.api.nvidia.com/v1',
      apiKey: nvidiaKey,
      requiresKey: true,
      enabled: Boolean(nvidiaKey),
      notes: '~40 RPM ongoing trial endpoints (phone verification, no card)',
    },
    ovh: {
      id: 'ovh',
      name: 'OVH AI Endpoints (EU)',
      baseUrl: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1',
      apiKey: ovhKey,
      requiresKey: false,
      enabled: keylessEnabled || Boolean(ovhKey),
      notes: 'EU hosted; 2 RPM/model anonymous or 400 RPM with key',
    },
    kilo: {
      id: 'kilo',
      name: 'Kilo AI Gateway (anonymous)',
      baseUrl: 'https://ai-gateway.kilo.ai/api/v1',
      apiKey: kiloKey || 'anonymous',
      requiresKey: false,
      enabled: keylessEnabled || Boolean(kiloKey),
      notes: '200 req/hr per IP, no account needed',
    },
    blockrun: {
      id: 'blockrun',
      name: 'BlockRun (keyless)',
      baseUrl: 'https://blockrun.ai/api/v1',
      apiKey: blockrunKey || 'free',
      requiresKey: false,
      enabled: keylessEnabled || Boolean(blockrunKey),
      notes: 'Keyless open models (shared capacity)',
    },
  };
}

/**
 * Ordered failover routes per task profile.
 * Keyed providers come first (fastest/highest quota), then keyless fallbacks.
 */
export const TASK_PROFILES = {
  // Fast classification, tagging, short extraction
  fast: [
    { provider: 'groq', model: 'openai/gpt-oss-20b' },
    { provider: 'groq', model: 'qwen/qwen3.8-27b' },
    { provider: 'gemini', model: 'gemini-3.5-flash' },
    { provider: 'gemini', model: 'gemini-3-flash-preview' },
    { provider: 'cloudflare', model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' },
    { provider: 'nvidia', model: 'minimaxai/minimax-m3.1-flash' },
    { provider: 'requesty', model: 'nvidia/nemotron-3-ultra-550b-a55b' },
    { provider: 'z_ai', model: 'glm-4.5-flash' },
    { provider: 'z_ai', model: 'glm-4.7-flash' },
    { provider: 'openrouter', model: 'google/gemma-4-26b-a4b-it:free' },
    { provider: 'aihubmix', model: 'glm-4.7-flash-free' },
    { provider: 'vercel', model: 'meta/llama-3.3-70b' },
    { provider: 'cloudflare', model: '@cf/qwen/qwen3.8-27b' },
    { provider: 'ovh', model: 'Meta-Llama-3_3-70B-Instruct' },
    { provider: 'ovh', model: 'gemma-4-26b-a4b' },
    { provider: 'ovh', model: 'gpt-oss-20b' },
    { provider: 'kilo', model: 'baidu/ernie-5.5-flash-preview:free' },
    { provider: 'kilo', model: 'kilo-auto/free' },
    { provider: 'blockrun', model: 'poolside/laguna-xs-2.1' },
  ],

  // Deeper reasoning, daily sales analysis, detailed explanations
  smart: [
    { provider: 'groq', model: 'openai/gpt-oss-120b' },
    { provider: 'gemini', model: 'gemini-3.8-flash' },
    { provider: 'gemini', model: 'gemini-3.5-flash' },
    { provider: 'nvidia', model: 'mistralai/mistral-large-4-1t-a52b' },
    { provider: 'requesty', model: 'nvidia/nemotron-3-ultra-550b-a55b' },
    { provider: 'z_ai', model: 'glm-4.7-flash' },
    { provider: 'z_ai', model: 'glm-4.5-flash' },
    { provider: 'nvidia', model: 'stepfun-ai/step-5-preview' },
    { provider: 'openrouter', model: 'google/gemma-4-31b-it:free' },
    { provider: 'vercel', model: 'google/gemini-2.5-flash' },
    { provider: 'aihubmix', model: 'gemma-4-31b-it-free' },
    { provider: 'nvidia', model: 'mistralai/mistral-large-4-1t-a52b' },
    { provider: 'cloudflare', model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' },
    { provider: 'ovh', model: 'gpt-oss-120b' },
    { provider: 'ovh', model: 'Meta-Llama-3_3-70B-Instruct' },
    { provider: 'ovh', model: 'Qwen3.8-27B' },
    { provider: 'kilo', model: 'kilo-auto/free' },
    { provider: 'blockrun', model: 'nvidia/nemotron-3-super-120b' },
  ],

  // Strict structured JSON output
  json: [
    { provider: 'groq', model: 'qwen/qwen3.8-27b', supportsJsonMode: true },
    { provider: 'gemini', model: 'gemini-3.8-flash', supportsJsonMode: true },
    { provider: 'groq', model: 'openai/gpt-oss-120b', supportsJsonMode: true },
    { provider: 'gemini', model: 'gemini-3.5-flash', supportsJsonMode: true },
    { provider: 'gemini', model: 'gemini-3-flash-preview', supportsJsonMode: true },
    { provider: 'nvidia', model: 'minimaxai/minimax-m3.1-flash' },
    { provider: 'requesty', model: 'google/gemma-4-31b-it' },
    { provider: 'z_ai', model: 'glm-4.7-flash' },
    { provider: 'z_ai', model: 'glm-4.5-flash' },
    { provider: 'openrouter', model: 'google/gemma-4-31b-it:free' },
    { provider: 'aihubmix', model: 'glm-4.7-flash-free' },
    { provider: 'vercel', model: 'meta/llama-3.3-70b' },
    { provider: 'cloudflare', model: '@cf/qwen/qwen3.8-27b' },
    { provider: 'ovh', model: 'gpt-oss-120b' },
    { provider: 'ovh', model: 'Meta-Llama-3_3-70B-Instruct' },
    { provider: 'ovh', model: 'gemma-4-26b-a4b' },
    { provider: 'ovh', model: 'gpt-oss-20b' },
    { provider: 'kilo', model: 'baidu/ernie-5.5-flash-preview:free' },
    { provider: 'kilo', model: 'kilo-auto/free' },
    { provider: 'ovh', model: 'Qwen3.8-27B' },
    { provider: 'blockrun', model: 'nvidia/nemotron-3-super-120b' },
  ],

  // Large context (full day of orders, long exam passages)
  long: [
    { provider: 'gemini', model: 'gemini-3.8-flash' },
    { provider: 'gemini', model: 'gemini-3.5-flash' },
    { provider: 'requesty', model: 'nvidia/nemotron-3-ultra-550b-a55b' },
    { provider: 'openrouter', model: 'nvidia/nemotron-3.5-lightning:free' },
    { provider: 'vercel', model: 'nvidia/nemotron-3.5-lightning-free' },
    { provider: 'aihubmix', model: 'coding-glm-5.3-flash-free' },
    { provider: 'nvidia', model: 'minimaxai/minimax-m3.1-flash' },
    { provider: 'groq', model: 'qwen/qwen3.8-27b' },
    { provider: 'z_ai', model: 'glm-4.7-flash' },
    { provider: 'cloudflare', model: '@cf/qwen/qwen3.8-27b' },
    { provider: 'kilo', model: 'nvidia/nemotron-3.5-lightning:free' },
    { provider: 'blockrun', model: 'nvidia/nemotron-3.5-lightning' },
    { provider: 'ovh', model: 'Qwen3.8-27B' },
  ],
};

TASK_PROFILES.auto = TASK_PROFILES.fast;

export function resolveRoutes(requestedModel, providers) {
  const key = (requestedModel || 'auto').trim();

  const colonIdx = key.indexOf(':');
  if (colonIdx > 0 && providers[key.slice(0, colonIdx)]) {
    const providerId = key.slice(0, colonIdx);
    const modelId = key.slice(colonIdx + 1);
    if (providers[providerId].enabled) {
      return [{ provider: providerId, model: modelId }];
    }
    return [];
  }

  const profile = TASK_PROFILES[key] || TASK_PROFILES.auto;
  return profile.filter((r) => providers[r.provider]?.enabled);
}
