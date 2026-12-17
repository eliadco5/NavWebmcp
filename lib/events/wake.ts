// Same-instance wake-ups for push streams (3.5.0). The server event log calls
// wakeStreams(name) after an append; an open events/stream for that type on this
// instance reads the log at once instead of waiting for its next Redis check.
// Events written on other instances are found by that check (./stream.ts).

declare global {
  // eslint-disable-next-line no-var
  var __eventStreamWaiters: Map<string, Set<() => void>> | undefined;
}

function waiters(): Map<string, Set<() => void>> {
  return (globalThis.__eventStreamWaiters ??= new Map());
}

/** Call `fn` once, on the next append of `name` on this instance. Returns the cancel. */
export function onNextAppend(name: string, fn: () => void): () => void {
  const map = waiters();
  let set = map.get(name);
  if (!set) map.set(name, (set = new Set()));
  set.add(fn);
  return () => {
    set!.delete(fn);
    if (set!.size === 0 && map.get(name) === set) map.delete(name);
  };
}

export function wakeStreams(name: string): void {
  const set = waiters().get(name);
  if (!set) return;
  waiters().delete(name);
  for (const fn of set) fn();
}
