// MCP Events on the MCP surface: events/list and events/poll (2.9.0), and
// webhook delivery's events/subscribe and events/unsubscribe (3.4.0), as custom
// request handlers on the SDK server, with the extension advertised in
// server/discover. events/stream (push) is not offered yet: -32601 (Method not
// found), as the spec says for an unoffered method.
//
// EVENTS_WEBHOOK_CONTROL=experimental registers mcp-handler's experimental
// webhook control methods instead of ours (lib/events/webhooks/experimental.ts),
// on the same store, endpoint check and delivery worker.
import { ProtocolError, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Role } from "@/lib/auth";
import type { TokenScope } from "@navwebmcp/server";
import type { Principal } from "@navwebmcp/server";
import { idpOf } from "@/lib/audit";
import { credits as creditsPort } from "@navwebmcp/server";
import { bytesOf } from "@/lib/credits/policy";
import { requestMeta } from "@navwebmcp/server";
import type { Actor } from "@navwebmcp/server";
import { EVENTS_ERRORS, EVENTS_EXTENSION_ID, EventsError, listEventTypes, pollEvents, type Viewer } from "@/lib/events/poll";
import { subscribe, unsubscribe } from "@/lib/events/webhooks/handlers";
import { registerExperimentalWebhooks, experimentalWebhookControl } from "@/lib/events/webhooks/experimental";
// Installs the server event log (Redis when configured) and the write hooks.
import "@/lib/events";
// ...and the admin view of webhook subscriptions (listWebhookSubscriptions).
import "@/lib/events/webhooks/install";
import { CREDITS_META_KEY } from "./mcp";

/** What the SDK hands a custom request handler, as far as this reads it. */
interface HandlerContext {
  http?: { authInfo?: { token?: string; clientId?: string; extra?: Record<string, unknown> }; req?: Request };
}

/** Params pass through untouched: pollEvents validates them, with field details. */
const AnyParams = z.object({}).passthrough();

function viewerOf(ctx: HandlerContext): { viewer: Viewer; actor: Actor } {
  const auth = ctx?.http?.authInfo;
  const userId = auth?.extra?.userId as string | undefined;
  const role = auth?.extra?.role as Role | undefined;
  if (!userId || !role) throw new ProtocolError(EVENTS_ERRORS.Forbidden, "A valid user token is required.", { reason: "unauthenticated" });
  const clientId = auth?.clientId ?? userId;
  const scope = auth?.extra?.scope as TokenScope | undefined;
  const principal = auth?.extra?.principal as Principal | undefined;
  return {
    viewer: { userId, role, clientId, ...(scope && { scope }) },
    actor: {
      type: "agent", userId, role, assurance: "verified",
      sessionId: auth?.extra?.sid as string | undefined,
      agent: { clientId },
      ...idpOf(principal),
    },
  };
}

function checkMcpName(c: HandlerContext, params: unknown): void {
  // Streamable HTTP: Mcp-Name mirrors params.name. Checked when sent; the
  // SDK's own client doesn't send it for extension methods yet.
  const header = c.http?.req?.headers.get("mcp-name");
  if (header && header !== (params as { name?: unknown }).name) {
    throw new ProtocolError(EVENTS_ERRORS.HeaderMismatch, "The Mcp-Name header must equal params.name.", { header: "Mcp-Name" });
  }
}

/** Run one events/* request under the credits port: admitted first, settled whatever happens. */
async function metered<T extends object>(operation: string, params: unknown, c: HandlerContext, actor: Actor, run: () => Promise<T>): Promise<Record<string, unknown>> {
  const started = performance.now();
  const meta = { ...requestMeta("mcp", c.http?.req?.headers), callId: globalThis.crypto.randomUUID() };
  const admission = await creditsPort()?.admit({ operation, args: params as Record<string, unknown>, actor, meta });
  if (admission && !admission.admitted) {
    const cr = admission.credits;
    throw new ProtocolError(EVENTS_ERRORS.ResourceExhausted, cr.hint ?? "Out of credits; retry later.", {
      limit: "credits", ...(cr.retryAfterMs !== undefined && { retryAfterMs: cr.retryAfterMs }),
    });
  }
  let result: T | undefined;
  let failure: unknown;
  try {
    result = await run();
  } catch (err) {
    failure = err;
  }
  const info = admission?.admitted
    ? await admission.finish({ durationMs: performance.now() - started, responseBytes: bytesOf(result ?? null), nestedOps: 0 })
    : null;
  if (!result) return asProtocolError(failure);
  if (!info) return { ...(result as Record<string, unknown>) };
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { hinted: _h, ...rest } = info;
  return { ...(result as Record<string, unknown>), _meta: { [CREDITS_META_KEY]: rest } };
}

function asProtocolError(err: unknown): never {
  if (err instanceof EventsError) throw new ProtocolError(err.code, err.message, err.data);
  throw err;
}

export function registerEvents(server: McpServer): void {
  const s = server.server;

  s.setRequestHandler("events/poll", { params: AnyParams }, async (params, ctx) => {
    const c = ctx as HandlerContext;
    const { viewer, actor } = viewerOf(c);
    checkMcpName(c, params);
    // A poll is charged like a read (docs/credits.md).
    return metered("events/poll", params, c, actor, () => pollEvents(params, viewer));
  });

  // 3.4.0: webhook delivery. Ours unless EVENTS_WEBHOOK_CONTROL=experimental.
  if (experimentalWebhookControl()) {
    registerExperimentalWebhooks(server);
  } else {
    s.setRequestHandler("events/subscribe", { params: AnyParams }, async (params, ctx) => {
      const c = ctx as HandlerContext;
      const { viewer, actor } = viewerOf(c);
      checkMcpName(c, params);
      const sid = c.http?.authInfo?.extra?.sid as string | undefined;
      return metered("events/subscribe", params, c, actor, () => subscribe(params, viewer, { ...(sid && { sid }) }));
    });
    s.setRequestHandler("events/unsubscribe", { params: AnyParams }, async (params, ctx) => {
      const c = ctx as HandlerContext;
      const { viewer, actor } = viewerOf(c);
      checkMcpName(c, params);
      return metered("events/unsubscribe", params, c, actor, () => unsubscribe(params, viewer));
    });
  }

  // Registered last: the experimental helper registers an events/list of its
  // own that lists webhook delivery only; ours lists every mode we offer.
  s.setRequestHandler("events/list", { params: AnyParams }, async (_params, ctx) => {
    const { viewer } = viewerOf(ctx as HandlerContext);
    return { resultType: "complete", events: listEventTypes(viewer) };
  });

  s.registerCapabilities({ extensions: { [EVENTS_EXTENSION_ID]: {} } });
}
