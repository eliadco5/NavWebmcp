// Calls the server finishes itself (NavWebMcp 3.8.0). Client-safe.
//
// A secure payment (/pay/<id>) and a site approval (/approve/<id>) both wait
// on the user, on this server's own page. The call that asked is recorded with
// its page: the operation, its arguments, and who called (role, scope,
// principal, the agent), never a bearer token. When the user finishes there,
// the page's route runs the call itself, as that caller, and the outcome is
// stored on the record and announced as one `action.completed` event (MCP
// Events: poll, push or webhook). The agent never needs the ref or the
// confirmation token; a retry with them still works, and returns the same
// outcome instead of running again (one claim per record decides who runs).
import type { Result } from "../result.js";
import type { Principal, ServiceIdentity } from "../access.js";
import type { TokenScope } from "../scope.js";
import type { Actor, Channel } from "../types.js";
import type { Role } from "../roles.js";
import { eventLog } from "./events.js";
import { waitOutsideLock } from "./waits.js";

/** The call to run once the user has finished on the page. */
export interface DeferredCall {
  operation: string;
  /** The call's own arguments, as validated (control fields like idempotencyKey included). */
  args: Record<string, unknown>;
  /** Who called: re-checked (revocation, current role) before it runs. */
  caller: {
    userId: string;
    role: Role;
    actor: Actor;
    channel: Channel;
    scope?: TokenScope;
    principal?: Principal;
    /** 3.10.0: another service asked; the run is as that service. */
    service?: ServiceIdentity;
  };
  /** When it was asked (ms); a service revoked since then is refused. */
  requestedAt?: number;
}

export type ActionKind = "payment" | "approval";

/** How it ended. succeeded / failed: the call ran (its Result says how);
 *  declined / cancelled: the user said no on the page, nothing ran. */
export type ActionStatus = "succeeded" | "failed" | "declined" | "cancelled";

export interface ActionOutcome {
  status: ActionStatus;
  at: string;
  /** The call's Result, when it ran (credits stripped). */
  result?: Result<unknown>;
}

/** The event every finished action is announced with. */
export const ACTION_EVENT = "action.completed";

/** What the outcome's event carries: the result's data, or its error's code
 *  and message. Payloads stay small; the agent reads more with normal calls. */
export function actionEventData(a: { id: string; kind: ActionKind; operation: string; clientId: string }, o: ActionOutcome): Record<string, unknown> {
  const r = o.result;
  return {
    actionId: a.id,
    kind: a.kind,
    operation: a.operation,
    status: o.status,
    clientId: a.clientId,
    ...(r?.success && { result: r.data }),
    ...(r && !r.success && { error: { code: r.error.code, message: r.error.message } }),
  };
}

/** Told of every announced outcome (3.10.0): the host delivers a service's
 *  by webhook, say. Must not throw; errors are logged. */
export type ActionObserver = (a: { id: string; kind: ActionKind; operation: string; userId: string; clientId: string }, o: ActionOutcome) => void | Promise<void>;

declare global {
  // eslint-disable-next-line no-var
  var __navwebmcpActionObserver: ActionObserver | undefined;
}

export function installActionObserver(fn: ActionObserver | undefined): void {
  globalThis.__navwebmcpActionObserver = fn;
}

/** Announce an outcome. Never throws: a lost event is logged, the outcome stays on the record. */
export async function announceAction(a: { id: string; kind: ActionKind; operation: string; userId: string; clientId: string }, o: ActionOutcome): Promise<void> {
  try {
    await globalThis.__navwebmcpActionObserver?.(a, o);
  } catch (err) {
    console.warn("[deferred] the action observer failed:", err);
  }
  try {
    await eventLog().append({
      eventId: `evt_${globalThis.crypto.randomUUID()}`,
      name: ACTION_EVENT,
      timestamp: o.at,
      data: actionEventData(a, o),
      owner: a.userId,
      ...(a.clientId && { audience: a.clientId }),
    });
  } catch (err) {
    console.warn("[deferred] could not store action.completed:", err);
  }
}

/** A Result as stored on the record: no credits, no idempotency marker. */
export function storedResult(r: Result<unknown>): Result<unknown> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { credits: _c, ...rest } = r as Result<unknown> & { idempotency?: unknown };
  delete (rest as { idempotency?: unknown }).idempotency;
  return rest as Result<unknown>;
}

/** How long a retry waits for a run another request started (DEFERRED_WAIT_MS, default 10 s). */
export function deferredWaitMs(): number {
  const n = Number(typeof process !== "undefined" ? process.env?.DEFERRED_WAIT_MS : undefined);
  return Number.isFinite(n) && n >= 0 ? n : 10_000;
}

/** Wait, bounded, for an outcome another request is producing.
 *  `nested`: the wait is inside a batch (invoke), where sibling calls of the
 *  same request may be running. */
export function waitForOutcome(read: () => Promise<ActionOutcome | undefined>, opts: { nested?: boolean } = {}): Promise<ActionOutcome | undefined> {
  // 3.13.2: the run being waited for may need the host's lock: never hold it
  // meanwhile. PR 8 review: but only a lone, top-level call gives it up. Inside
  // a batch, sibling calls share the request's lock and may be writing; giving
  // it up would let another request reload over their writes.
  return opts.nested ? pollOutcome(read) : waitOutsideLock(() => pollOutcome(read));
}

async function pollOutcome(read: () => Promise<ActionOutcome | undefined>): Promise<ActionOutcome | undefined> {
  const until = Date.now() + deferredWaitMs();
  for (;;) {
    const o = await read();
    if (o || Date.now() >= until) return o;
    await new Promise((r) => setTimeout(r, 300));
  }
}
