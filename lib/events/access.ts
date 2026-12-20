// Is a held subscription still allowed? Server-only. Shared by webhook delivery
// (3.4.0, ./webhooks/deliver.ts) and push streams (3.5.0, ./stream.ts): the agent
// client and the session that authorised it must not be revoked, and the role
// (as it is now) and the token scope must still allow the event type.
//
// "The role as it is now": for a person who signed in through the IdP it is
// worked out again by the access service (lib/access/resolve.ts), so a
// deprovisioned person, or one whose groups no longer give access, stops
// receiving events. A built-in demo user's role is the one their signed token or
// session carries (a demo user's role is not stored anywhere, lib/auth.ts), so it
// is kept as it was: looking the user up by id would hand back the seeded default
// (bob is an admin) whatever role his customer token had.
import { isIdpUserId } from "@/lib/access/idp-users";
import { resolveUser } from "@/lib/access/resolve";
import { getEnd } from "@/lib/management/sessions";
import { checkSubscription, EventsError, EVENTS_ERRORS, type Viewer } from "./poll";

export interface Revocation {
  code: number;
  message: string;
  reason: string;
  /** Access couldn't be established right now (the permissions service is down),
   *  not withdrawn: nothing is delivered, but the subscription is kept to try again. */
  transient?: boolean;
}

export type Access = { ok: true; viewer: Viewer } | { ok: false; why: Revocation };

const REVOKED: Revocation = { code: EVENTS_ERRORS.Forbidden, message: "Forbidden", reason: "Access revoked" };

/** The viewer with the user's role as it is now; or why there is none. */
export async function currentViewer(v: Viewer): Promise<Access> {
  if (!isIdpUserId(v.userId)) return { ok: true, viewer: v };
  const resolved = await resolveUser({ id: v.userId, username: "", displayName: "", role: v.role });
  if (resolved.ok) return { ok: true, viewer: resolved.user.role === v.role ? v : { ...v, role: resolved.user.role } };
  return { ok: false, why: resolved.reason === "UNAVAILABLE" ? { ...REVOKED, reason: "Access unavailable", transient: true } : REVOKED };
}

/** Whether `viewer` may still receive `name` with `args`: the viewer as it is now, or why not. */
export async function currentAccess(name: string, args: Record<string, unknown>, viewer: Viewer, sid?: string): Promise<Access> {
  const [clientEnd, sessionEnd] = await Promise.all([getEnd(viewer.clientId), sid ? getEnd(sid) : Promise.resolve(null)]);
  if (clientEnd || sessionEnd?.reason === "revoked") return { ok: false, why: REVOKED };
  const now = await currentViewer(viewer);
  if (!now.ok) return now;
  try {
    checkSubscription(name, args, now.viewer);
  } catch (err) {
    if (err instanceof EventsError) {
      return {
        ok: false,
        why: err.code === EVENTS_ERRORS.NotFound ? { code: EVENTS_ERRORS.NotFound, message: "Event type removed", reason: "event" } : REVOKED,
      };
    }
    throw err;
  }
  return now;
}

/** Why `viewer` may no longer receive `name` with `args`, or null. */
export async function revocation(name: string, args: Record<string, unknown>, viewer: Viewer, sid?: string): Promise<Revocation | null> {
  const a = await currentAccess(name, args, viewer, sid);
  return a.ok ? null : a.why;
}

/** The spec's nested error for a termination: `data.kind` for a removed type, else `data.reason`. */
export function terminationError(why: Revocation): { code: number; message: string; data: Record<string, unknown> } {
  return { code: why.code, message: why.message, data: why.code === EVENTS_ERRORS.NotFound ? { kind: "event" } : { reason: why.reason } };
}
