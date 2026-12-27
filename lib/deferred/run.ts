// The server finishing a call itself (NavWebMcp 3.8.0). Server-only. Called by
// the secure payment route once the user paid, and by the approval route once
// they approved: the call recorded with the page runs as the agent that made
// it, so the agent needs neither the ref nor the confirmation token. It learns
// the outcome from the action.completed event (or from a retry, which gets the
// same outcome).
//
// Before it runs, the caller is checked again: the agent client and the session
// behind it must not be revoked, and the user's role is taken as it is now.
// The token's scope and principal recorded with the call still apply, and
// execute() runs every other check (RBAC, input, idempotency) as for any call.
import {
  announceAction, approvalsPort, executeDetailed, fail, requestMeta, secureInputPort, serviceContext, storedResult,
  type ActionKind, type ActionOutcome, type ApprovalRecord, type Result, type SecureInputRecord,
} from "@navwebmcp/server";
import { getUserById, type User } from "@/lib/auth";
import { resolveUser } from "@/lib/access/resolve";
import { capForClient } from "@/lib/oauth/access-cap";
import { getEnd } from "@/lib/management/sessions";
import { serviceTokenRevoked } from "@/lib/management/service-tokens";
import { withSharedState } from "@/lib/shared-state";
// The same installers as every surface that runs operations (app/api/call).
import "@/lib/operations/server";
import "@/lib/ui-relay/store";
import "@/lib/audit";
import "@/lib/telemetry";
import "@/lib/management/service";
import "@/lib/credits";
import "@/lib/idempotency";
import "@/lib/confirmation";
import "@/lib/events";
// 3.10.0: a service's decided request also goes to its webhook.
import "@/lib/services/webhooks";

type Rec = ApprovalRecord | SecureInputRecord;

const portOf = (kind: ActionKind) => (kind === "payment" ? secureInputPort() : approvalsPort());

async function settle(kind: ActionKind, rec: Rec, outcome: ActionOutcome) {
  await portOf(kind).setOutcome(rec.id, outcome);
  await announceAction({ id: rec.id, kind, operation: rec.operation, userId: rec.userId, clientId: rec.clientId }, outcome);
}

/** The user said no on the page (cancelled the payment, declined the approval): nothing runs. */
export async function settleRefusal(kind: ActionKind, rec: Rec): Promise<void> {
  if (!rec.call) return;
  await settle(kind, rec, { status: kind === "payment" ? "cancelled" : "declined", at: new Date().toISOString() });
}

/** 3.12.1 (security P6): the person as they are now (demo mode, SSO groups,
 *  the organisation's platform), as every other entry point resolves them. */
async function personNow(userId: string, role: User["role"], clientId?: string): Promise<{ ok: true; user: User } | { ok: false; message: string; unavailable?: true }> {
  const builtIn = getUserById(userId);
  const resolved = await resolveUser(builtIn ?? { id: userId, username: userId, displayName: "SSO user", role });
  if (!resolved.ok) return { ok: false, message: resolved.message };
  // 3.13.2 (scan 2026-12-25): an ID-JAG client capped at its groups stays capped.
  let user: User | null;
  try {
    user = clientId ? await capForClient(clientId, resolved.user) : resolved.user;
  } catch (err) {
    // PR 8 review: unreadable right now: nothing runs, and the caller may retry.
    return { ok: false, unavailable: true, message: `The agent's access cap can't be read right now (${(err as Error)?.message ?? err}).` };
  }
  return user ? { ok: true, user } : { ok: false, message: "The agent's access cap can't be read, or gives no access." };
}

/** Why the recorded caller may no longer act, or null. */
async function refusal(rec: Rec, person: Awaited<ReturnType<typeof personNow>> | null): Promise<Result<unknown> | null> {
  const caller = rec.call!.caller;
  // 3.10.0: another service asked. Its tokens revoked since it asked: refused.
  if (caller.service) {
    const asked = rec.call!.requestedAt ?? 0;
    return (await serviceTokenRevoked({ id: caller.service.id, iat: asked }))
      ? fail("FORBIDDEN", `Service '${caller.service.id}' was revoked since it asked; nothing was done.`)
      : null;
  }
  const actor = caller.actor;
  const [clientEnd, sessionEnd] = await Promise.all([
    actor.agent?.clientId ? getEnd(actor.agent.clientId) : Promise.resolve(null),
    actor.sessionId ? getEnd(actor.sessionId) : Promise.resolve(null),
  ]);
  if (clientEnd || sessionEnd?.reason === "revoked") return fail("FORBIDDEN", "The agent's access was revoked since it asked; nothing was done.");
  // PR 8 self-review: unreadable right now is a retryable refusal, as for an unreadable revocation.
  if (person && !person.ok && person.unavailable) return fail("HANDLER_ERROR", `${person.message} Nothing was done.`, { retryable: true });
  if (!person?.ok) return fail("FORBIDDEN", `${person?.message ?? "This account no longer exists."} Nothing was done.`);
  return null;
}

/**
 * Run the call a page was opened for, once the user has finished there.
 * Returns its outcome, or undefined when there was no recorded call (a page
 * opened by an older flow: the agent's retry runs it, as before).
 */
export const runDeferred = withSharedState(async function runDeferred(kind: ActionKind, rec: Rec): Promise<ActionOutcome | undefined> {
  const call = rec.call;
  if (!call) return undefined;
  // One run per approval: the agent's retry may be claiming it at the same time.
  // (A payment's claim is redeeming its session, inside execute().)
  if (kind === "approval" && !(await approvalsPort().claimRun(rec.id))) return (await approvalsPort().get(rec.id))?.outcome;

  const person = call.caller.service ? null : await personNow(rec.userId, call.caller.role, call.caller.actor?.agent?.clientId);
  // 3.12.2 (security P7): whether the caller was revoked can't be read: nothing runs.
  const refused = await refusal(rec, person).catch((err: unknown) =>
    fail("HANDLER_ERROR", `Couldn't check that the caller may still act (${(err as Error)?.message ?? err}); nothing was done.`, { retryable: true }));
  if (refused) {
    const outcome: ActionOutcome = { status: "failed", at: new Date().toISOString(), result: refused };
    await settle(kind, rec, outcome);
    return outcome;
  }
  const deferred = { kind, id: rec.id, ...("field" in rec && { field: rec.field }) };
  let ctx;
  if (call.caller.service) {
    // 3.10.0: as the service that asked; execute() checks its list again.
    const base = serviceContext(call.caller.service, "");
    ctx = { ...base, meta: { ...base.meta!, deferred } };
  } else {
    const role = person?.ok ? person.user.role : call.caller.role;
    const principalNow = (person?.ok ? person.user.principal : undefined) ?? call.caller.principal;
    ctx = {
      userId: rec.userId, role, token: "",
      ...(call.caller.scope && { scope: call.caller.scope }),
      // 3.12.1: the person's grants and denies as they are now.
      ...(principalNow && { principal: principalNow }),
      actor: { ...call.caller.actor, role },
      meta: { ...requestMeta(call.caller.channel), deferred },
    };
  }
  const { result } = await executeDetailed(call.operation, call.args, ctx);
  // execute() stored and announced it when it reached the action; a call
  // stopped before that (a role that no longer allows it, say) is settled here.
  const stored = (await portOf(kind).get(rec.id))?.outcome;
  if (stored) return stored;
  // A payment stopped before its session was redeemed: the stored outcome
  // also ends the session (checkRedeem refuses a session that has one), so
  // the ref can't be redeemed later for a payment shown as failed.
  const outcome: ActionOutcome = { status: result.success ? "succeeded" : "failed", at: new Date().toISOString(), result: storedResult(result) };
  await settle(kind, rec, outcome);
  return outcome;
});
