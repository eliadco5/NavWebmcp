// Client-safe (execute() is bundled into the browser with the registry): no
// imports. The host installs the probe (installDegradedProbe) where its shared
// store lives; until it does, nothing is degraded and every write runs.

type Probe = () => boolean;
declare global {
  // eslint-disable-next-line no-var
  var __sharedStateDegradedProbe: Probe | undefined;
}

/** For lib/shared-state/index.ts: how to tell, inside a request, whether it is degraded. */
export function installDegradedProbe(probe: Probe): void {
  globalThis.__sharedStateDegradedProbe = probe;
}

/** True inside a request whose shared state couldn't be read from Redis
 *  although Redis is configured: it runs on this instance's own copy, which
 *  other instances never see. execute() refuses writes then (retryable)
 *  instead of making a change that would silently be lost. */
export function sharedStateDegraded(): boolean {
  return globalThis.__sharedStateDegradedProbe?.() === true;
}
