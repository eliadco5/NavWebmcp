// Bounds on what callers can add to the shared stores (NavWebMcp 3.11.4,
// security phase P4). Every business collection lives in a shared-state section
// that each request loads, so none may grow without limit, and record ids must
// be unique without coordination between instances.
import { fail, jsonSize } from "@navwebmcp/server";

function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** The most records each collection holds. Env overrides, for a larger deployment. */
export const LIMITS = {
  get guests() { return envInt("MAX_GUESTS", 5_000); },
  get tasks() { return envInt("MAX_TASKS", 2_000); },
  get shiftNotes() { return envInt("MAX_SHIFT_NOTES", 1_000); },
  get communications() { return envInt("MAX_COMMUNICATIONS", 5_000); },
  get inspections() { return envInt("MAX_INSPECTIONS", 2_000); },
  get adjustments() { return envInt("MAX_ADJUSTMENTS", 5_000); },
  get reservations() { return envInt("MAX_RESERVATIONS", 5_000); },
  /** Active (pending or checked-in) reservations one customer may hold. */
  get activePerCustomer() { return envInt("MAX_ACTIVE_RESERVATIONS", 10); },
};

/** The refusal for a collection that is full, naming its limit; null while there's room. */
export function atCapacity(size: number, max: number, what: string): ReturnType<typeof fail> | null {
  if (size < max) return null;
  return fail("LIMIT_REACHED", `This deployment holds at most ${max} ${what}; nothing was added.`, {
    hint: "Ask an admin to archive or remove old records, or to raise the limit.",
    retryable: false,
  });
}

/** 3.13.2 (scan 2026-12-25): the most JSON bytes one whole-state section may
 *  hold (MAX_SECTION_BYTES, default 2 MiB). Every request loads every section,
 *  so counts alone don't bound the work: long text does too. */
export function maxSectionBytes(): number {
  return envInt("MAX_SECTION_BYTES", 2 * 1024 * 1024);
}

/** The refusal for a collection (a Map or an array) whose stored size has
 *  reached the byte ceiling; null while there's room. Other sections keep working. */
export function atByteCapacity(collection: Map<string, unknown> | readonly unknown[], what: string): ReturnType<typeof fail> | null {
  const cap = maxSectionBytes();
  const items = collection instanceof Map ? [...collection.values()] : collection;
  if (jsonSize(items, cap + 1) <= cap) return null;
  return fail("LIMIT_REACHED", `The ${what} already take the most space this deployment allows (${cap} bytes); nothing was added.`, {
    hint: "Ask an admin to prune old records (POST /api/admin/records/prune), or to raise MAX_SECTION_BYTES.",
    retryable: false,
  });
}

/** A record id unique across instances: `<prefix>_<12 hex>`, random like payment ids. */
export function newId(prefix: string): string {
  return `${prefix}_${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}
