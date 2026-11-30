import { z } from "zod";
import { defineOperation } from "./types";
import { ok } from "@/lib/result";
import { roleSatisfies } from "@/lib/auth";
import { scopeRefusal } from "@/lib/scope";
import { addLoaded, getLoaded } from "@/lib/loadedTools";
import { getOpByName } from "./dispatch";
import { ShortText } from "./schemas";

const LoadStatus = z.enum(["LOADED", "NO_OP", "FORBIDDEN", "UNKNOWN_TOOL"]);

export const loadTools = defineOperation({
  name: "load_tools",
  title: "Load Tools",
  description:
    "Add functions to tools/list as native tools, for ones you'll call often. Returns the loaded set; no need to re-fetch tools/list.",
  permission: "read",
  roles: ["customer", "support", "admin"],
  alwaysOn: true,
  inputSchema: {
    names: z.array(ShortText(128).min(1)).min(1).max(50).describe("Function names"),
  },
  outputSchema: {
    results: z.array(z.object({
      name: z.string(),
      status: LoadStatus,
      message: z.string().optional(),
    })),
    loaded: z.array(z.string()).describe("Every function now in tools/list through load_tools (2.9.0)"),
    message: z.string(),
  },
  async handler({ names }, ctx) {
    const results: { name: string; status: z.infer<typeof LoadStatus>; message?: string }[] = [];
    const toLoad: string[] = [];
    for (const name of names) {
      const op = getOpByName().get(name);
      if (!op) { results.push({ name, status: "UNKNOWN_TOOL", message: `No operation named '${name}'.` }); continue; }
      if (op.alwaysOn) { results.push({ name, status: "NO_OP", message: "Already always-on." }); continue; }
      if (!roleSatisfies(ctx.role, op.roles)) { results.push({ name, status: "FORBIDDEN", message: `Role '${ctx.role}' cannot access '${name}'.` }); continue; }
      const outOfScope = scopeRefusal(ctx.scope, op);
      if (outOfScope) { results.push({ name, status: "FORBIDDEN", message: outOfScope.message }); continue; }
      toLoad.push(name);
      results.push({ name, status: "LOADED" });
    }
    if (toLoad.length > 0) addLoaded(ctx.token, toLoad);
    // 2.9.0: the tool list inline, as names. A stateless server can only
    // announce list_changed on a subscriptions/listen stream, which agents
    // rarely hold, so they used to re-fetch tools/list just to see the result.
    // The schemas are not repeated here: the host already gets them from
    // tools/list, and describe_tool has them for anyone calling through invoke.
    return ok({
      results,
      loaded: [...getLoaded(ctx.token)].sort(),
      message: toLoad.length > 0 ? `Loaded ${toLoad.length} tool(s).` : "No new tools were loaded.",
    });
  },
});
