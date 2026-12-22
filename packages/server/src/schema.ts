import { z } from "zod";

// Client-safe: imported by webmcp.ts, which runs in the browser.

/** Strict input object: unknown keys are rejected, matching the
 *  `additionalProperties: false` every published input schema advertises. */
export function inputObject<T extends z.ZodRawShape>(shape: T) {
  return z.strictObject(shape);
}

/** `open`: the data may carry keys beyond `shape` (see Operation.openOutput). */
export function outputObject<T extends z.ZodRawShape>(shape: T, open = false) {
  return open ? z.looseObject(shape) : z.object(shape);
}

/** The one JSON Schema converter for every surface: MCP tools/list,
 *  describe_tool, getCapabilities and WebMCP. Draft-07, and repeated
 *  sub-schemas are inlined, never emitted as `$ref`. */
export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema, {
    target: "draft-07", io: "input", reused: "inline", unrepresentable: "any", override: sameAsBefore,
  }) as Record<string, unknown>;
  return finish(json) as Record<string, unknown>;
}

const MAX_SAFE = Number.MAX_SAFE_INTEGER;
/** Set on a branch so Zod doesn't fold `anyOf` into a type list; removed after. */
const KEEP = "x-navwebmcp-keep";

/** Drops the KEEP markers, and puts `default` and `description` last, where
 *  zod-to-json-schema had them, so the published files keep their key order. */
function finish(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(finish);
  if (!v || typeof v !== "object") return v;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { [KEEP]: _keep, default: dflt, description, ...rest } = v as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(rest)) {
    if (SCHEMA_MAPS.has(k) && x && typeof x === "object") {
      out[k] = Object.fromEntries(Object.entries(x).map(([name, s]) => [name, finish(s)]));
    } else out[k] = SUBSCHEMAS.has(k) ? finish(x) : x;
  }
  if ("default" in (v as object)) out.default = dflt;
  if (description !== undefined) out.description = description;
  return out;
}
/** Keywords whose value is a schema (or a list of them), and those whose value
 *  maps names to schemas. Anything else (const, enum, default) is data. */
const SUBSCHEMAS = new Set(["items", "additionalItems", "additionalProperties", "propertyNames", "contains", "not", "anyOf", "allOf", "oneOf", "if", "then", "else"]);
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "definitions", "$defs"]);

/** Keeps the published schemas exactly as they were under Zod 3 and
 *  zod-to-json-schema, so moving to Zod 4 changed no schema and no
 *  capabilityHash. Each rule undoes one difference in Zod 4's converter. */
function sameAsBefore(ctx: { zodSchema: unknown; jsonSchema: Record<string, unknown> }): void {
  const def = (ctx.zodSchema as { _zod: { def: Record<string, unknown> } })._zod.def;
  const json = ctx.jsonSchema;
  if (def.type === "object") {
    const catchall = (def.catchall as { _zod: { def: { type: string } } } | undefined)?._zod.def.type;
    // An object that strips unknown keys was published as closed; a loose one as `true`.
    if (catchall === undefined) json.additionalProperties = false;
    else if (catchall === "unknown") json.additionalProperties = true;
    // A key that may be anything (z.unknown(), z.any()) was never required.
    const shape = def.shape as Record<string, { _zod: { def: { type: string } } }>;
    if (Array.isArray(json.required)) {
      const required = (json.required as string[]).filter((k) => !["unknown", "any"].includes(shape[k]?._zod.def.type));
      if (required.length) json.required = required; else delete json.required;
    }
  }
  // Records with plain string keys: JSON keys are strings anyway. (An enum key keeps it.)
  if (def.type === "record" && JSON.stringify(json.propertyNames) === '{"type":"string"}') delete json.propertyNames;
  // .int() adds the safe-integer range.
  if (json.maximum === MAX_SAFE) delete json.maximum;
  if (json.minimum === -MAX_SAFE) delete json.minimum;
  // A string format (email) carries its own regex as well; `format` alone was published.
  if (def.type === "string" && json.format && json.pattern) {
    const checks = (def.checks ?? []) as { _zod: { def: { format?: string } } }[];
    if (!checks.some((c) => c._zod.def.format === "regex")) delete json.pattern;
  }
  // A discriminated union was published as an anyOf.
  if (def.type === "union" && json.oneOf) {
    json.anyOf = json.oneOf;
    delete json.oneOf;
  }
  // A nullable type with checks (.int(), .max()) was published as an anyOf;
  // Zod 4 folds it into a type list once the checks' keywords are gone.
  if (def.type === "nullable" && Array.isArray(json.anyOf)) {
    const inner = def.innerType as { _zod: { def: { checks?: unknown[] } } };
    if (inner._zod.def.checks?.length) (json.anyOf[0] as Record<string, unknown>)[KEEP] = true;
  }
}

export const ErrorSchema = z.object({
  code: z.string().describe("Machine-readable error code, e.g. NOT_FOUND or FORBIDDEN"),
  message: z.string().describe("Human-readable explanation"),
  retryable: z.boolean().describe("True when re-sending the identical call may succeed"),
  details: z.array(z.object({ path: z.string(), message: z.string() })).optional()
    .describe("Field-level validation failures (INVALID_INPUT)"),
  hint: z.string().optional().describe("One-line next step"),
  suggestions: z.array(z.string()).optional().describe("Candidate values, e.g. did-you-mean operation names"),
  requestId: z.string().optional().describe("The top-level request this call belonged to"),
  callId: z.string().optional().describe("The operation call that failed (audit callId)"),
  confirmation: z.object({
    preview: z.object({ summary: z.string(), data: z.record(z.string(), z.unknown()).optional() }),
    token: z.string(),
    expiresAt: z.string(),
    approvalUrl: z.string().optional().describe("3.6.0: a write the user must approve on this server's page: give them this link; the token runs the write once they have"),
    actionId: z.string().optional().describe("3.8.0: the server runs the write itself once the user approves, announced as action.completed with this actionId"),
  }).optional().describe("CONFIRMATION_REQUIRED / CONFIRMATION_STALE: what it would do, and the token that approves it"),
  input: z.object({
    known: z.record(z.string(), z.unknown()).describe("The arguments the server already has"),
    ask: z.array(z.object({
      field: z.string(),
      prompt: z.string().describe("The question to put to the user"),
      schema: z.record(z.string(), z.unknown()).describe("The field's JSON Schema"),
      options: z.array(z.object({
        value: z.union([z.string(), z.number(), z.boolean()]),
        label: z.string(),
        description: z.string().optional(),
      })).optional().describe("The values the server offers; the answer is one of them"),
      default: z.union([z.string(), z.number(), z.boolean()]).optional().describe("3.6.0: a suggested answer, to offer pre-filled"),
      mode: z.enum(["form", "url"]).optional().describe("3.8.0: \"url\" for a secure field: the user enters it on the page at url, never in the chat"),
      url: z.string().optional().describe("3.8.0, secure fields: the server's page where the user enters it"),
      ref: z.string().optional().describe("3.8.0, secure fields: send this as the field's value once the user is done"),
      expiresAt: z.string().optional().describe("3.8.0, secure fields: until when the page and the ref are valid"),
      actionId: z.string().optional().describe("3.8.0, secure fields: the server runs the call itself once the user is done, announced as action.completed with this actionId"),
    })).describe("The fields to ask the user for now, in one go"),
    later: z.array(z.string()).describe("Fields the next round asks for, once these are answered"),
    offer: z.array(z.object({
      field: z.string(),
      prompt: z.string().describe("The question to put to the user"),
      schema: z.record(z.string(), z.unknown()).describe("The field's JSON Schema"),
      default: z.union([z.string(), z.number(), z.boolean()]).optional().describe("A suggested answer, to offer pre-filled"),
    })).optional().describe("3.7.0: optional fields to show the user, who may fill them in or skip them"),
  }).optional().describe("INPUT_REQUIRED (>= 3.3.0): what the server has, what it needs now, and what comes next"),
});

/** Credit state piggybacked on a top-level Result (CreditInfo in result.ts). */
export const CreditInfoSchema = z.object({
  balance: z.number(),
  window: z.number(),
  charged: z.number(),
  granted: z.number(),
  retryAfterMs: z.number().optional(),
  heldMs: z.number().optional(),
  hint: z.string().optional(),
});

/** Any operation's Result (NavWebMcp ≥ 2.0.0), the data left open: what the spec
 *  (spec/schemas/result.schema.json) and the conformance kit check. */
export const ResultSchema = z.union([
  z.object({
    success: z.literal(true),
    data: z.unknown(),
    credits: CreditInfoSchema.optional(),
    idempotency: z.object({ key: z.string(), replayed: z.literal(true) }).optional(),
  }).strict(),
  z.object({ success: z.literal(false), error: ErrorSchema.strict(), credits: CreditInfoSchema.optional() }).strict(),
]);

/** invoke({ calls }): one Result per call, in request order. */
export const BatchResultSchema = z.object({ results: z.array(ResultSchema) }).strict();

/** The Result envelope the in-page surface (WebMCP execute) actually returns. */
export function envelopeSchema(dataShape: z.ZodRawShape, open = false) {
  return z.discriminatedUnion("success", [
    z.object({ success: z.literal(true), data: outputObject(dataShape, open) }),
    z.object({ success: z.literal(false), error: ErrorSchema }),
  ]);
}

/** Log-only output check. A mismatch is a bug for the contract test to catch;
 *  at runtime the data is still returned. */
export function checkOutput(opName: string, outputSchema: z.ZodRawShape, data: unknown, open = false): void {
  const parsed = outputObject(outputSchema, open).safeParse(data);
  if (!parsed.success) {
    console.warn(
      `[output-schema] '${opName}' returned data that does not match its outputSchema:`,
      parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")
    );
  }
}
