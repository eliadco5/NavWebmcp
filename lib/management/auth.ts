// Request authentication with revocation and activity tracking.
//
// lib/auth-tokens.ts verifies signatures and expiry, statelessly. This layer
// adds what a stateless check can't: has this session been ended (logout,
// admin revocation) or this agent client been revoked — and it records the
// heartbeat that drives "who's connected right now". Every API route and the
// MCP endpoint authenticate through here.
import { ACCESS_CAP_PREFIX, capForClient } from "@/lib/oauth/access-cap";
import { StoreUnavailable } from "@/lib/management/records";
import { SESSION_COOKIE } from "@/lib/constants";
import {
  getOrProvisionUser, claimsForToken, sessionForCookie, COOKIE_OPTS, type TokenClaims,
} from "@/lib/auth-tokens";
import type { User } from "@/lib/auth";
import { endRecord, getEnd, recordClient, recordSession, revokeRecord, touch } from "./sessions";
import { auditAuth, humanActor } from "@/lib/audit";
import { auditRouteRefusal } from "@/lib/audit/refusals";
import { auditBounded } from "@/lib/audit/bounded";

/** A control event through the bounded writer (3.13.1). */
const auditBoundedAuth = (source: string, e: Parameters<typeof auditAuth>[0]) => auditBounded(source, e.action, () => auditAuth(e));
import { resolveUser, type ResolveFailure } from "@/lib/access/resolve";

type CookieStore = Parameters<typeof getOrProvisionUser>[0] & {
  delete?(name: string): void;
};

export interface RequestInfo {
  ip?: string;
  userAgent?: string;
}

export function requestInfo(headers?: Headers): RequestInfo {
  const forwarded = headers?.get("x-forwarded-for");
  return {
    ip: forwarded ? forwarded.split(",")[0].trim() : headers?.get("x-real-ip") ?? undefined,
    userAgent: headers?.get("user-agent")?.slice(0, 300) ?? undefined,
  };
}

export type SessionAuth =
  | { user: User; sid: string; provisioned: boolean }
  | {
      user: null;
      sid?: undefined;
      provisioned: false;
      /** NO_ACCESS / DEPROVISIONED / UNAVAILABLE (2.11.0): an IdP user whose
       *  organisation gives them no access now, removed them, or whose
       *  permissions platform can't be reached (retry; never wider access). */
      reason: "NO_SESSION" | "SESSION_ENDED" | ResolveFailure;
      message?: string;
    };

/**
 * The cookie-session counterpart of getOrProvisionUser(), plus: a session that
 * was ended (logout / admin revocation) is rejected even though its cookie is
 * still validly signed, and its cookie is cleared.
 */
export async function authenticateSession(cookieStore: CookieStore, info: RequestInfo = {}): Promise<SessionAuth> {
  const provisionedUser = getOrProvisionUser(cookieStore);
  const { provisioned, sid } = provisionedUser;
  let { user } = provisionedUser;
  if (!user || !sid) return { user: null, provisioned: false, reason: "NO_SESSION" };

  let end;
  try {
    end = provisioned ? null : await getEnd(sid);
  } catch (err) {
    // 3.12.2 (security P7): whether it was revoked can't be read: refused for
    // now (retryable), never accepted unchecked. The cookie stays.
    if (err instanceof StoreUnavailable) return { user: null, provisioned: false, reason: "UNAVAILABLE", message: err.message };
    throw err;
  }
  if (end) {
    cookieStore.delete?.(SESSION_COOKIE);
    // Use of a revoked session is a security signal; a logged-out tab still
    // polling once before its cookie is cleared is routine, so only the former.
    if (end.reason === "revoked") {
      await auditAuth({
        action: "auth.session_rejected",
        outcome: "denied",
        errorCode: "SESSION_ENDED",
        actor: humanActor(user, sid),
        ...info,
        target: { type: "session", id: sid },
      });
    }
    return { user: null, provisioned: false, reason: "SESSION_ENDED" };
  }

  // 2.11.0: an IdP user's role and grants are worked out again on every request.
  const resolved = await resolveUser(user);
  if (!resolved.ok) {
    // 3.13.1 (security P10): a session the organisation no longer gives access,
    // on the record (bounded per session, so a stale tab can't flood the trail).
    if (resolved.reason !== "UNAVAILABLE") {
      await auditRouteRefusal({ action: "auth.session_rejected", actor: humanActor(user, sid), errorCode: resolved.reason, target: { type: "session", id: sid }, ...info });
    }
    if (resolved.reason !== "UNAVAILABLE") cookieStore.delete?.(SESSION_COOKIE);
    return { user: null, provisioned: false, reason: resolved.reason, message: resolved.message };
  }
  user = resolved.user;

  if (await touch(sid, info)) {
    await recordSession({
      sid,
      userId: user.id,
      role: user.role,
      startedAt: new Date().toISOString(),
      ...info,
      provisioned: provisioned || undefined,
    });
  }
  return { user, sid, provisioned };
}

/** Record a fresh sign-in (called by /api/login with the sid it just minted). */
export async function startSession(sid: string, user: User, info: RequestInfo = {}): Promise<void> {
  await recordSession({ sid, userId: user.id, role: user.role, startedAt: new Date().toISOString(), ...info });
  await touch(sid, info);
}

export async function endSession(sid: string, reason: "logout" | "revoked", by?: string): Promise<boolean> {
  return reason === "revoked" ? revokeRecord(sid, by) : endRecord(sid, reason, by);
}

export async function revokeClient(clientId: string, by?: string): Promise<boolean> {
  return revokeRecord(clientId, by);
}

/**
 * Verify a bearer token AND that its agent client hasn't been revoked, nor the
 * human session that authorised it (a logout does not disconnect agents; an
 * admin revoking the session does).
 */
export async function authenticateAgentToken(
  bearer: string,
  seen: RequestInfo = {}
): Promise<TokenClaims | null> {
  const claims = claimsForToken(bearer);
  if (!claims) return null;

  let clientEnd, sessionEnd;
  try {
    [clientEnd, sessionEnd] = await Promise.all([
      getEnd(claims.clientId),
      claims.sid ? getEnd(claims.sid) : Promise.resolve(null),
    ]);
  } catch (err) {
    // 3.12.2 (security P7): a retryable refusal, as for an unreachable
    // permissions platform; the call never runs unchecked.
    if (err instanceof StoreUnavailable) return { ...claims, unavailable: err.message };
    throw err;
  }
  if (clientEnd || sessionEnd?.reason === "revoked") {
    // A revoked agent still trying to connect: worth seeing. 3.13.1: bounded
    // per client (counted past the bound, never dropped uncounted).
    await auditBoundedAuth(`token:${claims.clientId}`, {
      action: "auth.agent_token_rejected",
      outcome: "denied",
      errorCode: "UNAUTHENTICATED",
      actor: {
        type: "agent",
        userId: claims.user.id,
        role: claims.user.role,
        assurance: "verified",
        sessionId: claims.sid,
        agent: { clientId: claims.clientId },
      },
      channel: "mcp",
      ...seen,
      target: clientEnd ? { type: "agentClient", id: claims.clientId } : { type: "session", id: claims.sid! },
    });
    return null;
  }

  // 2.11.0: an IdP user's role and grants come from their organisation now,
  // not from when the token was minted.
  const resolved = await resolveUser(claims.user);
  if (!resolved.ok) {
    if (resolved.reason === "UNAVAILABLE") return { ...claims, unavailable: resolved.message };
    await auditAuth({
      action: "auth.agent_token_rejected",
      outcome: "denied",
      errorCode: resolved.reason,
      actor: { type: "agent", userId: claims.user.id, role: claims.user.role, assurance: "verified", sessionId: claims.sid, agent: { clientId: claims.clientId } },
      channel: "mcp",
      ...seen,
      target: { type: "agentClient", id: claims.clientId },
    });
    return null;
  }
  claims.user = resolved.user;
  // 3.11.2: an ID-JAG identity linked to another account: never more than the
  // groups its last ID-JAG carried (lib/oauth/id-jag.ts).
  if (claims.clientId.startsWith(ACCESS_CAP_PREFIX)) {
    let capped;
    try {
      capped = await capForClient(claims.clientId, claims.user);
    } catch (err) {
      // PR 8 review: the cap can't be read right now: a retryable refusal, as
      // above, and never with the linked account's uncapped role attached.
      if (err instanceof StoreUnavailable) {
        const { principal: _p, ...rest } = claims.user; // eslint-disable-line @typescript-eslint/no-unused-vars
        return { ...claims, user: { ...rest, role: "customer" }, unavailable: err.message };
      }
      throw err;
    }
    if (!capped) return null;
    claims.user = capped;
  }

  if (await touch(claims.clientId, seen)) {
    await recordClient({
      clientId: claims.clientId,
      userId: claims.user.id,
      role: claims.user.role,
      kind: claims.clientId.startsWith("legacy-") ? "legacy" : claims.clientId.startsWith("c_d") ? "default" : "connected",
      sid: claims.sid,
      createdAt: new Date().toISOString(),
      ...(claims.scope && { scope: claims.scope }),
    });
  }
  return claims;
}

export { COOKIE_OPTS };

/**
 * Read-only counterpart of authenticateSession(), for Server Components (the
 * approval page): Next.js forbids setting or deleting cookies while rendering
 * one. It never provisions a demo session, clears a cookie, records or touches
 * a session; a visitor without a live session simply isn't signed in (the page
 * sends them to /login, a Route Handler, which can set cookies).
 */
export async function readSession(cookieStore: Pick<CookieStore, "get">): Promise<{ user: User; sid: string } | null> {
  const raw = cookieStore.get(SESSION_COOKIE)?.value;
  const session = raw ? sessionForCookie(raw) : null;
  if (!session) return null;
  try {
    if (await getEnd(session.sid)) return null;
  } catch (err) {
    // Whether it was revoked can't be read right now: not signed in, for now.
    if (err instanceof StoreUnavailable) return null;
    throw err;
  }
  const resolved = await resolveUser(session.user);
  return resolved.ok ? { user: resolved.user, sid: session.sid } : null;
}
