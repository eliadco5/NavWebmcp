import { z } from "zod";
import { accessOf } from "@/lib/scope";
import { defineOperation } from "./types";
import { ok, fail } from "@/lib/result";
import { rankedSearch, searchTree } from "@/lib/modules";
import { registry } from "./registry";
import { ShortText, SearchFnSchema, ModuleNodeSchema } from "./schemas";

export const search = defineOperation({
  name: "search",
  title: "Search",
  description:
    "Find functions by what you want to do: query (e.g. \"refund a guest\") ranks them by relevance. " +
    "Or pattern: a glob over 'module/path/function' ('**' any depth, '*' one segment); a bare word means '**/*word*'.",
  permission: "read",
  roles: ["customer", "support", "admin"],
  alwaysOn: true,
  inputSchema: {
    query: ShortText(200).min(1).optional().describe("Words describing the task"),
    pattern: ShortText(200)
      .min(1)
      .optional()
      .describe('e.g. "*refund*", "finance/**"'),
    limit: z.number().int().min(1).max(50).optional().describe("With query: most results (default 10)"),
  },
  outputSchema: {
    functions: z.array(SearchFnSchema).describe("With query: best match first"),
    modules: z.array(ModuleNodeSchema),
  },
  async handler({ query, pattern, limit }, ctx) {
    if ((query === undefined) === (pattern === undefined)) {
      return fail("INVALID_INPUT", "Pass exactly one of query or pattern.", {
        details: [{ path: query === undefined ? "query" : "pattern", message: "Pass exactly one of query or pattern" }],
      }) as never;
    }
    if (query !== undefined) return ok(rankedSearch(query, accessOf(ctx), registry, limit));
    return ok(searchTree(pattern!, accessOf(ctx), registry));
  },
});
