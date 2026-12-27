// Is a held subscription still allowed? Server-only. Shared by webhook delivery
// (3.4.0, ./webhooks/deliver.ts) and push streams (3.5.0, ./stream.ts): the agent
// client and the session that authorised it must not be revoked, and the role
// (as it is now) and the token scope must still allow the event type.
//
// 3.12.3 (security P8): also the token's expiry (a grant never outlives it), the
// person as they are now (demo mode, SSO groups, the permissions platform, with
// their current grants and denies), and never a service.
import { getUserById, type User } from "@/lib/auth";
import { resolveUser } from "@/lib/access/resolve";
import { getEnd } from "@/lib/management/sessions";
import { checkSubscription, EventsError, EVENTS_ERRORS, type Viewer } from "./poll";
import { getOverride } from "@/lib/credits/ledger";
import { creditsEnabled } from "@/lib/credits/policy";
import { ACCESS_CAP_PREFIX, capForClient } from "@/lib/oauth/access-cap";

export interface Revocation {
  code: number;
  message: string;
  reason: string;
}

/** The viewer with the user's role as it is now, where the user still exists
 *  (sync: built-in users only; see viewerNow for everyone). */
export function currentViewer(v: Viewer): Viewer {
  // PR 8 review: an ID-JAG client capped at its groups keeps the role its token
  // was capped to; the linked account's own role would exceed the cap (viewerNow,
  // at every re-check, applies the cap itself).
  if (v.clientId?.startsWith(ACCESS_CAP_PREFIX)) return v;
  const role = getUserById(v.userId)?.role ?? v.role;
  return role === v.role ? v : { ...v, role };
}

/** 3.12.3: the viewer as the person is now, or null when they no longer have
 *  access. Throws when that can't be worked out right now (retry later). */
export async function viewerNow(v: Viewer): Promise<Viewer | null> {
  const builtIn = getUserById(v.userId);
  const base: User = builtIn ?? { id: v.userId, username: v.userId, displayName: "SSO user", role: v.role };
  const resolved = await resolveUser(base);
  if (!resolved.ok) {
    if (resolved.reason === "UNAVAILABLE") throw new Error(resolved.message);
    return null;
  }
  // 3.13.2 (scan 2026-12-25): an ID-JAG client capped at its groups stays capped.
  const user = v.clientId?.startsWith(ACCESS_CAP_PREFIX) ? await capForClient(v.clientId, resolved.user) : resolved.user;
  if (!user) return null;
  const p = user.principal;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { grants: _g, denies: _d, ...rest } = v;
  return {
    ...rest,
    role: user.role,
    ...(p?.grants?.length && { grants: p.grants }),
    ...(p?.denies?.length && { denies: p.denies }),
  };
}

/** 3.13.2 (scan 2026-12-25): an admin paused this person, or this agent
 *  client: an open stream ends at its next re-check. Never throws. */
export async function frozenNow(v: Pick<Viewer, "userId" | "clientId">): Promise<boolean> {
  if (!creditsEnabled()) return false;
  try {
    const [person, client] = await Promise.all([getOverride(`h:${v.userId}`), v.clientId ? getOverride(`a:${v.clientId}`) : Promise.resolve(null)]);
    return Boolean(person?.frozen || client?.frozen);
  } catch {
    return false;
  }
}

const revoked = (reason = "Access revoked"): Revocation => ({ code: EVENTS_ERRORS.Forbidden, message: "Forbidden", reason });

/** Why `viewer` may no longer receive `name` with `args` (with the viewer as
 *  it is now when it may), checked before each delivery and stream re-check. */
export async function recheck(name: string, args: Record<string, unknown>, viewer: Viewer, sid?: string, now = Date.now()): Promise<{ why: Revocation } | { viewer: Viewer }> {
  // 3.12.3: a service never holds a subscription (records from before end here).
  if (viewer.userId.startsWith("service:")) return { why: revoked("Services don't receive events") };
  // 3.12.3: the token that created or last refreshed it has expired.
  if (viewer.tokenExp !== undefined && viewer.tokenExp <= now) return { why: revoked("Token expired") };
  const [clientEnd, sessionEnd] = await Promise.all([getEnd(viewer.clientId), sid ? getEnd(sid) : Promise.resolve(null)]);
  if (clientEnd || sessionEnd?.reason === "revoked") return { why: revoked() };
  const current = await viewerNow(viewer);
  if (!current) return { why: revoked() };
  try {
    checkSubscription(name, args, current);
  } catch (err) {
    if (err instanceof EventsError) {
      return err.code === EVENTS_ERRORS.NotFound
        ? { why: { code: EVENTS_ERRORS.NotFound, message: "Event type removed", reason: "event" } }
        : { why: revoked() };
    }
    throw err;
  }
  return { viewer: current };
}

/** Why `viewer` may no longer receive `name` with `args`, or null. */
export async function revocation(name: string, args: Record<string, unknown>, viewer: Viewer, sid?: string): Promise<Revocation | null> {
  const r = await recheck(name, args, viewer, sid);
  return "why" in r ? r.why : null;
}

/** The spec's nested error for a termination: `data.kind` for a removed type, else `data.reason`. */
export function terminationError(why: Revocation): { code: number; message: string; data: Record<string, unknown> } {
  return { code: why.code, message: why.message, data: why.code === EVENTS_ERRORS.NotFound ? { kind: "event" } : { reason: why.reason } };
}
