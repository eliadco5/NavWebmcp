import { auditDoorRefusal } from "@/lib/audit/refusals";
import { NextRequest } from "next/server";
import { cookies } from "next/headers";
import "@/lib/operations/server"; // populates the registry
import { executeDetailed, requestMeta } from "@navwebmcp/server";
import type { ExecuteStage } from "@navwebmcp/server";
import { authenticateSession, requestInfo } from "@/lib/management/auth";
import { idpOf } from "@/lib/audit";
import { withSharedState } from "@/lib/shared-state";
// Installs the UI relay for ui_* ops reached through invoke (lib/ui-relay/port.ts).
import "@/lib/ui-relay/store";
// Turns on the SOC2 audit trail for every call execute() runs (lib/audit/port.ts).
import "@/lib/audit";
// ...and usage metrics / OpenTelemetry export (lib/telemetry/port.ts).
import "@/lib/telemetry";
// ...and the management service behind the admin.* operations (lib/management/port.ts).
import "@/lib/management/service";
// ...and credit metering for every top-level call (lib/credits/port.ts).
import "@/lib/credits";
// ...and the shared idempotency store for keyed writes (lib/idempotency/port.ts).
import "@/lib/idempotency";
import "@/lib/confirmation";
// ...and the event log and the hooks that write to it (lib/events/port.ts).
import "@/lib/events";
// ...and the admin view of webhook subscriptions (3.4.0).
import "@/lib/events/webhooks/install";
import type { Actor } from "@navwebmcp/server";
import { fail, type CreditInfo } from "@navwebmcp/server";
import { AGENT_HEADER, CHANNEL_HEADER, CREDIT_HEADERS } from "@/lib/constants";
import { readJsonCapped } from "@/lib/http-limits";
import { cookieWriteRefusal } from "@/lib/http-origin";
import { gateHint, withResponseGate } from "@/lib/credits/gate";
import { personFrozen, quickRefusal } from "@/lib/credits";
import type { User } from "@/lib/auth";

export const dynamic = "force-dynamic";


const STATUS: Partial<Record<ExecuteStage, number>> = { lookup: 404, rbac: 403, scope: 403, rate: 429, credits: 429 };

/** NavWebMcp credits over HTTP (docs/credits.md): always as headers; in the
 *  body only when the Result carries a hint. */
function creditHeaders(c: CreditInfo | undefined): Record<string, string> {
  if (!c) return {};
  const h: Record<string, string> = {
    [CREDIT_HEADERS.balance]: String(c.balance),
    [CREDIT_HEADERS.window]: String(c.window),
    [CREDIT_HEADERS.charged]: String(c.charged),
    [CREDIT_HEADERS.granted]: String(c.granted),
  };
  if (c.retryAfterMs !== undefined) h["Retry-After"] = String(Math.max(1, Math.ceil(c.retryAfterMs / 1000)));
  return h;
}

// Everything that can take time on the caller's side — authenticating, reading
// the body (a slow client can trickle it in) — happens BEFORE the state lock,
// and so does the request gate: a caller can only hold a few places in this
// instance's queue (lib/credits/gate.ts). Only executing the call is locked.
export async function POST(req: NextRequest) {
  // 3.11.2: only this app's pages. A cross-origin page is refused, a JSON body
  // must say so, and the caller must name its channel: a custom header, which
  // no cross-origin page can send without a CORS preflight. A call that doesn't
  // say it is the site's own UI is never treated as a person's approval.
  const refused = cookieWriteRefusal(req);
  if (refused) return refused;
  const channel = req.headers.get(CHANNEL_HEADER);
  if (channel !== "ui" && channel !== "webmcp") {
    return Response.json(
      fail("INVALID_INPUT", `Send the ${CHANNEL_HEADER} header: "ui" for the site's own page, "webmcp" for an in-page agent.`),
      { status: 400 }
    );
  }
  const auth = await authenticateSession(await cookies(), requestInfo(req.headers));
  const { user, sid } = auth;
  if (!user) {
    // 2.11.0: an IdP user's permissions platform being down is worth a retry.
    if (auth.reason === "UNAVAILABLE") {
      return Response.json(fail("UNAUTHENTICATED", auth.message ?? "Permissions unavailable; retry.", { retryable: true }), { status: 503, headers: { "Retry-After": "5" } });
    }
    return Response.json(
      fail("UNAUTHENTICATED", auth.message ?? "Login required."),
      { status: 401 }
    );
  }

  const body = await readJsonCapped(req);
  if (body instanceof Response) return body;

  const isAgent = channel === "webmcp";
  const key = isAgent ? `a:webmcp-${sid}` : `h:${user.id}`;
  // 3.13.1 (security P10): a refusal at the door is on the record too (bounded per caller).
  const seen = requestInfo(req.headers);
  const opAsked = typeof (body as { name?: unknown } | undefined)?.name === "string" ? String((body as { name: string }).name) : undefined;
  const doorActor = isAgent
    ? { type: "agent" as const, userId: user.id, role: user.role, assurance: "asserted" as const, sessionId: sid, agent: { clientId: `webmcp-${sid}`, sessionId: sid } }
    : { type: "human" as const, userId: user.id, role: user.role, assurance: "verified" as const, sessionId: sid };
  const door = (errorCode = "INSUFFICIENT_CREDITS") => auditDoorRefusal({ principalKey: key, actor: doorActor, channel: isAgent ? "webmcp" : "ui", operation: opAsked, errorCode, ...seen });
  return withResponseGate(
    key,
    isAgent ? "agent" : "human",
    async () => {
      // A caller already out of credits is answered before it queues for the lock.
      // 3.11.4: an admin's freeze of the person stops their in-page agent too.
      if (isAgent && (await personFrozen(user.id))) {
        await door();
        return Response.json(fail("INSUFFICIENT_CREDITS", "An admin has paused this account's access; nothing was run."), { status: 429 });
      }
      const refused = await quickRefusal(key, isAgent ? "agent" : "human");
      if (refused) {
        await door();
        return Response.json(
          { ...fail("INSUFFICIENT_CREDITS", refused.hint ?? "Out of credits; retry later."), credits: refused },
          { status: 429, headers: creditHeaders(refused) }
        );
      }
      // 3.11.4: a ui_* call waits on a browser tab and touches no shared store,
      // so it runs outside the state lock (a wait under it stalls the instance).
      const opName = (body as { name?: unknown } | undefined)?.name;
      if (typeof opName === "string" && opName.startsWith("ui_")) return runCall(req, user, sid, isAgent, body);
      return runLocked(req, user, sid, isAgent, body);
    },
    async (limit) => {
      await door();
      return Response.json(
        fail("INSUFFICIENT_CREDITS", gateHint(limit)),
        { status: 429, headers: { "Retry-After": "1" } }
      );
    }
  );
}

async function runCall(
  req: NextRequest,
  user: User,
  sid: string,
  isAgent: boolean,
  body: unknown
) {
  const { name, params } = (body ?? {}) as { name?: unknown; params?: unknown };

  // Client-supplied: cap it so it can't bloat audit entries.
  const agentName = req.headers.get(AGENT_HEADER)?.slice(0, 100) || undefined;
  const actor: Actor = isAgent
    ? {
        type: "agent",
        userId: user.id,
        role: user.role,
        assurance: "asserted",
        sessionId: sid,
        // One in-page agent per browser session.
        agent: { clientId: `webmcp-${sid}`, name: agentName, sessionId: sid },
        ...idpOf(user.principal),
      }
    : { type: "human", userId: user.id, role: user.role, assurance: "asserted", sessionId: sid, ...idpOf(user.principal) };

  const requested = Number(req.headers.get(CREDIT_HEADERS.request));
  const meta = {
    ...requestMeta(isAgent ? "webmcp" : "ui", req.headers),
    ...(req.headers.has(CREDIT_HEADERS.request) && Number.isFinite(requested) && requested >= 0 && { creditRequest: Math.min(requested, 1024) }),
  };

  const { result, stage, credits } = await executeDetailed(
    typeof name === "string" ? name : "",
    params && typeof params === "object" ? (params as Record<string, unknown>) : {},
    { userId: user.id, role: user.role, token: "", ...(user.principal && { principal: user.principal }), actor, meta }
  );

  // Only gate failures change the HTTP status, as before; a handler's own
  // NOT_FOUND (e.g. unknown reservation id) is a normal 200 Result.
  // A key already used with other arguments, or still running, is 409 (as for
  // Idempotency-Key in HTTP APIs); a replay is a normal 200 and says so.
  // 3.12.1 (security P6): an in-page agent gets a usable confirmation token only
  // where the page's bridge asks the person first: a direct call of the write.
  // In an invoke result (single or batch) or a dry run, the token is withheld,
  // so the agent can't approve on the person's behalf by re-sending it.
  if (isAgent) withholdTokens(result, typeof name === "string" ? name : "");
  const status = stage === "idempotency" && !result.success ? 409 : STATUS[stage] ?? 200;
  const headers = { ...creditHeaders(credits), ...(result.success && result.idempotency && { "Idempotent-Replayed": "true" }) };
  return Response.json(result, { status, headers });
}
const runLocked = withSharedState(runCall);

/** Remove `confirmation.token` from what an in-page agent couldn't get a dialog
 *  for: everything under invoke, and a dry run's confirmation (3.12.1).
 *  3.13.2 (scan 2026-12-25): at any depth. execute() mints none there for the
 *  page agent already; this is the second guard. Only a direct call's own
 *  CONFIRMATION_REQUIRED keeps its token, for the page's dialog. */
function withholdTokens(result: unknown, name: string): void {
  const keep = name !== "invoke" ? (result as { error?: { confirmation?: unknown } } | null)?.error?.confirmation : undefined;
  const stack: unknown[] = [result];
  const seen = new Set<object>();
  while (stack.length) {
    const x = stack.pop();
    if (!x || typeof x !== "object" || seen.has(x)) continue;
    seen.add(x);
    const c = (x as { confirmation?: { token?: unknown } }).confirmation;
    if (c && typeof c === "object" && c !== keep && "token" in c) delete c.token;
    for (const v of Object.values(x)) stack.push(v);
  }
}
