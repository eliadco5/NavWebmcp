/**
 * Credit state the server piggybacks on a top-level Result (NavWebMcp 1.4,
 * docs/credits.md). Present only when the caller should change what it's
 * doing — a steady-state call carries none, so it costs no tokens. `hint` is
 * one plain-language sentence any agent can act on without knowing the
 * protocol.
 */
export interface CreditInfo {
  /** Credits available now (can be negative after an expensive call). */
  balance: number;
  /** Most credits this caller may hold at once. */
  window: number;
  /** What this call cost in total (request + response size, op weight, run time). */
  charged: number;
  /** Credits handed back with this response. */
  granted: number;
  /** When the call was refused: how long to wait before retrying. */
  retryAfterMs?: number;
  /** The server held the call this long before running it (backpressure). */
  heldMs?: number;
  hint?: string;
}

// Client-safe: imported by the browser bundle (webmcp.ts) as well as the server.

/** One failed input field. `path` is dot-joined ("" for the root object). */
export interface ErrorDetail {
  path: string;
  message: string;
}

/**
 * The protocol error object (NavWebMcp ≥ 2.0.0). `code` and `message` are as before;
 * the rest tells an agent what to do next without having to interpret prose.
 */
export interface ProtocolError {
  /** Machine-readable code. Protocol-level codes are listed in PROTOCOL_ERROR_CODES;
   *  operations may add domain codes (NO_AVAILABILITY, ALREADY_REFUNDED, …). */
  code: string;
  message: string;
  /** True when re-sending the identical call may succeed. For INSUFFICIENT_CREDITS,
   *  wait `credits.retryAfterMs` first. */
  retryable: boolean;
  /** Field-level validation failures (INVALID_INPUT). */
  details?: ErrorDetail[];
  /** One-line next step for the agent. */
  hint?: string;
  /** Candidate values, e.g. did-you-mean operation names for UNKNOWN_TOOL. */
  suggestions?: string[];
  /** The top-level request this call belonged to (audit and telemetry key). */
  requestId?: string;
  /** The specific operation call that failed (audit `callId`). */
  callId?: string;
  /** On CONFIRMATION_REQUIRED and CONFIRMATION_STALE (NavWebMcp ≥ 2.6.0): what
   *  the action would do, and the token that approves exactly this call. */
  confirmation?: ConfirmationInfo;
  /** On INPUT_REQUIRED (NavWebMcp ≥ 3.3.0): what the server already has, the
   *  fields it needs now, with choices where it can work them out, and the
   *  fields it will ask for next. */
  input?: InputRequest;
}

/** One choice for an asked field (NavWebMcp ≥ 3.3.0). */
export interface InputOption {
  /** The value to send for the field. */
  value: string | number | boolean;
  /** How to show it to the user. */
  label: string;
  description?: string;
}

/** One field the server asks for (NavWebMcp ≥ 3.3.0). */
export interface InputAsk {
  field: string;
  /** The question to put to the user. */
  prompt: string;
  /** The field's JSON Schema, for an answer the user types. */
  schema: Record<string, unknown>;
  /** The values the server can offer; when present, the answer is one of them. */
  options?: InputOption[];
  /** A suggested answer (3.6.0): pre-filled in a form, the user may change it. */
  default?: string | number | boolean;
  /** 3.8.0: "url" for a secure field (a card, a wallet payment). The user
   *  enters it on this server's page at `url`, never in the chat; the caller
   *  sends `ref` as the field's value. Absent ("form") for an ordinary answer. */
  mode?: "form" | "url";
  /** 3.8.0, secure fields: where the user enters it (a path; absolute on MCP). */
  url?: string;
  /** 3.8.0, secure fields: the opaque reference to send as the field's value. */
  ref?: string;
  /** 3.8.0, secure fields: until when the page and the reference are valid. */
  expiresAt?: string;
  /** 3.8.0, secure fields: the action's id. Once the user is done, the server
   *  runs the call itself and announces it as an `action.completed` event with
   *  this actionId: no re-call needed. */
  actionId?: string;
}

/** What INPUT_REQUIRED carries (NavWebMcp ≥ 3.3.0). Re-call the same operation
 *  with `known` plus an answer for every field in `ask`. */
export interface InputRequest {
  /** The arguments the server already has, validated. */
  known: Record<string, unknown>;
  /** The fields to ask the user for now, all in one go. */
  ask: InputAsk[];
  /** Fields still missing whose questions depend on the answers to `ask`:
   *  the next round asks for them. */
  later: string[];
  /** Optional fields to show the user (3.7.0): they may fill them in or skip
   *  them. Absent when there are none. `known` then has `offersShown: true`. */
  offer?: InputAsk[];
}

/** What a write would do, said before it runs (NavWebMcp ≥ 2.6.0). */
export interface ActionPreview {
  /** One sentence to show the user as is. */
  summary: string;
  /** The same in data: the record affected, the amount, the fee. */
  data?: Record<string, unknown>;
}

/** Approval for one call: the preview the user should see, and a token bound to
 *  this caller, this operation and these arguments. Valid once, until expiresAt. */
export interface ConfirmationInfo {
  preview: ActionPreview;
  token: string;
  expiresAt: string;
  /** 3.6.0: on a write that needs approval on this server's own page, where
   *  the user approves it (a path; absolute on MCP). The token runs the write
   *  only after they have. */
  approvalUrl?: string;
  /** 3.8.0: with approvalUrl, when the server runs the write itself once the
   *  user approves, announced as an `action.completed` event with this actionId. */
  actionId?: string;
}

/** On a Result that was replayed from an earlier call with the same
 *  idempotencyKey (NavWebMcp ≥ 2.1.0): nothing ran again. Absent otherwise. */
export interface IdempotencyInfo {
  key: string;
  replayed: true;
}

export type Success<T> = { success: true; data: T; credits?: CreditInfo; idempotency?: IdempotencyInfo };
export type Failure = { success: false; error: ProtocolError; credits?: CreditInfo };
export type Result<T> = Success<T> | Failure;

/** Protocol-level codes, their retryability, and the default hint. Domain codes not
 *  listed here default to `retryable: false` with no hint. */
export const PROTOCOL_ERROR_CODES = {
  UNAUTHENTICATED:       { retryable: false, hint: "Credentials are missing or expired. Re-authenticate, then retry." },
  FORBIDDEN:             { retryable: false, hint: "The caller's role cannot do this. Do not retry." },
  INVALID_INPUT:         { retryable: false, hint: "Fix the fields listed in details (describe_tool shows the exact schema), then retry once." },
  UNKNOWN_TOOL:          { retryable: false, hint: "No operation has this name. Try suggestions, else use search(); don't guess." },
  NOT_FOUND:             { retryable: false, hint: "The referenced entity does not exist. Use a list or search operation to find a valid id." },
  CONFIRMATION_REQUIRED: { retryable: false, hint: "Show the user confirmation.preview.summary. If they approve, re-call with the same arguments plus confirmationToken: confirmation.token." },
  CONFIRMATION_STALE:    { retryable: false, hint: "The token doesn't match this call: the arguments changed, or it expired or was used. Show the user the new confirmation.preview, then use the new token." },
  CONFIRMATION_DENIED:   { retryable: false, hint: "The user refused. Stop; do not retry." },
  CANCELLED:             { retryable: false, hint: "You cancelled the call; nothing was done." },
  INPUT_REQUIRED:        { retryable: false, hint: "In one message, ask the user for every field in input.ask (offer input.ask[].options when present) and mention each input.offer field as optional, then re-call with input.known plus the answers (leave out offered fields the user skips). Nothing was done yet." },
  INPUT_DECLINED:        { retryable: false, hint: "The user didn't give the details. Stop; do not retry." },
  SECURE_INPUT_PENDING:  { retryable: true,  hint: "The user hasn't finished on the secure page yet. Give them input.ask[].url if they don't have it, and wait for the action.completed event (input.ask[].actionId); without events, re-call with the same arguments once they say they're done. Never ask for card details in the chat." },
  SECURE_INPUT_INVALID:  { retryable: false, hint: "A secure field takes only the ref the server gave (sec_…), for exactly this call. Never put card numbers or other secrets in arguments: leave the field out and the server sends the user a secure page." },
  SECURE_INPUT_EXPIRED:  { retryable: false, hint: "The secure page was cancelled or expired. Call again without the field to get a new page for the user." },
  VALIDATION_FAILED:     { retryable: false, hint: "The write could not be confirmed afterwards. Read the current state before retrying, so you don't repeat a write that did land." },
  INSUFFICIENT_CREDITS:  { retryable: true,  hint: "Out of credits. Wait credits.retryAfterMs, then retry; batch calls with invoke({ calls }) to spend less." },
  FANOUT_LIMIT:          { retryable: false, hint: "The request nests or fans out too far. Flatten it into one invoke batch, or split it into several requests." },
  HANDLER_TIMEOUT:       { retryable: false, hint: "The call ran out of time and may still have taken effect. Check the state before retrying; pass idempotencyKey on writes so a retry is safe." },
  HANDLER_ERROR:         { retryable: true,  hint: "Unexpected server failure. Retry at most once; on a write, pass idempotencyKey so the retry can't write twice." },
  IDEMPOTENCY_CONFLICT:  { retryable: false, hint: "This idempotencyKey was already used with different arguments. Resend the original arguments, or use a new key for a new action." },
  IDEMPOTENCY_IN_PROGRESS: { retryable: true, hint: "A call with this idempotencyKey is still running. Wait a second, then resend the same call to get its result." },
  RATE_LIMITED:          { retryable: true,  hint: "This agent token's hourly call limit is reached. Wait the time in the message, then retry; batch with invoke({ calls }) to make fewer calls." },
  DEPENDENCY_FAILED:     { retryable: false, hint: "This call used a $ref to an earlier call that failed or lacks that path; it was not run. Fix the earlier call or the path in details, then resend the batch." },
} as const satisfies Record<string, { retryable: boolean; hint: string }>;

export type ProtocolErrorCode = keyof typeof PROTOCOL_ERROR_CODES;

export function ok<T>(data: T): Success<T> {
  return { success: true, data };
}

export function fail(
  code: string,
  message: string,
  extra: Partial<Omit<ProtocolError, "code" | "message">> = {}
): Failure {
  const known = (PROTOCOL_ERROR_CODES as Record<string, { retryable: boolean; hint: string } | undefined>)[code];
  const error: ProtocolError = {
    code,
    message,
    retryable: extra.retryable ?? known?.retryable ?? false,
  };
  if (extra.details?.length) error.details = extra.details;
  const hint = extra.hint ?? known?.hint;
  if (hint) error.hint = hint;
  if (extra.suggestions?.length) error.suggestions = extra.suggestions;
  if (extra.requestId) error.requestId = extra.requestId;
  if (extra.callId) error.callId = extra.callId;
  if (extra.confirmation) error.confirmation = extra.confirmation;
  if (extra.input) error.input = extra.input;
  return { success: false, error };
}

/** INVALID_INPUT from Zod issues: one `details` entry per issue, and a message that
 *  names the fields (so agents reading only `message` still see where it failed). */
/** A Zod issue, read loosely (no Zod import: this file is client-safe and tiny). */
export interface ZodIssueLike {
  path: ReadonlyArray<PropertyKey>;
  message: string;
  code?: string;
  errors?: ReadonlyArray<ReadonlyArray<ZodIssueLike>>;
}

/** Zod issues as INVALID_INPUT details: `{ path: "a.b", message }`.
 *  - A missing field says "Required" (Zod 4 says "Invalid input: expected
 *    string, received undefined").
 *  - A union where exactly one option matched the value's type reports that
 *    option's own issue (describe_tool's `name` given 60 names: "Too big: …"),
 *    as Zod 3 did, rather than Zod 4's bare "Invalid input". */
export function issueDetails(issues: ReadonlyArray<ZodIssueLike>, prefix: ReadonlyArray<PropertyKey> = []): { path: string; message: string }[] {
  return issues.flatMap((i) => {
    const path = [...prefix, ...i.path];
    if (i.code === "invalid_union" && i.errors) {
      const typeMismatch = (b: ReadonlyArray<ZodIssueLike>) => b.every((x) => x.code === "invalid_type" && x.path.length === 0);
      const matched = i.errors.filter((b) => b.length > 0 && !typeMismatch(b));
      if (matched.length === 1) return issueDetails(matched[0], path);
    }
    const message = i.code === "invalid_type" && /received undefined$/.test(i.message) ? "Required" : i.message;
    return [{ path: path.map(String).join("."), message }];
  });
}

export function invalidInput(issues: ReadonlyArray<ZodIssueLike>): Failure {
  const details = issueDetails(issues);
  const message = details.map((d) => (d.path ? `${d.path}: ${d.message}` : d.message)).join("; ");
  return fail("INVALID_INPUT", message || "Invalid input.", { details });
}
