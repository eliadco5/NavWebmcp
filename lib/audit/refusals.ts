// Refusals that happen before execute() (NavWebMcp 3.13.1, security P10).
// Server-only. Each goes through the bounded writer (./bounded.ts), keyed by
// something the caller can't vary freely: the principal for a known caller,
// the address for an anonymous one.
import type { Actor, Channel } from "@navwebmcp/server";
import { auditAuth, auditOperation } from "./index";
import { auditBounded } from "./bounded";
import type { TokenRejection } from "@/lib/auth-tokens";

const anonymous: Actor = { type: "human", userId: "anonymous", role: "customer", assurance: "asserted" };

interface Seen { ip?: string; userAgent?: string }

/** A caller refused at the door for credits or a freeze (before execute()). */
export function auditDoorRefusal(o: { principalKey: string; actor: Actor; channel: Channel; operation?: string; errorCode?: string } & Seen): Promise<void> {
  return auditBounded(`door:${o.principalKey}`, "credits.refused", () => auditOperation({
    operation: (o.operation ?? "(door)").slice(0, 64),
    input: {},
    success: false,
    errorCode: o.errorCode ?? "INSUFFICIENT_CREDITS",
    output: { refusedAt: "door" },
    actor: o.actor,
    meta: { requestId: globalThis.crypto.randomUUID(), callId: globalThis.crypto.randomUUID(), channel: o.channel, ...(o.ip && { ip: o.ip }), ...(o.userAgent && { userAgent: o.userAgent.slice(0, 300) }) },
  }));
}

/** A bearer token refused at /api/mcp or /api/service/* (never its value). */
export function auditTokenRejection(o: { surface: "mcp" | "service"; rejection: TokenRejection | { kind: "agent" | "service"; reason: "revoked"; clientId?: string; userId?: string; serviceId?: string } } & Seen): Promise<void> {
  const r = o.rejection;
  const known = r.clientId || r.serviceId;
  const actor: Actor = r.serviceId
    ? { type: "agent", userId: `service:${r.serviceId}`, role: "admin", assurance: "asserted", service: { id: r.serviceId } } as Actor
    : r.clientId
    ? { type: "agent", userId: r.userId ?? "unknown", role: "customer", assurance: "asserted", agent: { clientId: r.clientId } }
    : anonymous;
  // Scan 2026-12-27 (S4, A2): a service's source says so, so its summary is marked.
  const source = r.serviceId ? `service:${r.serviceId}` : known ? `token:${r.clientId}` : `token-anon:${o.ip ?? "?"}`;
  return auditBounded(source, "auth.token_rejected", () => auditAuth({
    action: "auth.token_rejected",
    outcome: "denied",
    errorCode: r.reason === "revoked" ? "TOKEN_REVOKED" : r.reason === "expired" ? "TOKEN_EXPIRED" : "INVALID_TOKEN",
    actor,
    channel: o.surface === "service" ? "service" : "mcp",
    ...(o.ip && { ip: o.ip }),
    ...(o.userAgent && { userAgent: o.userAgent }),
    ...(r.serviceId ? { target: { type: "service", id: r.serviceId } } : r.clientId ? { target: { type: "agentClient", id: r.clientId } } : {}),
    detail: { surface: o.surface, kind: r.kind, reason: r.reason },
  }));
}

/** A refusal at the OAuth token or revocation endpoint (no secret, code or token). */
export function auditOAuthRefusal(o: { endpoint: "token" | "revoke"; error: string; clientId?: string; grantType?: string; service?: string } & Seen): Promise<void> {
  const clientId = o.clientId?.slice(0, 100);
  return auditBounded(`oauth:${o.ip ?? "?"}`, "auth.oauth_refused", () => auditAuth({
    action: o.endpoint === "token" ? "auth.oauth_token_refused" : "auth.oauth_revoke_refused",
    outcome: "denied",
    errorCode: o.error.slice(0, 64),
    actor: anonymous,
    channel: o.service ? "service" : "mcp",
    ...(o.ip && { ip: o.ip }),
    ...(o.userAgent && { userAgent: o.userAgent }),
    ...(o.service ? { target: { type: "service", id: o.service } } : clientId ? { target: { type: "oauthClient", id: clientId } } : {}),
    detail: { ...(clientId && { clientId }), ...(o.grantType && { grantType: o.grantType.slice(0, 80) }) },
  }));
}

/** A failed sign-in (local, OIDC, SAML): bounded per address, whatever the username. */
export function auditSignInFailure(o: { errorCode: string; detail?: Record<string, unknown> } & Seen): Promise<void> {
  return auditBounded(`signin:${o.ip ?? "?"}`, "auth.login", () => auditAuth({
    action: "auth.login", outcome: "denied", errorCode: o.errorCode, actor: anonymous,
    ...(o.ip && { ip: o.ip }), ...(o.userAgent && { userAgent: o.userAgent }),
    ...(o.detail && { detail: o.detail }),
  }));
}

/** A signed-in person refused by a route's own access check. */
export function auditRouteRefusal(o: { action: string; actor: Actor; errorCode: string; target?: { type: string; id: string }; category?: "auth" | "admin" } & Seen): Promise<void> {
  const write = () => auditAuth({
    action: o.action, outcome: "denied", errorCode: o.errorCode, actor: o.actor,
    ...(o.ip && { ip: o.ip }), ...(o.userAgent && { userAgent: o.userAgent }), ...(o.target && { target: o.target }),
  });
  return auditBounded(`route:${o.actor.sessionId ?? o.actor.userId}:${o.action}`, o.action, write);
}
