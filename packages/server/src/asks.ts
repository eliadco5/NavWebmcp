// Gathering missing input (NavWebMcp 3.3.0).
//
// An operation can name fields the server may ask for (`asks`). They are
// published as optional, so a caller that doesn't know them yet (the free
// times, say) can still call. execute() then answers INPUT_REQUIRED instead of
// running: what it already has, the fields it needs now, with choices where it
// can work them out by running its own reads, and the fields that come next.
// The caller asks the user and calls again. Nothing is held on the server
// between rounds, and nothing runs until every field is there.
import type { z } from "zod";
import { fail, type Failure, type InputAsk, type InputOption, type Result } from "./result.js";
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
  return fail("INPUT_REQUIRED", `${op.title} needs more details before it runs. ${questions}`.trim(), {
    input: { known, ask, later },
  });
}
