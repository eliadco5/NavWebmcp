// Indirection between execute() and the host's usage metrics: execute is
// bundled into the browser, metrics usually need a server store. The host
// installs an observer with installTelemetry().
import type { Actor, CallMeta, Permission } from "../types.js";

export interface CallObservation {
  operation: string;
  permission?: Permission;
  success: boolean;
  errorCode?: string;
  actor: Actor;
  meta: CallMeta;
  durationMs: number;
  /** Wall-clock start, ms since epoch. */
  startedAt: number;
  /** Credits the call was charged (the credits port); absent when not metered. */
  credits?: number;
}

export type CallObserver = (o: CallObservation) => Promise<unknown>;

declare global {
  // eslint-disable-next-line no-var
  var __telemetryObserver: CallObserver | undefined;
}

export function installTelemetry(fn: CallObserver): void {
  globalThis.__telemetryObserver = fn;
}

export function telemetryObserver(): CallObserver | undefined {
  return globalThis.__telemetryObserver;
}
