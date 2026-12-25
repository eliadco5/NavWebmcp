import { z } from "zod";
import { roles } from "../roles.js";
import { accessOf } from "../scope.js";
import { defineOperation } from "../types.js";
import { ok, fail } from "../result.js";
import { getNode, expandWildcard, platformManifest } from "../modules.js";
import { registry } from "../registry.js";
import { ShortText, ModuleNodeSchema, ExploreNodeSchema } from "../schemas.js";

export const exploreOperation = () => defineOperation({
  name: "explore",
  title: "Explore",
  description:
    "Browse the module tree. No path: top-level modules. 'a.b': its sub-modules and functions. " +
    "'a.*' or '*': the whole subtree. An array: several paths at once.",
  permission: "read",
  roles: [...roles()],
  alwaysOn: true,
  inputSchema: {
    path: z
      .union([ShortText(128), z.array(ShortText(128)).max(50)])
      .optional()
      .describe("Dot-path, 'x.*', '*', or an array; omit for the overview"),
  },
  // Exactly one group of fields is present, depending on the form of `path`:
  // none → app/description/modules; one path → a node; "x.*" → nodes; array → results.
  outputSchema: {
    app: z.string().optional().describe("Platform name (overview form)"),
    description: z.string().optional(),
    modules: z.array(ModuleNodeSchema).optional().describe("Top-level modules (overview form)"),
    ...ExploreNodeSchema.omit({ description: true }).partial().shape,
    nodes: z.array(ExploreNodeSchema).optional().describe("Descendants (wildcard form)"),
    results: z
      .array(z.union([
        ExploreNodeSchema,
        z.object({ path: z.string(), nodes: z.array(ExploreNodeSchema) }),
        z.object({ path: z.string(), error: z.string() }),
      ]))
      .optional()
      .describe("One entry per requested path (array form)"),
  },
  async handler({ path }, ctx) {
    const access = accessOf(ctx);
    if (path === undefined || path === null) return ok(platformManifest(access, registry));
    if (typeof path === "string" && (path === "*" || path.endsWith(".*"))) {
      return ok({ nodes: expandWildcard(path, access, registry) });
    }
    if (typeof path === "string") {
      const node = getNode(path, access, registry);
      if (!node) return fail("NOT_FOUND", `Module '${path}' not found.`);
      return ok(node);
    }
    // 3.11.3: each node at most once, so one call is bounded by one copy of the
    // tree. A repeated path is answered once; a path a wildcard in the same
    // request already covers is pointed at it instead of expanded again.
    const unique = [...new Set(path)];
    const wildcards = unique.filter((p) => p === "*" || p.endsWith(".*"));
    const coveredBy = (p: string) =>
      wildcards.find((w) => w !== p && (w === "*" || p.startsWith(w.slice(0, -1))));
    const results = unique.map((p) => {
      const cover = coveredBy(p);
      if (cover) return { path: p, error: `Already in '${cover}' in this request.` };
      if (p === "*" || p.endsWith(".*")) return { path: p, nodes: expandWildcard(p, access, registry) };
      const node = getNode(p, access, registry);
      if (!node) return { path: p, error: `Module '${p}' not found.` };
      return node;
    });
    return ok({ results });
  },
});
