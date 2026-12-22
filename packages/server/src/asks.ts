// Gathering missing input (NavWebMcp 3.3.0).
//
// An operation can name fields the server may ask for (`asks`). They are
// published as optional, so a caller that doesn't know them yet (the free
// times, say) can still call. execute() then answers INPUT_REQUIRED instead of
// running: what it already has, the fields it needs now, with choices where it
// can work them out by running its own reads, and the fields that come next.
// The caller asks the user and calls again. Nothing is held on the server
// between rounds, and nothing runs until every field is there.
//
// 3.7.0: a `secure` field (a card, a wallet payment) is never asked in the
// chat or a form. The server opens a session on its own page for it and asks
// for it by URL; the caller only ever holds an opaque reference
// (ports/secure-input.ts).
import { z } from "zod";
import { fail, type Failure, type InputAsk, type InputOption, type Result } from "./result.js";
import { toJsonSchema } from "./schema.js";
import type { OperationContext } from "./types.js";
import { CONFIRMATION_TOKEN_FIELD, DRY_RUN_FIELD } from "./ports/confirmation.js";
import { IDEMPOTENCY_KEY_FIELD, canonicalArgs, sha256Hex } from "./ports/idempotency.js";
import { REASON_FIELD, hasInjectedReason } from "./reason.js";
import { SECURE_REF_PATTERN, secureInputPort, secureInputTtlMs } from "./ports/secure-input.js";

/** What a secure payment field charges, worked out by the server from what is known. */
export interface SecurePaymentAmount {
  amount: number;
  /** ISO 4217, e.g. "USD". */
  currency: string;
  /** One line for the payment page ("Bill for reservation res_12"). */
  description: string;
}

/** A field the user enters on this server's page only (3.7.0). */
export interface SecureAskSpec {
  kind: "payment";
  /** The amount, from the server's own records. A failure (no bill, say) is returned as is. */
  amount: (known: Record<string, unknown>, ctx: OperationContext) => Promise<Result<SecurePaymentAmount>>;
}

/** How the server asks for one field. */
export interface AskSpec {
  /** The question to put to the user ("Which time?"). */
  prompt: string;
  /** Fields this one's choices depend on: it is asked once they are known. */
  dependsOn?: string[];
  /** The values to offer, worked out from what is known. Runs other operations
   *  through `makeDispatch(ctx)`, with the caller's role, scope and audit. A
   *  failure (no free time that day, say) is returned to the caller as is. */
  options?: (known: Record<string, unknown>, ctx: OperationContext) => Promise<Result<InputOption[]>>;
  /** A suggested answer (3.6.0), shown pre-filled in a form: the caller's own
   *  name, say. Undefined for none. */
  suggest?: (known: Record<string, unknown>, ctx: OperationContext) => Promise<string | number | boolean | undefined> | string | number | boolean | undefined;
  /** 3.7.0: the user enters this on the server's page, never through the
   *  client. Asked last, once every other asked field is known. The field
   *  accepts only the reference the server gives; the handler gets the
   *  resolved value (a SecurePaymentMethod) in its place. */
  secure?: SecureAskSpec;
}

/** What a secure field is published as: the reference only. */
export const SecureRefSchema = () =>
  z.string().regex(SECURE_REF_PATTERN, "Expected the ref the server gave (sec_…)");

export const SECURE_NOTE =
  "Secure: leave it out and the server sends the user a page to enter it; then send the ref it gives. Never ask the user for card details in the chat.";

/** Fields the server may ask for, by input field name, in the order to ask them. */
export type AsksSpec = Record<string, AskSpec>;

/** Filled by defineOperation from `asks`; read by execute(). */
export interface AskInfo {
  fields: Record<string, { spec: AskSpec; schema: z.ZodType }>;
}

/** Added to an asked field's published description. */
export const ASK_NOTE = "Optional: if left out, the server asks for it.";

/** Publish every asked field as optional, and remember the field's own schema
 *  for the questions. Throws on a field the input doesn't have. */
export function installAsks(opName: string, asks: AsksSpec, inputSchema: z.ZodRawShape): AskInfo {
  const shape = inputSchema as unknown as Record<string, z.ZodType>;
  const fields: AskInfo["fields"] = {};
  for (const [field, spec] of Object.entries(asks)) {
    const schema = shape[field];
    if (!schema) throw new Error(`${opName}: asks names "${field}", which isn't in its inputSchema`);
    for (const d of spec.dependsOn ?? []) {
      if (!shape[d]) throw new Error(`${opName}: asks.${field}.dependsOn names "${d}", which isn't in its inputSchema`);
    }
    fields[field] = { spec, schema };
    if (spec.secure) {
      if (spec.options || spec.suggest) throw new Error(`${opName}: asks.${field} is secure; it takes no options or suggest`);
      const description = [schema.description, SECURE_NOTE].filter(Boolean).join(" ");
      shape[field] = SecureRefSchema().optional().describe(description);
      continue;
    }
    const description = [schema.description, ASK_NOTE].filter(Boolean).join(" ");
    shape[field] = schema.optional().describe(description);
  }
  return { fields };
}

/** The secure fields of an operation, in asking order (3.7.0). */
export function secureFields(op: { askInfo?: AskInfo } | undefined): string[] {
  if (!op?.askInfo) return [];
  return Object.entries(op.askInfo.fields).filter(([, f]) => f.spec.secure).map(([k]) => k);
}

/** What a secure reference is bound to: the call's own arguments, without the
 *  control fields and the secure fields themselves. The page and the retry
 *  must agree on it, so the user pays for exactly what they were shown. */
export async function secureBindingHash(op: object & { askInfo?: AskInfo }, data: Record<string, unknown>): Promise<string> {
  const bound = { ...data };
  for (const k of [IDEMPOTENCY_KEY_FIELD, CONFIRMATION_TOKEN_FIELD, DRY_RUN_FIELD, "confirm", ...secureFields(op)]) delete bound[k];
  if (hasInjectedReason(op)) delete bound[REASON_FIELD];
  for (const [k, v] of Object.entries(bound)) if (v === undefined) delete bound[k];
  return sha256Hex(canonicalArgs(bound));
}

/** The URL ask for a secure field: what the caller and the user need, and no schema of the secret. */
function secureAsk(field: string, prompt: string, s: { path: string; ref: string; expiresAt: string }): InputAsk {
  return {
    field, prompt, mode: "url", url: s.path, ref: s.ref, expiresAt: s.expiresAt,
    schema: { type: "string", pattern: SECURE_REF_PATTERN.source, description: `Send "${s.ref}" once the user has finished on the page.` },
  };
}

/** The asked fields a call leaves out, in the order the operation asks them.
 *  The credits policy charges such a call as a read: nothing runs. */
export function missingAsks(op: { askInfo?: AskInfo } | undefined, args: unknown): string[] {
  if (!op?.askInfo) return [];
  const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  return Object.keys(op.askInfo.fields).filter((f) => a[f] === undefined);
}

function fieldSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _drop, ...json } = toJsonSchema(schema);
  return json;
}

/** The INPUT_REQUIRED answer for a call that left out asked fields, or an
 *  options failure as is. `data` is the call's validated input. */
export async function gatherInput(
  op: { name: string; title: string; askInfo?: AskInfo },
  data: Record<string, unknown>,
  missing: string[],
  ctx: OperationContext,
): Promise<Failure> {
  const fields = op.askInfo!.fields;
  const known: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) if (v !== undefined) known[k] = v;
  const ask: InputAsk[] = [];
  const later: string[] = [];
  // 3.7.0: a secure field waits for every ordinary one, so its page shows
  // (and its reference is bound to) the call's final arguments.
  const ordinaryMissing = missing.some((f) => !fields[f].spec.secure);
  for (const field of missing) {
    const { spec, schema } = fields[field];
    if ((spec.dependsOn ?? []).some((d) => known[d] === undefined)) {
      later.push(field);
      continue;
    }
    if (spec.secure) {
      if (ordinaryMissing) {
        later.push(field);
        continue;
      }
      const priced = await spec.secure.amount(known, ctx);
      if (!priced.success) return priced;
      const actor = ctx.actor;
      const { record, ref } = await secureInputPort().create({
        userId: actor?.userId ?? ctx.userId,
        clientId: actor?.agent?.clientId ?? "",
        ...(actor?.agent?.name && { clientName: actor.agent.name }),
        operation: op.name, field,
        bindingHash: await secureBindingHash(op, known),
        kind: spec.secure.kind,
        amount: priced.data.amount, currency: priced.data.currency, description: priced.data.description,
        expiresAt: new Date(Date.now() + secureInputTtlMs()).toISOString(),
      });
      ask.push(secureAsk(field, spec.prompt, { path: record.path, ref, expiresAt: record.expiresAt }));
      continue;
    }
    let options: InputOption[] | undefined;
    if (spec.options) {
      const r = await spec.options(known, ctx);
      if (!r.success) return r;
      options = r.data;
    }
    const suggested = spec.suggest ? await spec.suggest(known, ctx) : undefined;
    ask.push({ field, prompt: spec.prompt, schema: fieldSchema(schema), ...(options && { options }), ...(suggested !== undefined && { default: suggested }) });
  }
  const questions = ask.map((a) => a.prompt).join(" ");
  const secure = ask.filter((a) => a.mode === "url");
  const where = secure.length
    ? ` The user enters ${secure.map((a) => a.field).join(", ")} on the secure page at input.ask[].url, not in the chat; then re-call with input.known plus each field set to its ref.`
    : "";
  return fail("INPUT_REQUIRED", `${op.title} needs more details before it runs. ${questions}${where}`.trim(), {
    input: { known, ask, later },
    ...(secure.length && {
      hint: "Ask the user for the other fields in input.ask in one message. For each ask with mode \"url\", give the user its url to open (never ask for card details in the chat), then re-call with input.known, the answers, and that field set to its ref.",
    }),
  });
}

/** A secure field's reference, resolved for the handler (3.7.0): the value
 *  the user entered on the page, used once, for exactly this call. A failure
 *  says what to do; a pending page carries its ask again. */
export async function resolveSecureFields(
  op: { name: string; title: string; askInfo?: AskInfo },
  data: Record<string, unknown>,
  ctx: OperationContext,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; failure: Failure }> {
  const fields = secureFields(op);
  if (fields.length === 0) return { ok: true, data };
  const actor = ctx.actor;
  const bindingHash = await secureBindingHash(op, data);
  const out = { ...data };
  for (const field of fields) {
    const ref = data[field];
    if (typeof ref !== "string" || !SECURE_REF_PATTERN.test(ref)) return { ok: false, failure: invalidSecure(field) };
    const r = await secureInputPort().redeem(ref, {
      userId: actor?.userId ?? ctx.userId, clientId: actor?.agent?.clientId ?? "",
      operation: op.name, field, bindingHash,
    });
    if (r.ok) {
      out[field] = r.value;
      continue;
    }
    if (r.reason === "pending" && r.record) {
      const known = { ...data };
      delete known[field];
      return { ok: false, failure: fail("SECURE_INPUT_PENDING", `The user hasn't finished entering ${field} on the secure page yet; nothing was done.`, {
        input: { known, ask: [secureAsk(field, op.askInfo!.fields[field].spec.prompt, { path: r.record.path, ref, expiresAt: r.record.expiresAt })], later: [] },
      }) };
    }
    if (r.reason === "used" || r.reason === "cancelled" || r.reason === "expired") {
      const why = r.reason === "used" ? "was already used" : r.reason === "cancelled" ? "was cancelled by the user" : "expired";
      return { ok: false, failure: fail("SECURE_INPUT_EXPIRED", `The secure ${field} ${why}; nothing was done.`) };
    }
    return { ok: false, failure: invalidSecure(field) };
  }
  return { ok: true, data: out };
}

/** Never echoes the value: it may be a card number pasted by mistake. */
export function invalidSecure(field: string): Failure {
  return fail("SECURE_INPUT_INVALID", `${field} takes only the ref the server gave for this call; nothing was done.`, {
    details: [{ path: field, message: "Not a ref for this call (its value isn't shown)" }],
  });
}
