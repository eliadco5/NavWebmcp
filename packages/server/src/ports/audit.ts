// The audit trail (SOC2): execute() hands every call to the installed
// recorder and awaits it, so the event is stored before the caller sees the
// result. The recorder must never throw. Indirection, so the registry (and so
// execute) can be bundled into the browser while the store needs a server.
import type { Operation, Actor, CallMeta } from "../types.js";

/** One operation call, for the audit trail. */
export interface OperationAudit {
  operation: string;
  op?: Pick<Operation, "audit" | "permission"> & Partial<Pick<Operation, "runsInPage">>;
  input: Record<string, unknown>;
  success: boolean;
  /** data on success, error on failure. */
  output?: unknown;
  errorCode?: string;
  actor: Actor;
  meta: CallMeta;
  durationMs?: number;
  /** Set when the client reported a call the server never saw (in-page ui_* writes). */
  reportedBy?: "client";
  /** 3.13.0 (security P9), set by execute() alone: an internal operation ran;
   *  the output relays a failed composite's internal step; a service called. */
  internal?: true;
  internalOutput?: true;
  service?: true;
}

export type AuditRecorder = (a: OperationAudit) => Promise<unknown>;

declare global {
  // eslint-disable-next-line no-var
  var __auditRecorder: AuditRecorder | undefined;
}

export function installAuditRecorder(fn: AuditRecorder): void {
  globalThis.__auditRecorder = fn;
}

export function auditRecorder(): AuditRecorder | undefined {
  return globalThis.__auditRecorder;
}
