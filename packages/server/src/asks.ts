// Gathering missing input (NavWebMcp 3.3.0).
//
// An operation can name fields the server may ask for (`asks`). They are
// published as optional, so a caller that doesn't know them yet (the free
// times, say) can still call. execute() then answers INPUT_REQUIRED instead of
// running: what it already has, the fields it needs now, with choices where it
// can work them out by running its own reads, and the fields that come next.
// The caller asks the user and calls again. Nothing is held on the server
// between rounds, and nothing runs until every field is there.
import { z } from "zod";
import { fail, type Failure, type InputAsk, type InputOption, type Result } from "./result.js";
import { DRY_RUN_FIELD } from "./ports/confirmation.js";
import { toJsonSchema } from "./schema.js";
import type { OperationContext } from "./types.js";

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
}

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
    const description = [schema.description, ASK_NOTE].filter(Boolean).join(" ");
    shape[field] = schema.optional().describe(description);
  }
  return { fields };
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
  const optional = offer.length > 0 ? ` Optional, if the user wants: ${offer.map((o) => o.prompt).join(" ")}` : "";
  const message = ask.length > 0
    ? `${op.title} needs more details before it runs. ${questions}${optional}`
    : `Before ${op.title.toLowerCase()} runs, show the user the optional details they can add.${optional}`;
  return fail("INPUT_REQUIRED", message.trim(), {
    input: { known, ask, later, ...(offer.length > 0 && { offer }) },
  });
}
