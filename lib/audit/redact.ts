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
/** 3.13.1 (security P10): email addresses and phone numbers inside any text.
 *  Scan 2026-12-27 (S4, A3): an email is found from its "@": the local part
 *  runs back to the previous address (or anything not of its characters), so
 *  addresses joined by %2C, +, - or _ are each masked; one pass, linear. */
const LOCAL_CHAR = /[A-Za-z0-9._%+-]/;
const DOMAIN = /[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}/y;
function scrubEmails(s: string): string {
  let out = "";
  let from = 0;
  for (let at = s.indexOf("@"); at !== -1; at = s.indexOf("@", at + 1)) {
    if (at < from) continue;
    let start = at;
    while (start > from && LOCAL_CHAR.test(s[start - 1])) start--;
    if (start === at) continue;
    DOMAIN.lastIndex = at + 1;
    const d = DOMAIN.exec(s);
    if (!d) continue;
    out += s.slice(from, start) + "[EMAIL]";
    from = at + 1 + d[0].length;
    at = from - 1;
  }
  return out + s.slice(from);
}
const PHONE = /(?<![\w])\+?\d[\d ().-]{7,40}\d(?![\w])/g;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?!\d)/;

/** 3.13.2: only this much of a string is ever pattern-matched (a little more
 *  than is kept, so a value straddling the cut is still seen whole). */
const SCAN_CHARS = MAX_STRING + 128;

/** Scan 2026-12-27 (S4, A3): what directly follows a masked number: more of
 *  a list (separators and digits, ending in a digit), masked with it. */
const NUMBER_TAIL = /[ ().+-]*\d(?:[\d ().+-]*\d)?(?![\w])/y;
const SEPARATORS = /^[ ().+-]*$/;

/** Phone numbers masked; a leading ISO date is kept and the rest scanned
 *  again, in a loop (constant stack, whatever the input). Scan 2026-12-27:
 *  a number right after a masked one (a list longer than one match covers)
 *  is masked too, however few digits it has, so none of a list is left. */
function scrubPhones(s: string): string {
  let out = "";
  let from = 0;
  let masked = -1; // where the last masked number ended
  PHONE.lastIndex = 0;
  const absorbTail = () => {
    NUMBER_TAIL.lastIndex = from;
    const t = NUMBER_TAIL.exec(s);
    // A date after the number is kept (self-review), as it is anywhere else.
    if (t && !ISO_DATE.test(t[0].replace(/^[ ().+-]+/, ""))) { from += t[0].length; PHONE.lastIndex = from; }
    masked = from;
  };
  for (let m = PHONE.exec(s); m; m = PHONE.exec(s)) {
    const hit = m[0];
    const date = ISO_DATE.exec(hit);
    if (date) {
      // Keep the date; look for a phone right after it.
      out += s.slice(from, m.index + date[0].length);
      from = m.index + date[0].length;
      PHONE.lastIndex = from;
      continue;
    }
    const listed = masked >= 0 && SEPARATORS.test(s.slice(masked, m.index));
    if (hit.replace(/\D/g, "").length >= 9 || listed) {
      out += s.slice(from, m.index) + "[PHONE]";
      from = m.index + hit.length;
      absorbTail();
    } else {
      out += s.slice(from, m.index) + hit;
      from = m.index + hit.length;
    }
  }
  return out + s.slice(from);
}

/** Card numbers only, at any depth (the activity feed). */
export function scrubCards<T>(v: T, depth = 0): T {
  if (typeof v === "string") return v.replace(PAN_RUN, (m) => (luhn(m.replace(/[ -]/g, "")) ? "[CARD]" : m)) as T;
  if (v === null || typeof v !== "object" || depth > 20) return v;
  if (Array.isArray(v)) return v.map((x) => scrubCards(x, depth + 1)) as T;
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, scrubCards(x, depth + 1)])) as T;
}

/** Card numbers, emails and phone numbers masked in free text, whatever its key. */
export function scrubText(s: string): string {
  return scrubPhones(scrubEmails(s.replace(PAN_RUN, (m) => (luhn(m.replace(/[ -]/g, "")) ? "[CARD]" : m))));
}

/** 3.13.2: a string as stored: cut to MAX_STRING before any pattern runs (so
 *  the work is bounded whatever the caller sends), masked, and when the cut
 *  falls inside a word, that partial word is dropped too. */
export function boundedText(value: string): string {
  if (value.length <= MAX_STRING) return scrubText(value);
  // Scan 2026-12-27 (S4, A3): the value the scan limit cuts through is never
  // kept, however much masking shortens what comes before it: the word it
  // splits, and a number (spaces and all) running up to the cut.
  let raw = value.slice(0, SCAN_CHARS);
  if (value.length > SCAN_CHARS) {
    if (!/\s/.test(value.charAt(SCAN_CHARS))) raw = raw.replace(/\S+$/, "");
    raw = raw.replace(/[\d().+-][\d\s().+-]*$/, (run) => (/\d/.test(run) ? "" : run));
  }
  const scanned = scrubText(raw);
  if (scanned.length <= MAX_STRING) return `${scanned}…[+${value.length - raw.length}]`;
  let s = scanned.slice(0, MAX_STRING);
  // The cut is inside a run of non-space characters: drop the run's head, so
  // nothing of a value the patterns didn't see whole is kept.
  if (!/\s/.test(scanned.charAt(MAX_STRING))) s = s.replace(/\S+$/, "");
  return `${s}…[+${value.length - s.length}]`;
}

function walk(value: unknown, extra: Set<string>, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return boundedText(value);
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
