// Waits outside the host's lock (NavWebMcp 3.13.2, scan 2026-12-25). Some
// calls wait, bounded, on something that isn't this request: a person deciding
// on the approval or secure page, or another request finishing a run. A host
// that serialises requests with a lock (this app's shared-state lock) installs
// a wrapper that gives the lock up for the wait, so the wait never stalls the
// host's other requests. Without one, waits just run.

declare global {
  // eslint-disable-next-line no-var
  var __waitOutsideLock: (<T>(wait: () => Promise<T>) => Promise<T>) | undefined;
}

export function installWaitOutsideLock(wrap: <T>(wait: () => Promise<T>) => Promise<T>): void {
  globalThis.__waitOutsideLock = wrap;
}

/** Run `wait` the way the host wants waits run (outside its lock). */
export function waitOutsideLock<T>(wait: () => Promise<T>): Promise<T> {
  return globalThis.__waitOutsideLock ? globalThis.__waitOutsideLock(wait) : wait();
}
