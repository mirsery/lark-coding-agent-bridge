/**
 * Whether an agent's error text reads as "the plan's quota is spent", for
 * agents (or paths) that report it only in words: Antigravity has no quota
 * event at all, and a Codex/Claude refusal can surface as a plain error.
 * Transient rate limits (HTTP 429, "rate limit") are left out on purpose: the
 * agent retries those itself, and pausing the task would only slow it down.
 */
const QUOTA_REFUSAL_PATTERNS: readonly RegExp[] = [
  // Codex "You’ve hit your usage limit", Claude "You've hit your limit · resets …"
  /\b(?:hit|reached) your (?:usage )?limit\b/i,
  // Claude Code (older): "Claude AI usage limit reached|1760000000"
  /\busage limit reached\b/i,
  // Google (Antigravity / Gemini): gRPC status and API wording
  /\bRESOURCE_EXHAUSTED\b/,
  /\bquota (?:exceeded|exhausted)\b/i,
  /\bexceeded your current quota\b/i,
  /\bout of (?:credits|quota)\b/i,
  /额度(?:已)?(?:用完|用尽|耗尽)/,
];

export function isQuotaRefusalMessage(message: string | undefined): boolean {
  if (!message) return false;
  return QUOTA_REFUSAL_PATTERNS.some((pattern) => pattern.test(message));
}
