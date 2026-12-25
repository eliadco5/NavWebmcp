import { z } from "zod";
import { defineOperation } from "../types.js";
import { ok, fail, type Result } from "../result.js";
import {
  UI_ERROR,
  UI_KINDS,
  ComponentId,
  TabRef,
  UiComponentContractSchema,
  UiViewSchema,
  UiSetStateResultSchema,
  UiActionResultSchema,
  type UiCommand,
  type UiSetStateResult,
  type UiActionResult,
} from "../ui/contract.js";
import { uiRelay, type UiRelayPort } from "../ports/ui-relay.js";

// The four ui_* meta-ops (NavWebMcp 1.3.0, docs/ui-components.md).
//
// These handlers are the SERVER implementation, used by external MCP clients
// (and by invoke): they read the caller's published page snapshots and relay
// changes to the caller's open tab. In the page itself, the host's WebMCP wiring
// routes the same ops to the page's own components instead (`runsInPage`), so
// an in-page agent acts on the live registry with no round trip.

import { roles } from "../roles.js";
import { accessOf, canAccess } from "../scope.js";
import { getOpByName } from "../registry.js";
import type { OperationContext } from "../types.js";

const noPage = () =>
  fail(UI_ERROR.NO_PAGE, "The user has no open app tab to operate. Ask them to open the app, then retry.");

const tabIdField = () => TabRef().optional().describe("A browser tab from ui_list; omit for the one in view");

/** The relay, or a failure when this process has no relay installed (it is
 *  installed by the host; see ports/ui-relay.ts). */
function port(): UiRelayPort | Result<never> {
  return uiRelay() ?? fail(UI_ERROR.NO_PAGE, "The UI relay is not available on this surface.");
}
const isFailure = (x: UiRelayPort | Result<never>): x is Result<never> => "success" in x;

/** 3.12.0 (security P5): a component shows the data of its `operation`; a
 *  caller (a scoped token, say) that may not call it can't use the component. */
function blocked(c: { operation?: string }, ctx: OperationContext): boolean {
  if (!c.operation) return false;
  const op = getOpByName().get(c.operation);
  return op !== undefined && !canAccess(accessOf(ctx), op);
}
const outOfScope = (id: string) =>
  fail("FORBIDDEN", `Component '${id}' shows data this token may not read.`, { details: [{ path: "scope", message: "outside the token's scope" }] });

async function relay<T>(userId: string, tabId: string | undefined, cmd: UiCommand, ctx?: OperationContext, shape?: z.ZodRawShape): Promise<Result<T>> {
  const r = port();
  if (isFailure(r)) return r;
  const page = await r.pickPage(userId, tabId);
  if (!page) return noPage();
  const target = page.components.find((c) => c.id === cmd.componentId);
  if (ctx && target && blocked(target, ctx)) return outOfScope(target.id);
  await r.enqueueCommand(userId, page.tabId, cmd);
  const result = await r.awaitResult(userId, cmd.cmdId);
  if (!result) {
    return fail(UI_ERROR.TIMEOUT, "The user's tab did not respond in time (it may be closed or asleep). Nothing is known to have changed; check with ui_get_state.");
  }
  // 3.13.0 (security P9): the page's answer is only what the operation
  // declares (unknown keys dropped), for the component that was asked;
  // anything else is refused, so a page can't put words in the record.
  const answered = result as Result<T>;
  if (!shape || !answered.success) return answered;
  const parsed = z.object(shape).safeParse(answered.data);
  if (!parsed.success || (parsed.data as { componentId?: unknown }).componentId !== cmd.componentId) {
    return fail(UI_ERROR.INVALID_PATCH, "The page's answer didn't match what this operation returns; nothing is known to have changed. Check with ui_get_state.");
  }
  return { success: true, data: parsed.data as T };
}

const newCmdId = () => `cmd_${crypto.randomUUID()}`;

export const uiListOperation = () => defineOperation({
  name: "ui_list",
  title: "List UI Components",
  description:
    "The UI components on the user's screen (tables, the tab bar) with state, stateSchema and actions. " +
    "Use ui_* when the user should see the result; business operations when only you need the data.",
  permission: "read",
  roles: [...roles()],
  alwaysOn: true,
  runsInPage: true,
  // Served over MCP by relaying to the user's tab and waiting for it (up to 8 s).
  credits: { weight: 2 },
  tags: ["ui"],
  inputSchema: {
    kind: z.enum(UI_KINDS).optional().describe("Only this kind"),
    tabId: tabIdField(),
  },
  outputSchema: {
    tabId: z.string().describe("The browser tab these components live in"),
    activeTab: z.string().nullable().describe("The app tab (page) the user is on"),
    openTabs: z.number().int().describe("How many of the user's browser tabs are open"),
    components: z.array(UiComponentContractSchema),
  },
  async handler({ kind, tabId }, ctx) {
    const r = port();
    if (isFailure(r)) return r;
    const page = await r.pickPage(ctx.userId, tabId);
    if (!page) return noPage();
    const openTabs = (await r.livePages(ctx.userId)).length;
    return ok({
      tabId: page.tabId,
      activeTab: page.activeTab,
      openTabs,
      components: page.components.filter((c) => (!kind || c.kind === kind) && !blocked(c, ctx)),
    });
  },
});

export const uiGetStateOperation = () => defineOperation({
  name: "ui_get_state",
  title: "Get UI Component State",
  description: "One component's current state and row counts.",
  permission: "read",
  roles: [...roles()],
  alwaysOn: true,
  runsInPage: true,
  // Served over MCP by relaying to the user's tab and waiting for it (up to 8 s).
  credits: { weight: 2 },
  tags: ["ui"],
  inputSchema: {
    componentId: ComponentId().describe("From ui_list, e.g. tasks.table"),
    tabId: tabIdField(),
  },
  outputSchema: {
    componentId: z.string(),
    kind: z.enum(UI_KINDS),
    state: z.record(z.string(), z.unknown()),
    version: z.number().int().describe("Pass as expectedVersion to ui_set_state to avoid overwriting a change the user just made"),
    view: UiViewSchema.optional(),
  },
  async handler({ componentId, tabId }, ctx) {
    const r = port();
    if (isFailure(r)) return r;
    const page = await r.pickPage(ctx.userId, tabId);
    if (!page) return noPage();
    const c = page.components.find((x) => x.id === componentId);
    if (!c) {
      const ids = page.components.map((x) => x.id).join(", ") || "none";
      return fail(UI_ERROR.NOT_FOUND, `No mounted component '${componentId}'. Mounted: ${ids}. It may be on another tab: switch tabs via app.nav first.`);
    }
    if (blocked(c, ctx)) return outOfScope(c.id);
    return ok({ componentId: c.id, kind: c.kind, state: c.state, version: c.version, ...(c.view && { view: c.view }) });
  },
});

export const uiSetStateOperation = () => defineOperation({
  name: "ui_set_state",
  title: "Set UI Component State",
  description:
    "Change what a component shows (filters, sort, active tab) as the user would. " +
    "patch merges: objects merge, arrays replace, null clears. View only; no confirmation needed.",
  permission: "write",
  roles: [...roles()],
  alwaysOn: true,
  runsInPage: true,
  // Served over MCP by relaying to the user's tab and waiting for it (up to 8 s).
  credits: { weight: 3 },
  parallelSafe: false,
  tags: ["ui"],
  inputSchema: {
    componentId: ComponentId().describe("From ui_list, e.g. tasks.table or app.nav"),
    patch: z.record(z.string(), z.unknown()).describe('e.g. { "filters": { "status": "open" } }'),
    expectedVersion: z.number().int().min(0).optional().describe("Fail with UI_STALE_STATE if it changed since this version"),
    tabId: tabIdField(),
  },
  outputSchema: UiSetStateResultSchema,
  async handler({ componentId, patch, expectedVersion, tabId }, ctx) {
    return relay<UiSetStateResult>(ctx.userId, tabId, {
      cmdId: newCmdId(), type: "set_state", componentId, patch,
      ...(expectedVersion !== undefined && { expectedVersion }),
    }, ctx, UiSetStateResultSchema);
  },
});

export const uiActionOperation = () => defineOperation({
  name: "ui_action",
  title: "Run UI Component Action",
  description: "Run a component's action from ui_list, e.g. reset or refresh. View only.",
  permission: "write",
  roles: [...roles()],
  alwaysOn: true,
  runsInPage: true,
  // Served over MCP by relaying to the user's tab and waiting for it (up to 8 s).
  credits: { weight: 3 },
  parallelSafe: false,
  tags: ["ui"],
  inputSchema: {
    componentId: ComponentId().describe("From ui_list"),
    action: z.string().min(1).max(64).describe("An action name from ui_list"),
    args: z.record(z.string(), z.unknown()).optional().describe("Its arguments, if any"),
    tabId: tabIdField(),
  },
  outputSchema: UiActionResultSchema,
  async handler({ componentId, action, args, tabId }, ctx) {
    return relay<UiActionResult>(ctx.userId, tabId, {
      cmdId: newCmdId(), type: "action", componentId, action, ...(args && { args }),
    }, ctx, UiActionResultSchema);
  },
});

export const uiOperations = () => [uiListOperation(), uiGetStateOperation(), uiSetStateOperation(), uiActionOperation()];
