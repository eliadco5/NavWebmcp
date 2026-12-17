// Is a held subscription still allowed? Server-only. Shared by webhook delivery
// (3.4.0, ./webhooks/deliver.ts) and push streams (3.5.0, ./stream.ts): the agent
// client and the session that authorised it must not be revoked, and the role
// (as it is now) and the token scope must still allow the event type.
import { getUserById } from "@/lib/auth";
import { getEnd } from "@/lib/management/sessions";
import { checkSubscription, EventsError, EVENTS_ERRORS, type Viewer } from "./poll";

export interface Revocation {
  code: number;
  message: string;
  reason: string;
}

/** The viewer with the user's role as it is now, where the user still exists. */
export function currentViewer(v: Viewer): Viewer {
  const role = getUserById(v.userId)?.role ?? v.role;
  return role === v.role ? v : { ...v, role };
}

/** Why `viewer` may no longer receive `name` with `args`, or null. */
export async function revocation(name: string, args: Record<string, unknown>, viewer: Viewer, sid?: string): Promise<Revocation | null> {
  const [clientEnd, sessionEnd] = await Promise.all([getEnd(viewer.clientId), sid ? getEnd(sid) : Promise.resolve(null)]);
  if (clientEnd || sessionEnd?.reason === "revoked") return { code: EVENTS_ERRORS.Forbidden, message: "Forbidden", reason: "Access revoked" };
  try {
    checkSubscription(name, args, currentViewer(viewer));
  } catch (err) {
    if (err instanceof EventsError) {
      return err.code === EVENTS_ERRORS.NotFound
        ? { code: EVENTS_ERRORS.NotFound, message: "Event type removed", reason: "event" }
        : { code: EVENTS_ERRORS.Forbidden, message: "Forbidden", reason: "Access revoked" };
    }
    throw err;
  }
  return null;
}

/** The spec's nested error for a termination: `data.kind` for a removed type, else `data.reason`. */
export function terminationError(why: Revocation): { code: number; message: string; data: Record<string, unknown> } {
  return { code: why.code, message: why.message, data: why.code === EVENTS_ERRORS.NotFound ? { kind: "event" } : { reason: why.reason } };
}
