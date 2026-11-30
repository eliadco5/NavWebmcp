// MCP Events on the MCP surface (NavWebMcp 2.9.0): events/list and events/poll
// as custom request handlers on the SDK server, and the extension advertised in
// server/discover. Poll is the only delivery mode: it keeps no state per client,
// which fits a stateless, serverless MCP endpoint. A client asking for
// events/stream or events/subscribe gets -32601 (Method not found), as the spec
// says for an unoffered method.
import { ProtocolError, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Role } from "@/lib/auth";
import type { TokenScope } from "@/lib/scope";
import type { Principal } from "@/lib/access/types";
import { idpOf } from "@/lib/audit";
import { credits as creditsPort } from "@/lib/credits/port";
import { bytesOf } from "@/lib/credits/policy";
import { requestMeta } from "@/lib/operations/execute";
import type { Actor } from "@/lib/operations/types";
import { EVENTS_ERRORS, EVENTS_EXTENSION_ID, EventsError, listEventTypes, pollEvents, type Viewer } from "@/lib/events/poll";
// Installs the server event log (Redis when configured) and the write hooks.
import "@/lib/events";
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

function asProtocolError(err: unknown): never {
  if (err instanceof EventsError) throw new ProtocolError(err.code, err.message, err.data);
  throw err;
}

export function registerEvents(server: McpServer): void {
  const s = server.server;

  s.setRequestHandler("events/list", { params: AnyParams }, async (_params, ctx) => {
    const { viewer } = viewerOf(ctx as HandlerContext);
    return { resultType: "complete", events: listEventTypes(viewer) };
  });

  s.setRequestHandler("events/poll", { params: AnyParams }, async (params, ctx) => {
    const c = ctx as HandlerContext;
    const { viewer, actor } = viewerOf(c);
    // Streamable HTTP: Mcp-Name mirrors params.name. Checked when sent; the
    // SDK's own client doesn't send it for extension methods yet.
    const header = c.http?.req?.headers.get("mcp-name");
    if (header && header !== (params as { name?: unknown }).name) {
      throw new ProtocolError(EVENTS_ERRORS.HeaderMismatch, "The Mcp-Name header must equal params.name.", { header: "Mcp-Name" });
    }

    // A poll is charged like a read (docs/credits.md).
    const started = performance.now();
    const meta = { ...requestMeta("mcp", c.http?.req?.headers), callId: globalThis.crypto.randomUUID() };
    const admission = await creditsPort()?.admit({ operation: "events/poll", args: params as Record<string, unknown>, actor, meta });
    if (admission && !admission.admitted) {
      const cr = admission.credits;
      throw new ProtocolError(EVENTS_ERRORS.ResourceExhausted, cr.hint ?? "Out of credits; retry later.", {
        limit: "credits", ...(cr.retryAfterMs !== undefined && { retryAfterMs: cr.retryAfterMs }),
      });
    }
    let result: Awaited<ReturnType<typeof pollEvents>> | undefined;
    let failure: unknown;
    try {
      result = await pollEvents(params, viewer);
    } catch (err) {
      failure = err;
    }
    // Settled whatever happened, so the credits reserved above are never left held.
    const info = admission?.admitted
      ? await admission.finish({ durationMs: performance.now() - started, responseBytes: bytesOf(result ?? null), nestedOps: 0 })
      : null;
    if (!result) return asProtocolError(failure);
    if (!info) return { ...result };
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { hinted: _h, ...rest } = info;
    return { ...result, _meta: { [CREDITS_META_KEY]: rest } };
  });

  s.registerCapabilities({ extensions: { [EVENTS_EXTENSION_ID]: {} } });
}
