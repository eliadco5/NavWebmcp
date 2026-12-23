import { z } from "zod";
import { roles } from "../roles.js";
import { defineOperation } from "../types.js";
import { ok } from "../result.js";
import { getLoaded, removeLoaded } from "../loaded-tools.js";
import { ShortText } from "../schemas.js";

export const unloadToolsOperation = () => defineOperation({
  name: "unload_tools",
  title: "Unload Tools",
  description: "Remove functions added by load_tools. Returns what is still loaded.",
  permission: "read",
  roles: [...roles()],
  alwaysOn: true,
  inputSchema: {
    names: z.array(ShortText(128).min(1)).min(1).max(50).describe("Function names"),
  },
  outputSchema: {
    removed: z.array(z.string()),
    loaded: z.array(z.string()).describe("Every function still in tools/list through load_tools"),
    message: z.string(),
  },
  async handler({ names }, ctx) {
    removeLoaded(ctx.token, names);
    return ok({ removed: names, loaded: [...getLoaded(ctx.token)].sort(), message: `Unloaded ${names.length} tool(s).` });
  },
});
