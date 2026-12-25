// Data minimisation for the audit trail. The trail must show WHAT was done to
// WHICH record by WHOM — not become a second copy of guests' personal data or
// anyone's credentials. Applied to every event's input and output before it is
// hashed and stored, so nothing sensitive is ever written.

export const REDACTED = "[REDACTED]";

/** Never stored, not even masked: credentials and secrets. */
const SECRET_KEY = /^(password|passwd|pass|secret|token|accessToken|refreshToken|agentToken|authorization|cookie|apiKey|uploadToken)$/i;

/** 3.8.0: card data is never stored either, not even masked (PCI DSS). */
const CARD_KEY = /^(cardNumber|card_number|pan|cvv|cvc|cvv2|csc|securityCode|expMonth|expYear|exp_month|exp_year|track1|track2)$/i;

/** Personal data: the key is kept (so you can see it was supplied), the value isn't. */
const PII_KEY = /(email|phone|cardNumber|card_number|cvv|cvc|ssn|dateOfBirth|dob|address|passport|iban)/i;

/** Per-value and per-event caps, so one large payload can't bloat the log. */
const MAX_STRING = 500;
const MAX_ARRAY = 50;
const MAX_DEPTH = 6;
export const MAX_FIELD_BYTES = 8 * 1024;

export interface RedactOptions {
  /** Extra keys (exact names) to mask for this operation. */
  keys?: string[];
}

/** 3.13.1 (security P10): a card number by its shape (13–19 digits, spaces
 *  and dashes allowed, Luhn-valid), wherever it is in a string. */
const PAN_RUN = /(?<![\d])(?:\d[ -]?){12,18}\d(?![\d])/g;
function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}
/** 3.13.1 (security P10): email addresses and phone numbers inside any text. */
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE = /(?<![\w])\+?\d[\d ().-]{7,}\d(?![\w])/g;

/** Card numbers only, at any depth (the activity feed). */
export function scrubCards<T>(v: T, depth = 0): T {
  if (typeof v === "string") return v.replace(PAN_RUN, (m) => (luhn(m.replace(/[ -]/g, "")) ? "[CARD]" : m)) as T;
  if (v === null || typeof v !== "object" || depth > 20) return v;
  if (Array.isArray(v)) return v.map((x) => scrubCards(x, depth + 1)) as T;
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, scrubCards(x, depth + 1)])) as T;
}

/** Card numbers, emails and phone numbers masked in free text, whatever its key. */
export function scrubText(s: string): string {
  return scrubPhones(
    s
      .replace(PAN_RUN, (m) => (luhn(m.replace(/[ -]/g, "")) ? "[CARD]" : m))
      .replace(EMAIL, "[EMAIL]"),
  );
}

/** A match that starts with an ISO date keeps only the date; the rest of it
 *  (a phone number after the date) is scrubbed again on its own. */
function maskPhone(m: string): string {
  const date = /^\d{4}-\d{2}-\d{2}/.exec(m);
  if (date) return date[0] + scrubPhones(m.slice(date[0].length));
  return m.replace(/\D/g, "").length >= 9 ? "[PHONE]" : m;
}

function scrubPhones(s: string): string {
  return s.replace(PHONE, maskPhone);
}

function walk(value: unknown, extra: Set<string>, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    const s = scrubText(value);
    return s.length > MAX_STRING ? `${s.slice(0, MAX_STRING)}…[+${s.length - MAX_STRING}]` : s;
  }
  if (typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return "[…]";
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY).map((v) => walk(v, extra, depth + 1));
    if (value.length > MAX_ARRAY) items.push(`…[+${value.length - MAX_ARRAY} more]`);
    return items;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY.test(k) || CARD_KEY.test(k)) continue;
    if (PII_KEY.test(k) || extra.has(k)) {
      out[k] = v === undefined || v === null || v === "" ? v : REDACTED;
      continue;
    }
    out[k] = walk(v, extra, depth + 1);
  }
  return out;
}

export function redact(value: unknown, options: RedactOptions = {}): unknown {
  const redacted = walk(value, new Set(options.keys ?? []), 0);
  if (redacted === undefined) return undefined;
  const json = JSON.stringify(redacted);
  if (json && json.length > MAX_FIELD_BYTES) {
    return { truncated: true, bytes: json.length };
  }
  return redacted;
}
