// The activity feed: called once per operation call, synchronously, before the
// audit recorder and telemetry. Optional; a host can show it in its UI.
import type { Actor, CallMeta } from "../types.js";

/** One finished operation call, as execute() saw it. */
export interface CallRecord {
  operation: string;
  input: Record<string, unknown>;
  success: boolean;
  /** data on success, error on failure. */
  output?: unknown;
  actor: Actor;
  meta: CallMeta;
  errorCode?: string;
  durationMs?: number;
  /** 3.9.0: the operation is internal; a feed shown to people other than
   *  admins must not name it. */
  internal?: true;
  /** 3.9.0: the operation is a write (so a feed can say "something changed"
   *  without naming it). */
  write?: true;
}

export type CallLog = (c: CallRecord) => void;

declare global {
  // eslint-disable-next-line no-var
  var __navwebmcpCallLog: CallLog | undefined;
}

export function installCallLog(fn: CallLog): void {
  globalThis.__navwebmcpCallLog = fn;
}

/** Records one call in the installed feed, if any. Never throws. */
export function logCall(c: CallRecord): void {
  try {
    globalThis.__navwebmcpCallLog?.(c);
  } catch (err) {
    console.warn("[navwebmcp] the call log failed:", err);
  }
}
