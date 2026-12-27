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

/** Text shaped like a credential: a bearer header, a webhook secret (and a
 *  JWT, found by scrubJwts). An app adds its own token formats with
 *  setSecretPatterns (browser) or the server's `secretPatterns` option. */
export const DEFAULT_SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /\bwhsec_[A-Za-z0-9+/=]{16,}/g,
];

/** Runs of the characters a JWT (and its dots) is made of. */
const TOKEN_RUN = /[A-Za-z0-9_.-]+/g;
const JWT_PART = /^[A-Za-z0-9_-]{8,}$/;

/** A JWT is "eyJ" + 8 or more base64url, then two more dot-separated parts of
 *  8 or more, starting at a word boundary. 3.13.2: found by one pass over each
 *  run of token characters, split at its dots, so the time is linear in the
 *  text whatever it holds (the regex took quadratic time on "-eyJ-eyJ…"), and
 *  a JWT right after "-" (PR 7 review) is found like any other. */
function scrubJwts(s: string): string {
  if (!s.includes("eyJ")) return s;
  return s.replace(TOKEN_RUN, (run) => {
    if (!run.includes("eyJ")) return run;
    const parts = run.split(".");
    const out: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      let j = -1;
      if (i + 2 < parts.length && JWT_PART.test(parts[i + 1]) && JWT_PART.test(parts[i + 2])) {
        for (let k = p.indexOf("eyJ"); k !== -1; k = p.indexOf("eyJ", k + 1)) {
          // The start of the part, or right after "-" or "_" (a JWT glued to a
          // name, like session_eyJ…, is still one); never inside a word.
          if ((k === 0 || p[k - 1] === "-" || p[k - 1] === "_") && p.length - k - 3 >= 8) { j = k; break; }
        }
      }
      if (j === -1) { out.push(p); continue; }
      out.push(p.slice(0, j) + REDACTED);
      i += 2; // the JWT's two other parts are part of the redaction
    }
    return out.join(".");
  });
}

/** The element attribute that keeps an element (and what's inside it) out of
 *  every capture: DOM replay, screenshots, the picked element and steps. */
export const SECRET_ATTR = "data-bug-reporter-secret";
export const REDACTED = "[redacted]";

const global = (): { pats: RegExp[] } => {
  const g = globalThis as unknown as { __bugSecretPatterns?: { pats: RegExp[] } };
  return (g.__bugSecretPatterns ??= { pats: [] });
};

const asGlobal = (p: RegExp) => new RegExp(p.source, p.flags.includes("g") ? p.flags : `${p.flags}g`);

/** Add the app's own credential formats (e.g. /\bab1\.[A-Za-z0-9_.-]{20,}/g).
 *  Used as given (PR 7 review: a guard that changed them also missed real
 *  tokens). Keep them linear: a pattern that can fail only after scanning a
 *  long run, from many starts, makes scrubbing slow on large reports. */
export function setSecretPatterns(patterns: readonly RegExp[]): void {
  global().pats = patterns.map(asGlobal);
}

function patterns(extra: readonly RegExp[] = []): RegExp[] {
  return [...DEFAULT_SECRET_PATTERNS, ...global().pats, ...extra.map(asGlobal)];
}

/** `s` with every credential-shaped run replaced. */
export function scrubSecretText(s: string, extra: readonly RegExp[] = []): string {
  let out = scrubJwts(s);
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
