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
// 3.8.0: a `secure` field (a card, a wallet payment) is never asked in the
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
import { SECURE_REF_PATTERN, secureInputPort, secureInputTtlMs, type SecureInputRecord } from "./ports/secure-input.js";
import { waitForOutcome, type DeferredCall } from "./ports/deferred.js";

/** What a secure payment field charges, worked out by the server from what is known. */
export interface SecurePaymentAmount {
  amount: number;
  /** ISO 4217, e.g. "USD". */
  currency: string;
  /** One line for the payment page ("Bill for reservation res_12"). */
  description: string;
}

/** A field the user enters on this server's page only (3.8.0). */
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
  /** 3.8.0: the user enters this on the server's page, never through the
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
export const ASK_NOTE = "Omit: server asks.";

// ── Offers (3.7.0) ──────────────────────────────────────────────────────────
//
// An optional field the user would see on the site's own form (a comment, say)
// but that an agent only asks about if the user brings it up. An operation
// names it in `offers`; an agent's call that leaves it out answers
// INPUT_REQUIRED once, with the field in `input.offer`, so the user sees it and
// may fill it in or skip it. `input.known` then carries `offersShown: true`, so
// the re-call runs.

/** How the server offers one optional field. */
export interface OfferSpec {
  /** The question to put to the user ("Any comment for the restaurant?"). */
  prompt: string;
  /** A suggested answer, shown pre-filled in a form. Undefined for none. */
  suggest?: AskSpec["suggest"];
}

/** Optional fields the server offers the user, by input field name, in order. */
export type OffersSpec = Record<string, OfferSpec>;

/** Filled by defineOperation from `offers`; read by execute(). */
export interface OfferInfo {
  fields: Record<string, { spec: OfferSpec; schema: z.ZodType }>;
}

/** The control field that says the user has seen the offers: execute() strips
 *  it before the handler runs. */
export const OFFERS_SHOWN_FIELD = "offersShown";

/** Added to an offered field's published description. */
export const OFFER_NOTE = "Omit: offered to the user once.";

// Kept short: every byte counts in describe_tool(book).
export const OffersShownSchema = () => z.boolean().describe("From input.known");

/** Mark every offered field in its published description, remember its schema,
 *  and publish `offersShown`. Throws on a field the input doesn't have, a field
 *  that isn't optional, or one that `asks` also names. */
export function installOffers(opName: string, offers: OffersSpec, inputSchema: z.ZodRawShape, asks?: AsksSpec): OfferInfo {
  const shape = inputSchema as unknown as Record<string, z.ZodType>;
  const fields: OfferInfo["fields"] = {};
  for (const [field, spec] of Object.entries(offers)) {
    const schema = shape[field];
    if (!schema) throw new Error(`${opName}: offers names "${field}", which isn't in its inputSchema`);
    if (asks?.[field]) throw new Error(`${opName}: "${field}" is in both asks and offers`);
    if (!schema.isOptional()) throw new Error(`${opName}: offers names "${field}", which isn't optional`);
    // The question's schema is the field's own, without the optional wrapper;
    // its description may sit on either.
    const inner = schema instanceof z.ZodOptional ? (schema.unwrap() as z.ZodType) : schema;
    const own = schema.description ?? inner.description;
    fields[field] = { spec, schema: own && !inner.description ? inner.describe(own) : inner };
    shape[field] = schema.describe([own, OFFER_NOTE].filter(Boolean).join(" "));
  }
  if (!(OFFERS_SHOWN_FIELD in shape)) shape[OFFERS_SHOWN_FIELD] = OffersShownSchema().optional();
  return { fields };
}

/** The offered fields a call leaves out, in offering order: empty when the
 *  call says the user has seen them (`offersShown: true`), or when the caller
 *  isn't an agent (a person on the site sees the form itself). The credits
 *  policy charges an offer round as a read: nothing runs. */
export function missingOffers(op: { offerInfo?: OfferInfo } | undefined, args: unknown, actor?: { type: string }): string[] {
  if (!op?.offerInfo || actor?.type !== "agent") return [];
  const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  if (a[OFFERS_SHOWN_FIELD] === true || a[DRY_RUN_FIELD] === true) return [];
  return Object.keys(op.offerInfo.fields).filter((f) => a[f] === undefined);
}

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

/** The secure fields of an operation, in asking order (3.8.0). */
export function secureFields(op: { askInfo?: AskInfo } | undefined): string[] {
  if (!op?.askInfo) return [];
  return Object.entries(op.askInfo.fields).filter(([, f]) => f.spec.secure).map(([k]) => k);
}

/** What a secure reference is bound to: the call's own arguments, without the
 *  control fields and the secure fields themselves. The page and the retry
 *  must agree on it, so the user pays for exactly what they were shown. */
export async function secureBindingHash(op: object & { askInfo?: AskInfo }, data: Record<string, unknown>): Promise<string> {
  const bound = { ...data };
  for (const k of [IDEMPOTENCY_KEY_FIELD, CONFIRMATION_TOKEN_FIELD, DRY_RUN_FIELD, OFFERS_SHOWN_FIELD, "confirm", ...secureFields(op)]) delete bound[k];
  if (hasInjectedReason(op)) delete bound[REASON_FIELD];
  for (const [k, v] of Object.entries(bound)) if (v === undefined) delete bound[k];
  return sha256Hex(canonicalArgs(bound));
}

/** The URL ask for a secure field: what the caller and the user need, and no schema of the secret. */
function secureAsk(field: string, prompt: string, s: { path: string; ref: string; expiresAt: string; actionId: string }): InputAsk {
  return {
    field, prompt, mode: "url", url: s.path, ref: s.ref, expiresAt: s.expiresAt, actionId: s.actionId,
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
  op: { name: string; title: string; askInfo?: AskInfo; offerInfo?: OfferInfo },
  data: Record<string, unknown>,
  missing: string[],
  ctx: OperationContext,
  offered: string[] = [],
): Promise<Failure> {
  const fields = op.askInfo?.fields ?? {};
  const known: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) if (v !== undefined) known[k] = v;
  const ask: InputAsk[] = [];
  const later: string[] = [];
  // 3.8.0: a secure field waits for every ordinary one, so its page shows
  // (and its reference is bound to) the call's final arguments.
  const ordinaryMissing = missing.some((f) => !fields[f].spec.secure);
  // 3.7.0: the optional fields to show the user, this round only.
  const offer: InputAsk[] = [];
  for (const field of offered) {
    const { spec, schema } = op.offerInfo!.fields[field];
    const suggested = spec.suggest ? await spec.suggest(known, ctx) : undefined;
    offer.push({ field, prompt: spec.prompt, schema: fieldSchema(schema), ...(suggested !== undefined && { default: suggested }) });
  }
  if (offer.length > 0) known[OFFERS_SHOWN_FIELD] = true;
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
        // 3.8.0: the server runs this call itself once the user is done.
        call: deferredCallOf(op.name, known, ctx),
      });
      ask.push(secureAsk(field, spec.prompt, { path: record.path, ref, expiresAt: record.expiresAt, actionId: record.id }));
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
    ? ` The user enters ${secure.map((a) => a.field).join(", ")} on the secure page at input.ask[].url, not in the chat. Once they're done the server runs it and sends an action.completed event (actionId ${secure.map((a) => a.actionId).join(", ")}); without events, re-call with input.known plus each field set to its ref.`
    : "";
  const optional = offer.length > 0 ? ` Optional, if the user wants: ${offer.map((o) => o.prompt).join(" ")}` : "";
  const message = ask.length > 0
    ? `${op.title} needs more details before it runs. ${questions}${optional}${where}`
    : `Before ${op.title.toLowerCase()} runs, show the user the optional details they can add.${optional}`;
  return fail("INPUT_REQUIRED", message.trim(), {
    input: { known, ask, later, ...(offer.length > 0 && { offer }) },
    ...(secure.length && {
      hint: "Give the user input.ask[].url to open (never ask for card details in the chat). The server finishes the call when they're done and announces it as an action.completed event with input.ask[].actionId: subscribe (events/poll, events/stream or a webhook) and wait. Without events, once they say they're done, re-call with input.known plus the field set to its ref: you get the same outcome.",
    }),
  });
}

/** The call to record with a page, so the server can finish it itself (3.8.0). */
export function deferredCallOf(operation: string, args: Record<string, unknown>, ctx: OperationContext): DeferredCall {
  const actor = ctx.actor ?? { type: "system" as const, userId: ctx.userId, role: ctx.role, assurance: "asserted" as const };
  return {
    operation,
    args: { ...args },
    caller: {
      userId: actor.userId, role: actor.role, actor, channel: ctx.meta?.channel ?? "internal",
      ...(ctx.scope && { scope: ctx.scope }), ...(ctx.principal && { principal: ctx.principal }),
      ...(ctx.service && { service: ctx.service }),
    },
    requestedAt: Date.now(),
  };
}

/** A secure field's reference, resolved for the handler (3.8.0): the value
 *  the user entered on the page, used once, for exactly this call. A failure
 *  says what to do; a pending page carries its ask again. A reference already
 *  used answers with that run's outcome (the server may have run the call
 *  itself), so a retry never charges twice. `used` lists the sessions redeemed. */
export async function resolveSecureFields(
  op: { name: string; title: string; askInfo?: AskInfo },
  data: Record<string, unknown>,
  ctx: OperationContext,
): Promise<{ ok: true; data: Record<string, unknown>; used: SecureInputRecord[] } | { ok: false; result: Result<unknown> }> {
  const fields = secureFields(op);
  if (fields.length === 0) return { ok: true, data, used: [] };
  const actor = ctx.actor;
  const bindingHash = await secureBindingHash(op, data);
  const out = { ...data };
  const used: SecureInputRecord[] = [];
  const deferred = ctx.meta?.deferred?.kind === "payment" ? ctx.meta.deferred : undefined;
  for (const field of fields) {
    const binding = { userId: actor?.userId ?? ctx.userId, clientId: actor?.agent?.clientId ?? "", operation: op.name, field, bindingHash };
    const ref = data[field];
    // The page's route running the call: the session by its id.
    const byPage = deferred && deferred.field === field && ref === undefined;
    if (!byPage && (typeof ref !== "string" || !SECURE_REF_PATTERN.test(ref))) return { ok: false, result: invalidSecure(field) };
    const r = byPage ? await secureInputPort().redeemById(deferred.id, binding) : await secureInputPort().redeem(ref as string, binding);
    if (r.ok) {
      out[field] = r.value;
      used.push(r.record);
      continue;
    }
    if (r.reason === "pending" && r.record && !byPage) {
      const known = { ...data };
      delete known[field];
      return { ok: false, result: fail("SECURE_INPUT_PENDING", `The user hasn't finished entering ${field} on the secure page yet; nothing was done.`, {
        input: { known, ask: [secureAsk(field, op.askInfo!.fields[field].spec.prompt, { path: r.record.path, ref: ref as string, expiresAt: r.record.expiresAt, actionId: r.record.id })], later: [] },
      }) };
    }
    if (r.reason === "used" && r.record) {
      // Already run (by the server, or an earlier retry): its outcome, once there.
      const id = r.record.id;
      const outcome = r.record.outcome ?? (await waitForOutcome(async () => (await secureInputPort().get(id))?.outcome, { nested: (ctx.meta?.depth ?? 0) > 0 }));
      if (outcome?.result) {
        // Nothing ran again: audited and charged as a replay.
        if (ctx.meta) ctx.meta.idempotencyReplayed = true;
        return { ok: false, result: outcome.result };
      }
      return { ok: false, result: fail("SECURE_INPUT_PENDING", `The payment for ${field} is being processed; nothing new was run.`, {
        retryable: true, hint: "Wait for the action.completed event, or re-send the same call in a few seconds for its outcome.",
      }) };
    }
    if (r.reason === "used" || r.reason === "cancelled" || r.reason === "expired") {
      const why = r.reason === "used" ? "was already used" : r.reason === "cancelled" ? "was cancelled by the user" : "expired";
      return { ok: false, result: fail("SECURE_INPUT_EXPIRED", `The secure ${field} ${why}; nothing was done.`) };
    }
    return { ok: false, result: invalidSecure(field) };
  }
  return { ok: true, data: out, used };
}

/** Never echoes the value: it may be a card number pasted by mistake. */
export function invalidSecure(field: string): Failure {
  return fail("SECURE_INPUT_INVALID", `${field} takes only the ref the server gave for this call; nothing was done.`, {
    details: [{ path: field, message: "Not a ref for this call (its value isn't shown)" }],
  });
}
