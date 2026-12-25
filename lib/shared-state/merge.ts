// Three-way merge of one shared-state section (lib/shared-state/index.ts).
//
// Two instances that hydrated the same version both change it: the first save
// wins the compare-and-set, the second finds a newer version in Redis and
// merges instead of overwriting. `base` is what this instance read, `local` what
// it has now, `remote` what another instance saved meanwhile. The result keeps
// both sides' changes record by record, so two bookings made at the same moment
// on two instances both survive.
//
// Generic over the snapshot shapes in lib/shared-state/registry.ts and
// lib/store.ts snapshot():
//   - arrays of [key, value] pairs (the Map snapshots): by key;
//   - arrays of objects with a string `id` (reservations): by id;
//   - arrays of strings (booking `taken`): as a set;
//   - plain objects: property by property;
//   - an id counter both sides advanced (a `seq` property, tasks): the larger;
//   - anything else both sides changed: local, the later writer.
// A record both sides changed: local wins. Known limit: two instances booking
// the last place in a slot at the same moment can both succeed (each saw it
// free); before merging, one of the bookings was silently lost instead.

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const isPairs = (v: unknown): v is [string, unknown][] =>
  Array.isArray(v) && v.every((x) => Array.isArray(x) && x.length === 2 && typeof x[0] === "string");
const isIdList = (v: unknown): v is { id: string }[] =>
  Array.isArray(v) && v.every((x) => isObj(x) && typeof x.id === "string");

/** 3.11.4: the field an array of records is keyed by: `id`, else the first
 *  `…Id` field (commId, taskId…) that every record has as a string, unique in
 *  each list. Undefined when there is none. */
export function recordKeyOf(...lists: unknown[][]): string | undefined {
  const all = lists.flat();
  if (!all.length || !all.every(isObj)) return undefined;
  const first = all[0] as Record<string, unknown>;
  const candidates = ["id", ...Object.keys(first).filter((k) => k !== "id" && /Id$/.test(k))];
  return candidates.find((k) =>
    all.every((x) => typeof (x as Record<string, unknown>)[k] === "string") &&
    lists.every((l) => new Set(l.map((x) => (x as Record<string, unknown>)[k])).size === l.length));
}

/** 3.11.4: a record both sides added under one key, kept under a new key
 *  (its own fields that held the key follow it), so neither is lost. */
function rekeyed<T>(k: string, v: T, taken: Set<string>): [string, T] {
  let n = 2;
  while (taken.has(`${k}_${n}`)) n++;
  const nk = `${k}_${n}`;
  console.warn(`[shared-state] two instances added different records under "${k}"; keeping both (the other is now "${nk}")`);
  if (!isObj(v)) return [nk, v];
  return [nk, Object.fromEntries(Object.entries(v).map(([f, x]) => [f, x === k ? nk : x])) as T];
}
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** Merge keyed records: remote's order, then the keys only local added. */
function mergeKeyed<T>(base: [string, T][], local: [string, T][], remote: [string, T][]): [string, T][] {
  const b = new Map(base), l = new Map(local), r = new Map(remote);
  const out: [string, T][] = [];
  for (const k of new Set([...r.keys(), ...l.keys()])) {
    const inB = b.has(k), inL = l.has(k), inR = r.has(k);
    if (inL && inR) {
      const lv = l.get(k)!, rv = r.get(k)!;
      // Both have it: merged when both changed it.
      if (inB || same(lv, rv)) {
        out.push([k, (inB ? merge3(b.get(k), lv, rv) : rv) as T]);
      } else {
        // 3.11.4: both added a different record under the same key: two
        // records, not two versions of one. Keep both (they used to be mixed).
        out.push([k, rv]);
        out.push(rekeyed(k, lv, new Set([...r.keys(), ...l.keys()])));
      }
    } else if (inL) {
      // Only local: added here, or deleted remotely (kept only if local changed it since).
      if (!inB || !same(l.get(k), b.get(k))) out.push([k, l.get(k)!]);
    } else if (!inB) {
      out.push([k, r.get(k)!]); // added remotely; a key local deleted (inB) stays deleted
    }
  }
  return out;
}

export function merge3(base: unknown, local: unknown, remote: unknown): unknown {
  if (same(local, base)) return remote;
  if (same(remote, base) || same(remote, local)) return local;

  if (isPairs(local) && isPairs(remote) && (base === undefined || isPairs(base))) {
    return mergeKeyed((base as [string, unknown][] | undefined) ?? [], local, remote);
  }
  if (isIdList(local) && isIdList(remote) && (base === undefined || isIdList(base))) {
    const keyed = (xs: { id: string }[]) => xs.map((x) => [x.id, x] as [string, unknown]);
    return mergeKeyed(keyed((base as { id: string }[] | undefined) ?? []), keyed(local), keyed(remote)).map(([, v]) => v);
  }
  if (isStrings(local) && isStrings(remote) && (base === undefined || isStrings(base))) {
    const b = new Set((base as string[] | undefined) ?? []), l = new Set(local);
    const added = local.filter((x) => !b.has(x));
    const removed = new Set([...b].filter((x) => !l.has(x)));
    return [...new Set([...remote, ...added])].filter((x) => !removed.has(x));
  }
  // 3.11.4: records keyed by another field (crmCommunications by commId):
  // merged record by record too, so entries two instances added both survive.
  if (Array.isArray(local) && Array.isArray(remote) && (base === undefined || Array.isArray(base))) {
    const b = (base as unknown[] | undefined) ?? [];
    const field = recordKeyOf(b, local, remote);
    if (field) {
      const keyed = (xs: unknown[]) => xs.map((x) => [String((x as Record<string, unknown>)[field]), x] as [string, unknown]);
      return mergeKeyed(keyed(b), keyed(local), keyed(remote)).map(([, v]) => v);
    }
    // No key to merge by: never a silent replace. Keep remote and add what
    // only local added (a set union of the records).
    console.warn("[shared-state] merging an array with no record key; keeping the records of both sides");
    const seen = new Set(remote.map((x) => JSON.stringify(x)));
    const baseSet = new Set(b.map((x) => JSON.stringify(x)));
    return [...remote, ...local.filter((x) => { const j = JSON.stringify(x); return !seen.has(j) && !baseSet.has(j); })];
  }
  if (isObj(local) && isObj(remote) && (base === undefined || isObj(base))) {
    const b = (base ?? {}) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of new Set([...Object.keys(remote), ...Object.keys(local)])) {
      const lv = local[k], rv = remote[k];
      // An id counter both sides advanced (tasks `seq`): the larger, so the next id is new.
      const v = k === "seq" && typeof lv === "number" && typeof rv === "number" && !same(lv, b[k]) && !same(rv, b[k])
        ? Math.max(lv, rv)
        : merge3(b[k], lv, rv);
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  return local;
}
