import { z } from "zod";
import { defineOperation } from "./types";
import { ok } from "@/lib/result";
import { roleSatisfies } from "@/lib/auth";
import { getOpByName } from "./dispatch";
import { suggestOpNames } from "./execute";
import { accessOf, roleOf, scopeOf, scopeRefusal, type Access } from "@/lib/scope";
import { inputObject, outputObject, toJsonSchema } from "@/lib/schema";
import { ShortText, DescribedToolSchema } from "./schemas";
import { creditCost } from "@/lib/credits/policy";
import { isIdempotentOp } from "@/lib/idempotency/port";
import { GUIDES } from "./guides";
import { wrapUntrusted, wrappedShape } from "@/lib/untrusted";

type Example = { input: Record<string, unknown>; output: unknown };
// Loaded on first use: the registry is bundled into the browser, the examples needn't be.
let examplesFile: Promise<Record<string, Example>> | undefined;
const loadExamples = () => (examplesFile ??= import("./examples.json").then((m) => (m.default ?? m) as unknown as Record<string, Example>));

/** Our schemas are draft-07 throughout; the `$schema` key is noise in every reply
 *  (tools/list already leaves it out). */
function bare(schema: Record<string, unknown>): Record<string, unknown> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { $schema: _dialect, ...rest } = schema;
  return rest;
}

/** `wrap`: the caller's connection wraps people's free text (2.9.0), so the
 *  output schema and the example say what it will actually receive. */
function describeOne(name: string, access: Access, examples?: Record<string, Example>, wrap = false): z.infer<typeof DescribedToolSchema> {
  const op = getOpByName().get(name);
  if (!op) {
    const suggestions = suggestOpNames(name, access);
    return { name, error: "UNKNOWN_TOOL", message: `No operation named '${name}'.`, ...(suggestions.length > 0 ? { suggestions } : {}) };
  }
  const role = roleOf(access);
  if (!roleSatisfies(role, op.roles)) return { name, error: "FORBIDDEN", message: `Role '${role}' cannot access '${name}'.` };
  const outOfScope = scopeRefusal(scopeOf(access), op);
  if (outOfScope) return { name, error: "FORBIDDEN", message: outOfScope.message };
  const out = wrap ? wrappedShape(op.outputSchema) : op.outputSchema;
  const example = examples?.[op.name];
  return {
    name: op.name, title: op.title, description: op.description,
    permission: op.permission, roles: op.roles, module: op.module,
    requiresConfirmation: op.requiresConfirmation ?? false,
    parallelSafe: op.parallelSafe ?? (op.permission === "read"),
    ...(isIdempotentOp(op) && { idempotent: true as const }),
    credits: creditCost(op),
    inputSchema: bare(toJsonSchema(inputObject(op.inputSchema))),
    outputSchema: bare(toJsonSchema(outputObject(out, op.openOutput))),
    ...GUIDES[op.name],
    ...(example && {
      examples: [wrap ? { ...example, output: wrapUntrusted(outputObject(op.outputSchema, true), example.output) } : example],
    }),
  };
}

export const describeTool = defineOperation({
  name: "describe_tool",
  title: "Describe Tool",
  description:
    "Full input and output schemas, side effects, next steps and the undo operation for one or more functions. " +
    "Call before invoking one you haven't used.",
  permission: "read",
  roles: ["customer", "support", "admin"],
  alwaysOn: true,
  inputSchema: {
    name: z
      .union([ShortText(128).min(1), z.array(ShortText(128).min(1)).max(50)])
      .describe("A function name, or an array of names"),
    examples: z.boolean().optional().describe("Also return a valid example call"),
  },
  // A single name returns one entry at the top level; an array returns { tools }.
  outputSchema: {
    ...DescribedToolSchema.partial().shape,
    tools: z.array(DescribedToolSchema).optional().describe("Present when an array of names was requested"),
  },
  async handler({ name, examples }, ctx) {
    const ex = examples ? await loadExamples() : undefined;
    const wrap = ctx.meta?.untrusted === "wrap";
    const access = accessOf(ctx);
    if (typeof name === "string") return ok(describeOne(name, access, ex, wrap));
    return ok({ tools: name.map((n) => describeOne(n, access, ex, wrap)) });
  },
});
