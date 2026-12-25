// MCP Events on the MCP surface: events/list and events/poll (2.9.0), webhook
// delivery's events/subscribe and events/unsubscribe (3.4.0), and push delivery's
// events/stream (3.5.0), as custom request handlers on the SDK server, with the
// extension advertised in server/discover.
//
// EVENTS_WEBHOOK_CONTROL=experimental registers mcp-handler's experimental
// webhook control methods instead of ours (lib/events/webhooks/experimental.ts),
// on the same store, endpoint check and delivery worker.
import { ProtocolError, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { credits as creditsPort } from "@navwebmcp/server";
import { bytesOf } from "@/lib/credits/policy";
import { requestMeta, type CallMeta } from "@navwebmcp/server";
import { auditOperation } from "@/lib/audit";
import { auditBounded } from "@/lib/audit/bounded";
import type { Actor } from "@navwebmcp/server";
import { EVENTS_ERRORS, EVENTS_EXTENSION_ID, EventsError, listEventTypes, pollEvents, type Viewer } from "@/lib/events/poll";
import { getSubscription, subscribe, unsubscribe } from "@/lib/events/webhooks/handlers";
import { acquireStreamSlot, onCancel, prepareStream, runStream, SUBSCRIPTION_ID_KEY } from "@/lib/events/stream";
import { registerExperimentalWebhooks, experimentalWebhookControl } from "@/lib/events/webhooks/experimental";
import { viewerFromAuth } from "@/lib/events/viewer";
// Installs the server event log (Redis when configured) and the write hooks.
import "@/lib/events";
// ...and the admin view of webhook subscriptions (listWebhookSubscriptions).
import "@/lib/events/webhooks/install";
import { CREDITS_META_KEY } from "./mcp";

/** What the SDK hands a custom request handler, as far as this reads it. */
interface HandlerContext {
  http?: { authInfo?: { token?: string; clientId?: string; extra?: Record<string, unknown> }; req?: Request };
  mcpReq?: { id?: string | number; signal?: AbortSignal; notify?: (n: { method: string; params?: Record<string, unknown> }) => Promise<void> };
}

/** Params pass through untouched: pollEvents validates them, with field details. */
const AnyParams = z.object({}).passthrough();

/** 3.12.3 (security P8): the one shared mapping (lib/events/viewer.ts). */
function viewerOf(ctx: HandlerContext): { viewer: Viewer; actor: Actor } {
  try {
    const { viewer, actor } = viewerFromAuth(ctx?.http?.authInfo);
    return { viewer, actor };
  } catch (err) {
    return asProtocolError(err);
  }
}

function checkMcpName(c: HandlerContext, params: unknown): void {
  // Streamable HTTP: Mcp-Name mirrors params.name. Checked when sent; the
  // SDK's own client doesn't send it for extension methods yet.
  const header = c.http?.req?.headers.get("mcp-name");
  if (header && header !== (params as { name?: unknown }).name) {
    throw new ProtocolError(EVENTS_ERRORS.HeaderMismatch, "The Mcp-Name header must equal params.name.", { header: "Mcp-Name" });
  }
}

/** 3.11.3: a read of an MCP Apps view, charged to the caller's credits like a
 *  read call, so repeated reads stop once its budget is spent. Services aren't
 *  metered (3.9.0). */
export async function meterResourceRead(read: { uri: string; bytes: number }, extra: unknown): Promise<void> {
  const c = extra as HandlerContext;
  if (c?.http?.authInfo?.extra?.service) return;
  const { actor } = viewerOf(c);
  const started = performance.now();
  const meta = { ...requestMeta("mcp", c?.http?.req?.headers), callId: globalThis.crypto.randomUUID() };
  const admission = await creditsPort()?.admit({ operation: "resources/read", args: { uri: read.uri }, actor, meta });
  if (admission && !admission.admitted) {
    throw new ProtocolError(-32000, admission.credits.hint ?? "Out of credits; retry later.", { limit: "credits", ...(admission.credits.retryAfterMs !== undefined && { retryAfterMs: admission.credits.retryAfterMs }) });
  }
  // Charged like a read, not by the view's size: a view is a few hundred kB of
  // the server's own code, and an Apps host reads several on connect.
  if (admission?.admitted) await admission.finish({ durationMs: performance.now() - started, responseBytes: 0, nestedOps: 0 });
}

/** Run one events/* request under the credits port: admitted first, settled whatever happens. */
async function metered<T extends object>(operation: string, params: unknown, c: HandlerContext, actor: Actor, run: () => Promise<T>): Promise<Record<string, unknown>> {
  const { result, credits } = await settled(operation, params, c, actor, run);
  return { ...(result as Record<string, unknown>), ...(credits && { _meta: { [CREDITS_META_KEY]: credits } }) };
}

/** The same, returning the result and the credits info apart. */
async function settled<T extends object>(operation: string, params: unknown, c: HandlerContext, actor: Actor, run: () => Promise<T>): Promise<{ result: T; credits?: Record<string, unknown> }> {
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
  // 3.13.1 (security P10): every events request is on the record like an
  // operation call (empty polls bounded per client; data and refusals always).
  await auditEventsCall(operation, params, actor, meta, result, failure, performance.now() - started);
  if (!result) return asProtocolError(failure);
  if (!info) return { result };
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { hinted: _h, ...rest } = info;
  return { result, credits: rest as Record<string, unknown> };
}

/** What an events request records: the type, its arguments, and for a webhook
 *  the destination's host (never its secret). */
function eventsInput(params: unknown): Record<string, unknown> {
  const p = (params ?? {}) as { name?: unknown; arguments?: unknown; delivery?: { mode?: unknown; url?: unknown } };
  let host: string | undefined;
  try { host = typeof p.delivery?.url === "string" ? new URL(p.delivery.url).host : undefined; } catch { host = undefined; }
  return {
    ...(typeof p.name === "string" && { name: p.name.slice(0, 128) }),
    ...(p.arguments !== undefined && { arguments: p.arguments }),
    ...(p.delivery && { delivery: { ...(typeof p.delivery.mode === "string" && { mode: p.delivery.mode.slice(0, 20) }), ...(host && { host }) } }),
  };
}

async function auditEventsCall(operation: string, params: unknown, actor: Actor, meta: CallMeta, result: unknown, failure: unknown, ms: number): Promise<void> {
  const err = failure instanceof EventsError ? failure : undefined;
  const ok = result !== undefined && failure === undefined;
  const code = err ? (err.code === EVENTS_ERRORS.Forbidden ? "FORBIDDEN" : err.code === EVENTS_ERRORS.NotFound ? "NOT_FOUND" : err.code === EVENTS_ERRORS.ResourceExhausted ? "RATE_LIMITED" : `EVENTS_${Math.abs(err.code)}`) : failure ? "HANDLER_ERROR" : undefined;
  const events = (result as { events?: unknown[] } | undefined)?.events;
  const record = () => auditOperation({
    operation, input: eventsInput(params), success: ok, ...(code && { errorCode: code }),
    output: ok ? { ...(Array.isArray(events) && { events: events.length }) } : { code: err?.code, message: err?.message },
    actor, meta, durationMs: Math.round(ms),
  });
  if (ok && operation === "events/poll" && Array.isArray(events) && events.length === 0) {
    await auditBounded(`poll-empty:${actor.agent?.clientId ?? actor.userId}`, operation, record);
    return;
  }
  await record();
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

  // 3.5.0: push delivery. The stream is charged once, like a poll, when it opens
  // (lib/events/stream.ts); resuming is another open.
  s.setRequestHandler("events/stream", { params: AnyParams }, async (params, ctx) => {
    const c = ctx as HandlerContext;
    const { viewer, actor } = viewerOf(c);
    checkMcpName(c, params);
    const id = c.mcpReq?.id ?? 0;
    const notify = c.mcpReq?.notify;
    // Stopped by the client aborting the request, or by its notifications/cancelled (lib/events/stream.ts).
    const stop = new AbortController();
    const signal = stop.signal;
    const requestSignal = c.mcpReq?.signal;
    if (requestSignal?.aborted) stop.abort();
    else requestSignal?.addEventListener("abort", () => stop.abort(), { once: true });
    if (!notify) throw new ProtocolError(EVENTS_ERRORS.Unsupported, "This transport can't stream.", { feature: "deliveryMode", value: "push" });
    let release: () => void;
    try {
      release = acquireStreamSlot(viewer.clientId, viewer.userId);
    } catch (err) {
      return asProtocolError(err);
    }
    const unregister = onCancel(viewer.clientId, id, () => stop.abort());
    try {
      const { result: prepared, credits } = await settled("events/stream", params, c, actor, () => prepareStream(params, viewer));
      const sid = c.http?.authInfo?.extra?.sid as string | undefined;
      const ended = await runStream(prepared, viewer, { notify: (method, p) => notify({ method, params: p }), signal }, { subscriptionId: id, ...(sid && { sid }) });
      // 3.13.1 (security P10): the close is on the record too, with how many events went out.
      await auditOperation({
        operation: "events/stream.closed", input: eventsInput(params), success: true, output: { ...ended },
        actor, meta: { ...requestMeta("mcp", c.http?.req?.headers), callId: globalThis.crypto.randomUUID() },
      });
      return { resultType: "complete", _meta: { [SUBSCRIPTION_ID_KEY]: id, ...(credits && { [CREDITS_META_KEY]: credits }) } };
    } finally {
      unregister();
      release();
    }
  });

  // 3.4.0: webhook delivery. Ours unless EVENTS_WEBHOOK_CONTROL=experimental.
  if (experimentalWebhookControl()) {
    registerExperimentalWebhooks(server);
    // 3.12.3 (security P8): the helper's subscribe and unsubscribe run behind
    // the same door as ours: the shared caller mapping (a service is refused),
    // then credits and the freeze, before any slot, verification or record.
    for (const method of ["events/subscribe", "events/unsubscribe"] as const) {
      const inner = (s as unknown as { _getRequestHandler(m: string): ((req: unknown, ctx: unknown) => Promise<object>) | undefined })._getRequestHandler(method);
      if (!inner) throw new Error(`The experimental webhook control didn't register ${method}.`);
      s.setRequestHandler(method, { params: AnyParams }, async (params, ctx) => {
        const c = ctx as HandlerContext;
        const { actor } = viewerOf(c);
        return metered(method, params, c, actor, async () => {
          const out = (await inner({ method, params }, ctx)) as { id?: unknown; refreshBefore?: unknown };
          // The grant's real end (capped at the token's expiry), not the helper's own reckoning.
          if (method === "events/subscribe" && typeof out.id === "string") {
            const rec = await getSubscription(out.id);
            if (rec) out.refreshBefore = new Date(rec.refreshBefore).toISOString();
          }
          return out;
        });
      });
    }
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
