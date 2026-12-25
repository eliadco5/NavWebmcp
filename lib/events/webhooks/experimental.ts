// mcp-handler's experimental Events webhook control methods, on our store,
// endpoint check and delivery worker (NavWebMcp 3.4.0). Off by default; on with
// EVENTS_WEBHOOK_CONTROL=experimental. It exists so the helper can be tried and
// compared with our own handlers (lib/events/webhooks/handlers.ts) on the same
// contract tests, and adopted once it is stable.
import type { McpServer } from "@modelcontextprotocol/server";
import { experimental_registerMcpEvents, type ExperimentalMcpEventDefinition, type ExperimentalMcpEventsOptions } from "mcp-handler";
import { z } from "zod";
import { inputObject } from "@navwebmcp/server";
import { roleSatisfies } from "@/lib/auth";
import { viewerFromAuth, type AuthInfoLike } from "../viewer";
import { EVENT_TYPES } from "../types";
import { checkSubscription, EventsError, type Viewer } from "../poll";
import { prepare, remove, upsert, type SubscriberInfo } from "./store";
import { verifyEndpoint } from "./verify";
import { drainSubscription, watermarkCursor } from "./deliver";
import { principalOf, startOf, TTL } from "./handlers";
import { inBackground } from "./background";

export const experimentalWebhookControl = (): boolean => process.env.EVENTS_WEBHOOK_CONTROL === "experimental";

/** 3.12.3 (security P8): the same caller mapping as our own handlers
 *  (lib/events/viewer.ts): a service or an anonymous caller is refused. */
function viewerFrom(authInfo: AuthInfoLike): Viewer & { sid?: string } {
  const { viewer, sid } = viewerFromAuth(authInfo);
  return { ...viewer, ...(sid && { sid }) };
}

function definitions(viewer: Viewer): ExperimentalMcpEventDefinition[] {
  return EVENT_TYPES.filter((t) => roleSatisfies(viewer.role, t.roles)).map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: inputObject(t.args) as never,
    payloadSchema: z.object(t.payload) as never,
    // Called at subscribe time and by delivery validation, with the principal only.
    authorize: (args: Record<string, unknown>, ctx: { principal: string }) => {
      // The caller's own viewer (role, scope, grants and denies as resolved for this request).
      if (ctx.principal !== principalOf(viewer)) return false;
      try {
        checkSubscription(t.name, args, viewer);
        return true;
      } catch (err) {
        if (err instanceof EventsError) return false;
        throw err;
      }
    },
  }));
}

export function experimentalOptions(): ExperimentalMcpEventsOptions {
  return {
    getPrincipal: (authInfo) => principalOf(viewerFrom(authInfo as AuthInfoLike)),
    events: (ctx) => definitions(viewerFrom(ctx.authInfo as AuthInfoLike)),
    subscriptions: {
      prepare: (key) => prepare(key),
      async upsert(sub, ctx, operationId) {
        const viewer = viewerFrom(ctx.authInfo as AuthInfoLike);
        const now = Date.now();
        const start = await startOf(sub.name, sub.arguments, viewer, sub.cursor, sub.maxAgeMs, now);
        const subscriber: SubscriberInfo = {
          userId: viewer.userId, role: viewer.role, clientId: viewer.clientId,
          ...(viewer.scope && { scope: viewer.scope }), ...(viewer.sid && { sid: viewer.sid }),
          ...(viewer.tokenExp !== undefined && { tokenExp: viewer.tokenExp }),
        };
        // 3.12.3 (security P8): never past the token that asked for it.
        const asked = sub.refreshBefore ? Date.parse(sub.refreshBefore) : now + TTL.maxMs;
        const refreshBefore = Math.min(asked, viewer.tokenExp ?? Infinity);
        const { record, created } = await upsert({ ...sub, subscriber, refreshBefore, start }, operationId);
        inBackground(() => drainSubscription(record.id));
        return {
          cursor: await watermarkCursor(record),
          truncated: created ? start.truncated : false,
          ...(created ? {} : { deliveryStatus: { ...record.status } }),
        };
      },
      remove: (key) => remove(key.id),
    },
    delivery: { verifyEndpoint: (target) => verifyEndpoint(target) },
    ttl: { minMs: TTL.minMs, defaultMs: TTL.defaultMs, maxMs: TTL.maxMs, allowNoExpiry: false },
  };
}

export function registerExperimentalWebhooks(server: McpServer): void {
  experimental_registerMcpEvents(server, experimentalOptions());
}
