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
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** Merge keyed records: remote's order, then the keys only local added. */
function mergeKeyed<T>(base: [string, T][], local: [string, T][], remote: [string, T][]): [string, T][] {
  const b = new Map(base), l = new Map(local), r = new Map(remote);
  const out: [string, T][] = [];
  for (const k of new Set([...r.keys(), ...l.keys()])) {
    const inB = b.has(k), inL = l.has(k), inR = r.has(k);
    if (inL && inR) {
      const lv = l.get(k)!, rv = r.get(k)!;
      // Both have it: merged when both changed it (or both added it).
      out.push([k, (inB ? merge3(b.get(k), lv, rv) : same(lv, rv) ? rv : merge3(undefined, lv, rv)) as T]);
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
