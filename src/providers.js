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
