// Per-token selection store for Path A (load_tools / unload_tools).
// 3.11.4: keyed by a one-way hash of the bearer token (tokenKey), never the
// token: the store is persisted in shared state, and a stored token is a usable
// credential. Bounded: at most MAX_ENTRIES tokens (least recently used dropped),
// MAX_NAMES operations each.
import { tokenKey } from "./hash.js";

const MAX_ENTRIES = 5000;
const MAX_NAMES = 200;
const HASHED = /^t1:[0-9a-f]{32}$/;
interface LoadedToolsEntry {
  names: Set<string>;
  touchedAt: number;
}
interface LoadedToolsStore {
  entries: Map<string, LoadedToolsEntry>;
}
declare global {
  // eslint-disable-next-line no-var
  var __loadedToolsStore: LoadedToolsStore | undefined;
}
const store: LoadedToolsStore =
  globalThis.__loadedToolsStore ??
  (globalThis.__loadedToolsStore = { entries: new Map() });

const GC_TTL_MS = 24 * 60 * 60 * 1000;
function gc() {
  const now = Date.now();
  for (const [token, entry] of store.entries) {
    if (now - entry.touchedAt > GC_TTL_MS) store.entries.delete(token);
  }
}
function touch(key: string): LoadedToolsEntry {
  let entry = store.entries.get(key);
  if (entry) store.entries.delete(key); // re-inserted last: least recently used first
  entry ??= { names: new Set(), touchedAt: Date.now() };
  entry.touchedAt = Date.now();
  while (store.entries.size >= MAX_ENTRIES) store.entries.delete(store.entries.keys().next().value!);
  store.entries.set(key, entry);
  return entry;
}
export function getLoaded(token: string): Set<string> {
  return store.entries.get(tokenKey(token))?.names ?? new Set();
}
export function addLoaded(token: string, names: string[]): void {
  gc();
  const entry = touch(tokenKey(token));
  for (const n of names) if (entry.names.size < MAX_NAMES) entry.names.add(n);
}
export function removeLoaded(token: string, names: string[]): void {
  const entry = store.entries.get(tokenKey(token));
  if (!entry) return;
  for (const n of names) entry.names.delete(n);
  entry.touchedAt = Date.now();
}
export function clearLoaded(token: string): void {
  store.entries.delete(tokenKey(token));
}

export type LoadedToolsSnapshot = [string, { names: string[]; touchedAt: number }][];

/** For persisting the selections across instances. Sets aren't JSON-serializable, hence the array conversion. */
export function snapshotLoaded(): LoadedToolsSnapshot {
  return [...store.entries].map(([token, entry]) => [
    token,
    { names: [...entry.names], touchedAt: entry.touchedAt },
  ]);
}

/** Restore IN PLACE, so references held elsewhere stay valid.
 *  Applies the same 24h GC on the way in so a snapshot that sat in Redis past its
 *  TTL doesn't resurrect tokens that should already be gone. */
export function restoreLoaded(data: LoadedToolsSnapshot): void {
  store.entries.clear();
  const cutoff = Date.now() - GC_TTL_MS;
  for (const [key, entry] of data ?? []) {
    // 3.11.4: an entry stored before keys were hashed is a raw token: dropped.
    if (entry.touchedAt <= cutoff || !HASHED.test(key)) continue;
    if (store.entries.size >= MAX_ENTRIES) break;
    store.entries.set(key, { names: new Set(entry.names.slice(0, MAX_NAMES)), touchedAt: entry.touchedAt });
  }
}
