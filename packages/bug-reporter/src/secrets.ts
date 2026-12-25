// What never leaves the browser in a report (3.13.0, security P9), and what the
// server strips again before storing one. Pure, no DOM: shared by the browser
// half and @navwebmcp/bug-reporter-server.

/** Keys whose values are secrets, at any depth of any captured value. */
export const SECRET_KEYS: ReadonlySet<string> = new Set([
  "agentToken", "token", "access_token", "refresh_token", "id_token", "password", "client_secret",
  "secret", "webhookSecret", "clientSecret", "authorization", "cookie", "confirmationToken",
]);

// Header and field names vary in case (`Authorization`, `Cookie`, `Set-Cookie`).
const SECRET_KEYS_LOWER: ReadonlySet<string> = new Set([...SECRET_KEYS].map((k) => k.toLowerCase()));
/** Whether `key` names a secret, whatever its case. */
export const isSecretKey = (key: string): boolean => SECRET_KEYS_LOWER.has(key.toLowerCase());

/** Text shaped like a credential: a bearer header, a JWT, a webhook secret.
 *  An app adds its own token formats with setSecretPatterns (browser) or the
 *  server's `secretPatterns` option. */
export const DEFAULT_SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\bwhsec_[A-Za-z0-9+/=]{16,}/g,
];

/** The element attribute that keeps an element (and what's inside it) out of
 *  every capture: DOM replay, screenshots, the picked element and steps. */
export const SECRET_ATTR = "data-bug-reporter-secret";
export const REDACTED = "[redacted]";

const global = (): { pats: RegExp[] } => {
  const g = globalThis as unknown as { __bugSecretPatterns?: { pats: RegExp[] } };
  return (g.__bugSecretPatterns ??= { pats: [] });
};

/** Add the app's own credential formats (e.g. /\bab1\.[A-Za-z0-9_.-]{20,}/g). */
export function setSecretPatterns(patterns: readonly RegExp[]): void {
  global().pats = patterns.map((p) => new RegExp(p.source, p.flags.includes("g") ? p.flags : `${p.flags}g`));
}

function patterns(extra: readonly RegExp[] = []): RegExp[] {
  return [...DEFAULT_SECRET_PATTERNS, ...global().pats, ...extra];
}

/** `s` with every credential-shaped run replaced. */
export function scrubSecretText(s: string, extra: readonly RegExp[] = []): string {
  let out = s;
  for (const p of patterns(extra)) out = out.replace(new RegExp(p.source, p.flags), REDACTED);
  return out;
}

/** `v` with secret keys redacted and credential-shaped text scrubbed, at any depth. */
export function scrubSecretValue<T>(v: T, extra: readonly RegExp[] = [], depth = 0): T {
  if (typeof v === "string") return scrubSecretText(v, extra) as T;
  if (v === null || typeof v !== "object") return v;
  // Too deep to walk: drop the subtree rather than return it unscrubbed.
  if (depth > 40) return REDACTED as unknown as T;
  if (Array.isArray(v)) return v.map((x) => scrubSecretValue(x, extra, depth + 1)) as T;
  return Object.fromEntries(
    Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, isSecretKey(k) ? REDACTED : scrubSecretValue(val, extra, depth + 1)]),
  ) as T;
}
