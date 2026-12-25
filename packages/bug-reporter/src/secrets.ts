// What never leaves the browser in a report (3.13.0, security P9), and what the
// server strips again before storing one. Pure, no DOM: shared by the browser
// half and @navwebmcp/bug-reporter-server.

/** Keys whose values are secrets, at any depth of any captured value. */
export const SECRET_KEYS: ReadonlySet<string> = new Set([
  "agentToken", "token", "access_token", "refresh_token", "id_token", "password", "client_secret",
  "secret", "webhookSecret", "clientSecret", "authorization", "cookie", "confirmationToken",
  // 3.13.2: header names as servers and browsers spell them.
  "set-cookie", "proxy-authorization", "x-api-key", "api_key", "apiKey", "x-upload-token", "uploadToken",
]);

/** 3.13.2 (Copilot review): `Authorization`, `AccessToken`, `client-secret`,
 *  `X-Api-Key`: a key is a secret key whatever its case and separators. */
const norm = (k: string) => k.toLowerCase().replace(/[-_\s]/g, "");
const SECRET_NORMALISED: ReadonlySet<string> = new Set([...SECRET_KEYS].map(norm));
export function isSecretKey(key: string): boolean {
  return SECRET_NORMALISED.has(norm(key));
}

/** 3.13.2: deeper than this, a value is replaced, never passed through. */
const MAX_SCRUB_DEPTH = 40;

/** Text shaped like a credential: a bearer header, a JWT, a webhook secret.
 *  An app adds its own token formats with setSecretPatterns (browser) or the
 *  server's `secretPatterns` option. */
export const DEFAULT_SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  // 3.13.2 (scan 2026-12-25): a JWT starts only where a run of its alphabet
  // starts, so a run of "-eyJ" without dots is scanned once, not per start.
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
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

/** An app's pattern, global, and (3.13.2) unable to start inside a run of
 *  token characters (letters, digits, "_" and "-"): a match then starts once
 *  per run, which keeps scanning linear in the text's length. */
function guarded(p: RegExp): RegExp {
  const flags = p.flags.includes("g") ? p.flags : `${p.flags}g`;
  return new RegExp(`(?<![A-Za-z0-9_-])(?:${p.source})`, flags);
}

/** Add the app's own credential formats (e.g. /\bab1\.[A-Za-z0-9_.-]{20,}/g). */
export function setSecretPatterns(patterns: readonly RegExp[]): void {
  global().pats = patterns.map(guarded);
}

function patterns(extra: readonly RegExp[] = []): RegExp[] {
  return [...DEFAULT_SECRET_PATTERNS, ...global().pats, ...extra.map(guarded)];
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
  // 3.13.2 (Copilot review): an over-deep subtree is replaced by the marker,
  // never returned as it was (with whatever secrets are below).
  if (depth > MAX_SCRUB_DEPTH) return REDACTED as T;
  if (Array.isArray(v)) return v.map((x) => scrubSecretValue(x, extra, depth + 1)) as T;
  return Object.fromEntries(
    Object.entries(v as Record<string, unknown>).map(([k, val]) => [k, isSecretKey(k) ? REDACTED : scrubSecretValue(val, extra, depth + 1)]),
  ) as T;
}
