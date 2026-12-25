import type { Actor, Channel } from "@navwebmcp/server";
import type { ApprovedBy } from "@navwebmcp/server";

/** Bump when the event shape changes; verifiers and exporters key off it. */
export const AUDIT_EVENT_VERSION = 1 as const;

export type AuditCategory = "operation" | "auth" | "admin";

/**
 * "denied": stopped by an access control (RBAC, authentication, a declined
 * confirmation). "failure": allowed, but didn't succeed. Kept apart because
 * auditors look for denials specifically (SOC2 CC6/CC7).
 */
export type AuditOutcome = "success" | "failure" | "denied";

export interface AuditTarget {
  /** e.g. "reservation", "guest", "task", "session", "agentClient". */
  type: string;
  id: string;
}

/** Everything about an event except its position in the chain. */
export interface AuditEventBody {
  v: typeof AUDIT_EVENT_VERSION;
  id: string;
  ts: string;
  category: AuditCategory;
  /** Operation name for "operation"; e.g. "auth.login", "admin.revoke_client". */
  action: string;
  outcome: AuditOutcome;
  errorCode?: string;
  actor: Actor;
  channel: Channel;
  requestId?: string;
  callId?: string;
  parentCallId?: string;
  ip?: string;
  userAgent?: string;
  target?: AuditTarget;
  /** Redacted and size-capped. */
  input?: unknown;
  /** Redacted and size-capped. */
  output?: unknown;
  durationMs?: number;
  /** Set when the event was reported by the browser rather than observed by
   *  the server (in-page ui_* operations), so its content is client-asserted. */
  reportedBy?: "client";
  /** The idempotency key the call ran under (NavWebMcp 2.1.0). */
  idempotencyKey?: string;
  /** Answered from the stored result of an earlier call with the same key:
   *  nothing ran again, whatever `output` shows. */
  replayed?: true;
  /** How a destructive call was approved (NavWebMcp 2.6.0): "user-elicitation"
   *  is the only one where the server itself asked the person. */
  approvedBy?: ApprovedBy;
  /** A dryRun: previewed only, nothing written. */
  dryRun?: true;
  /** Why the caller made this write, in its own words (NavWebMcp 2.10.0). */
  reason?: string;
  /** 3.13.0 (security P9): set by the server, never from what a caller wrote:
   *  an internal operation ran; the output relays an internal step's error; a
   *  service or service-management action. `marked` says the event has them
   *  (events from before don't). An agent's view of the trail decides on these. */
  internal?: true;
  internalOutput?: true;
  service?: true;
  marked?: true;
}

/** A stored event: the body plus its link in the tamper-evident chain. */
export interface AuditEvent extends AuditEventBody {
  /** Position in the chain, from 1. */
  seq: number;
  /** `hash` of the previous event ("" for the first event ever). */
  prevHash: string;
  /** HMAC-SHA256 over prevHash + canonical JSON of the body + seq. */
  hash: string;
}

/** The one place a refusal's code says "denied" rather than "failure"
 *  (3.13.1, security P10: the access checks every route uses too). */
export const DENIAL_CODES: ReadonlySet<string> = new Set([
  "FORBIDDEN",
  "UNAUTHENTICATED",
  "CONFIRMATION_DENIED",
  "INVALID_CREDENTIALS",
  "SESSION_ENDED",
  "RATE_LIMITED",
  "INSUFFICIENT_CREDITS",
  "OTHER_USER",
  "NO_ACCESS",
  "DEPROVISIONED",
  "ROLE_SWITCH_DISABLED",
  "INVALID_TOKEN",
  "TOKEN_EXPIRED",
  "TOKEN_REVOKED",
  "TOO_MANY_ATTEMPTS",
  "CROSS_ORIGIN",
  "access_denied",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
]);

/** A route's refusal reason (approvals, payments: "other_user", "expired", …)
 *  as the audit outcome: someone who may not decide it is denied; an expired,
 *  unknown or already decided item is a failure. */
export function outcomeForReason(reason: string): AuditOutcome {
  return DENIAL_CODES.has(reason.toUpperCase()) || DENIAL_CODES.has(reason) ? "denied" : "failure";
}

export function outcomeFor(success: boolean, errorCode?: string): AuditOutcome {
  if (success) return "success";
  return errorCode && DENIAL_CODES.has(errorCode) ? "denied" : "failure";
}
