// Tamper evidence: each event's hash covers the previous event's hash, so
// altering, removing or reordering any stored event breaks every hash after
// it. Keyed (HMAC) so someone with write access to Redis but not the key
// can't recompute a consistent chain after editing it.
import crypto from "node:crypto";
import type { AuditEvent, AuditEventBody } from "./types";
import { secretFor } from "@/lib/secrets";

/** AUDIT_HMAC_KEY, else AUTH_SECRET, else (outside production) the built-in
 *  development key: lib/secrets.ts. In production without one (3.11.1) the
 *  chain is unkeyed rather than keyed with a value from this repository: still
 *  a chain, but whoever can write the store can recompute it.
 *  /api/admin/health warns about it. */
function key(): string | null {
  return secretFor("audit");
}

/** JSON with object keys sorted at every level, and undefined fields dropped:
 *  the same event always serialises to the same bytes. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function computeHash(prevHash: string, seq: number, body: AuditEventBody): string {
  const k = key();
  return (k === null ? crypto.createHash("sha256") : crypto.createHmac("sha256", k))
    .update(`${prevHash}\n${seq}\n${canonicalJson(body)}`)
    .digest("hex");
}

/** 3.13.1 (security P10): a MAC over a chain marker (the head, the retention
 *  floor, the high-water mark), so it can't be moved without the key. */
export function markerMac(kind: string, seq: number, hash = ""): string {
  const k = key();
  return (k === null ? crypto.createHash("sha256") : crypto.createHmac("sha256", k))
    .update(`audit-${kind}\n${seq}\n${hash}`)
    .digest("hex")
    .slice(0, 32);
}

export function link(body: AuditEventBody, prev: { seq: number; hash: string }): AuditEvent {
  const seq = prev.seq + 1;
  return { ...body, seq, prevHash: prev.hash, hash: computeHash(prev.hash, seq, body) };
}

export function bodyOf(event: AuditEvent): AuditEventBody {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { seq, prevHash, hash, ...body } = event;
  return body;
}

export interface ChainVerification {
  ok: boolean;
  checked: number;
  firstSeq?: number;
  lastSeq?: number;
  /** First event that doesn't verify, and why. */
  brokenAt?: { seq: number; id: string; reason: "hash_mismatch" | "link_mismatch" | "seq_gap" };
  /** 3.13.1: the trail itself is incomplete: the head's signature, a rolled-back
   *  head, events missing below the authorised retention floor, or none at all. */
  problem?: "head_unsigned" | "head_mismatch" | "head_rolled_back" | "prefix_missing" | "events_missing" | "incomplete";
  /** 3.13.1: verification stopped at its time budget; continue from here.
   *  3.13.2: such a step answers ok: false, problem "incomplete". */
  resumeFrom?: number;
  /** 3.13.1: events kept in memory that the durable trail doesn't have yet. */
  undelivered?: number;
}

/**
 * Verify a contiguous run of events in chain order (oldest first). The first
 * event's own prevHash is taken as the anchor, so a window that starts after
 * retention trimming still verifies.
 */
export function verifyEvents(events: AuditEvent[]): ChainVerification {
  if (events.length === 0) return { ok: true, checked: 0 };
  let prev: AuditEvent | undefined;
  for (const e of events) {
    if (prev && e.seq !== prev.seq + 1) {
      return { ok: false, checked: events.length, brokenAt: { seq: e.seq, id: e.id, reason: "seq_gap" } };
    }
    if (prev && e.prevHash !== prev.hash) {
      return { ok: false, checked: events.length, brokenAt: { seq: e.seq, id: e.id, reason: "link_mismatch" } };
    }
    if (computeHash(e.prevHash, e.seq, bodyOf(e)) !== e.hash) {
      return { ok: false, checked: events.length, brokenAt: { seq: e.seq, id: e.id, reason: "hash_mismatch" } };
    }
    prev = e;
  }
  return { ok: true, checked: events.length, firstSeq: events[0].seq, lastSeq: events[events.length - 1].seq };
}
