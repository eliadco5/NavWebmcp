// The always-on operations (NavWebMcp § 5): eight for navigation and meta,
// four for UI components. Built on first call from the configured roles and
// settings, so call configure() first.

import type { Operation } from "../types.js";
import { exploreOperation } from "./explore.js";
import { searchOperation } from "./search.js";
import { describeToolOperation } from "./describe-tool.js";
import { invokeOperation } from "./invoke.js";
import { loadToolsOperation } from "./load-tools.js";
import { unloadToolsOperation } from "./unload-tools.js";
import { getContextOperation } from "./get-context.js";
import { getCapabilitiesOperation } from "./get-capabilities.js";
import { uiOperations } from "./ui.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyOp = Operation<any, any>;

let built: AnyOp[] | undefined;

/** explore, search, describe_tool, invoke, load_tools, unload_tools,
 *  getContext, getCapabilities, ui_list, ui_get_state, ui_set_state, ui_action.
 *  The same objects on every call. */
export function alwaysOnOperations(): AnyOp[] {
  built ??= [
    exploreOperation(), searchOperation(), describeToolOperation(), invokeOperation(),
    loadToolsOperation(), unloadToolsOperation(), getContextOperation(), getCapabilitiesOperation(),
    ...uiOperations(),
  ];
  return built;
}
