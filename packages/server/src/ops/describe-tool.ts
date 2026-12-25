import { z } from "zod";
import { defineOperation } from "../types.js";
import { ok } from "../result.js";
import { getOpByName } from "../dispatch.js";
import { suggestOpNames } from "../execute.js";
import { accessOf, hiddenFrom, principalRefusal, scopeOf, scopeRefusal, type Access } from "../scope.js";
import { inputObject, outputObject, toJsonSchema } from "../schema.js";
import { ShortText, DescribedToolSchema } from "../schemas.js";
import { creditCost } from "../credits-cost.js";
import { isIdempotentOp } from "../ports/idempotency.js";
import { serverConfig, type OpExample } from "../config.js";
import { roles } from "../roles.js";
import { wrapUntrusted, wrappedShape } from "../untrusted.js";

type Example = OpExample;
// Loaded on first use (configure({ examples })): the registry is bundled into the browser, the examples needn't be.
let examplesFile: Promise<Record<string, Example>> | undefined;
const loadExamples = async (): Promise<Record<string, Example>> => {
  const load = serverConfig().examples;
  if (!load) return {};
  return (examplesFile ??= load().then((m) => m as Record<string, Example>));
};

/** Our schemas are draft-07 throughout; the `$schema` key is noise in every reply
 *  (tools/list already leaves it out). */
function bare(schema: Record<string, unknown>): Record<string, unknown> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { $schema: _dialect, ...rest } = schema;
  return rest;
}

/** `wrap`: the caller's connection wraps people's free text (2.9.0), so the
 *  output schema and the example say what it will actually receive. */
function describeOne(name: string, access: Access, examples?: Record<string, Example>, wrap = false): z.infer<ReturnType<typeof DescribedToolSchema>> {
  const op = getOpByName().get(name);
  // 3.9.0: an internal op this caller can't reach is described as a missing name.
  if (!op || hiddenFrom(access, op)) {
    const suggestions = suggestOpNames(name, access);
    return { name, error: "UNKNOWN_TOOL", message: `No operation named '${name}'.`, ...(suggestions.length > 0 ? { suggestions } : {}) };
  }
  const denied = principalRefusal(access, op);
  if (denied) return { name, error: "FORBIDDEN", message: denied };
  const outOfScope = scopeRefusal(scopeOf(access), op);
  if (outOfScope) return { name, error: "FORBIDDEN", message: outOfScope.message };
  const out = wrap ? wrappedShape(op.outputSchema) : op.outputSchema;
  const example = examples?.[op.name];
  return {
    name: op.name, title: op.title, description: op.description,
    permission: op.permission, roles: op.roles, module: op.module,
    requiresConfirmation: op.requiresConfirmation ?? false,
    ...(op.requiresConfirmation && { approval: op.approval ?? "client" }),
    parallelSafe: op.parallelSafe ?? (op.permission === "read"),
    ...(isIdempotentOp(op) && { idempotent: true as const }),
    ...(op.askInfo && { asks: Object.keys(op.askInfo.fields) }),
    ...(op.offerInfo && { offers: Object.keys(op.offerInfo.fields) }),
    credits: creditCost(op),
    inputSchema: bare(toJsonSchema(inputObject(op.inputSchema))),
    outputSchema: bare(toJsonSchema(outputObject(out, op.openOutput))),
    ...serverConfig().guides[op.name],
    ...(example && {
      examples: [wrap ? { ...example, output: wrapUntrusted(outputObject(op.outputSchema, true), example.output) } : example],
    }),
  };
}

export const describeToolOperation = () => {
  const Described = DescribedToolSchema();
  return defineOperation({
  name: "describe_tool",
  title: "Describe Tool",
  description:
    "Full input and output schemas, side effects, next steps and the undo operation for one or more functions. " +
    "Call before invoking one you haven't used.",
  permission: "read",
  roles: [...roles()],
  alwaysOn: true,
  inputSchema: {
    name: z
      .union([ShortText(128).min(1), z.array(ShortText(128).min(1)).max(50)])
      .describe("A function name, or an array of names"),
    examples: z.boolean().optional().describe("Also return a valid example call"),
  },
  // A single name returns one entry at the top level; an array returns { tools }.
  outputSchema: {
    ...Described.partial().shape,
    tools: z.array(Described).optional().describe("Present when an array of names was requested"),
  },
  async handler({ name, examples }, ctx) {
    const ex = examples ? await loadExamples() : undefined;
    const wrap = ctx.meta?.untrusted === "wrap";
    const access = accessOf(ctx);
    if (typeof name === "string") return ok(describeOne(name, access, ex, wrap));
    // 3.11.3: each function once, however often the request repeats it.
    return ok({ tools: [...new Set(name)].map((n) => describeOne(n, access, ex, wrap)) });
  },
  });
};
