// Bounded work on caller-supplied values (NavWebMcp 3.11.3, security P3). A
// value an agent sends, or one an operation returns, can be large, deeply
// repeated (the same object referenced many times), or both. Measuring it, or
// keeping a preview of it for a log, must not cost work or memory in proportion
// to what it would serialise to.

/** The JSON size of `value` in characters, counting no further than `cap`.
 *  Never builds the serialisation: past `cap` it stops. Shared references are
 *  counted every time they appear, as JSON.stringify would write them. */
export function jsonSize(value: unknown, cap = Infinity): number {
  let n = 0;
  const stack = new Set<object>();
  // The length JSON.stringify would give; `inArray`: undefined and functions
  // are written as null there, and skipped in an object.
  const walk = (v: unknown, inArray: boolean): boolean => {
    if (n > cap) return true;
    if (v === undefined || typeof v === "function" || typeof v === "symbol") {
      if (inArray) n += 4;
      return inArray;
    }
    if (v === null) { n += 4; return true; }
    if (typeof v === "string") { n += JSON.stringify(v).length; return true; }
    if (typeof v === "number") { n += Number.isFinite(v) ? String(v).length : 4; return true; }
    if (typeof v === "boolean") { n += v ? 4 : 5; return true; }
    if (typeof v === "bigint") { n += String(v).length; return true; }
    const o = v as object;
    if (typeof (o as { toJSON?: unknown }).toJSON === "function") return walk((o as { toJSON: () => unknown }).toJSON(), inArray);
    if (stack.has(o)) return true; // a cycle: JSON.stringify would throw
    stack.add(o);
    n += 2;
    if (Array.isArray(o)) {
      o.forEach((x, i) => { if (n > cap) return; if (i) n += 1; walk(x, true); });
    } else {
      let first = true;
      for (const [k, x] of Object.entries(o)) {
        if (n > cap) break;
        const before = n;
        n += JSON.stringify(k).length + 1 + (first ? 0 : 1);
        if (walk(x, false)) first = false;
        else n = before;
      }
    }
    stack.delete(o);
    return true;
  };
  walk(value, false);
  return n;
}

/** At most `max` characters of `value`'s JSON, built no further than that, as a
 *  fresh string (a slice of a huge serialisation would keep it all alive). */
export function jsonPreview(value: unknown, max: number): string {
  let out = "";
  const stack = new Set<object>();
  const put = (s: string) => { if (out.length < max) out += s.slice(0, max - out.length); };
  const walk = (v: unknown): void => {
    if (out.length >= max) return;
    if (v === undefined) { put("null"); return; }
    if (v === null || typeof v !== "object") { put(JSON.stringify(v) ?? "null"); return; }
    if (stack.has(v)) { put('"[circular]"'); return; }
    stack.add(v);
    if (Array.isArray(v)) {
      put("[");
      v.forEach((x, i) => { if (out.length >= max) return; if (i) put(","); walk(x); });
      put("]");
    } else {
      put("{");
      let first = true;
      for (const [k, x] of Object.entries(v)) {
        if (out.length >= max) break;
        if (x === undefined) continue;
        if (!first) put(",");
        first = false;
        put(`${JSON.stringify(k)}:`);
        walk(x);
      }
      put("}");
    }
    stack.delete(v);
  };
  walk(value);
  return (" " + out).slice(1);
}
