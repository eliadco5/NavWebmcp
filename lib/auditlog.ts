import type { Role } from "@/lib/auth";
import { jsonPreview, jsonSize } from "@navwebmcp/server";
import { scrubCards } from "@/lib/audit/redact";
import {
  installCallLog,
  type ActorAssurance, type ActorType, type AgentIdentity, type CallRecord, type Channel,
} from "@navwebmcp/server";

export interface AuditEntry {
  id: string;
  timestamp: string;
  operation: string;
  input: Record<string, unknown>;
  /** The op's `data` on success, or its `error` object on failure — what the
   *  platform actually sent back to the caller. Optional only for backwards
   *  compatibility with call sites that predate this field. */
  output?: unknown;
  success: boolean;
  source: "ui" | "agent";
  /** Who and how — set for every call that goes through execute(). Optional
   *  only so older entries (and the legacy record() signature) stay valid. */
  userId?: string;
  role?: Role;
  actorType?: ActorType;
  assurance?: ActorAssurance;
  sessionId?: string;
  agent?: AgentIdentity;
  channel?: Channel;
  requestId?: string;
  callId?: string;
  parentCallId?: string;
  errorCode?: string;
  durationMs?: number;
  /** Set by scopeFeed() on another user's entry: only enough is left to tell
   *  the page that data changed (operation, outcome, time). */
  redacted?: true;
  /** 3.9.0: an internal operation's call. Shown to non-admins as operation
   *  "internal", redacted, whoever made it. */
  internal?: true;
  /** 3.9.0: the call was a write (set on every entry; lets the page refresh
   *  after a write it can't see the name of). */
  write?: true;
}

/**
 * What one viewer may see of the activity feed (GET /api/audit). Admins see
 * everything. Everyone else sees their own calls in full, and only the bare
 * fact of other users' calls — enough for app/providers.tsx to refresh panels
 * after someone else's write, without exposing anyone else's inputs/outputs.
 */
export function scopeFeed(entries: AuditEntry[], viewer: { id: string; role: Role }): AuditEntry[] {
  if (viewer.role === "admin") return entries;
  return entries.map((e) =>
    e.internal
      // 3.9.0: never named to a non-admin, even their own (a composite ran it for them).
      ? { id: e.id, timestamp: e.timestamp, operation: "internal", success: e.success, source: e.source, input: {}, redacted: true, ...(e.write && { write: true }) }
      : e.userId === viewer.id
        ? e
        : { id: e.id, timestamp: e.timestamp, operation: e.operation, success: e.success, source: e.source, input: {}, redacted: true, ...(e.write && { write: true }) }
  );
}

export type { CallRecord };

/** Longest JSON an entry keeps of a call's input or output. The whole feed is
 *  one shared-state blob that every request reads from Redis; with full
 *  outputs (a describe_tool, a list of reservations) 100 entries grew to
 *  ~700 kB, and reading it made requests time out on Redis. */
export const MAX_ENTRY_JSON = 2048;

/** `v` as stored in the feed: itself when small, else a preview of its JSON. */
export function clipForFeed<T>(v: T): T | { truncated: true; bytes: number; preview: string } {
  if (v === undefined) return v;
  // 3.11.3: measured and previewed with bounded work; a value that would
  // serialise to hundreds of megabytes costs no more than a small one, and the
  // preview is a fresh copy, not a slice that keeps the whole string alive.
  let size: number;
  try { size = jsonSize(v, MAX_ENTRY_JSON + 1); } catch { return { truncated: true, bytes: 0, preview: "[unserialisable]" }; }
  if (size <= MAX_ENTRY_JSON) return v;
  return { truncated: true, bytes: jsonSize(v, 64 * 1024 * 1024), preview: jsonPreview(v, MAX_ENTRY_JSON) };
}

/** 3.11.3: the longest a caller-supplied label (operation, agent name, request id…) is kept. */
export const MAX_LABEL = 128;
const clip = (s: string | undefined, max = MAX_LABEL) => (s === undefined ? s : s.length > max ? s.slice(0, max) : s);

class AuditLog {
  private entries: AuditEntry[] = [];
  /** Recorded here and not yet pushed to the shared feed list (lib/shared-state). */
  private pending: AuditEntry[] = [];

  /** Record one operation call with its full actor/channel context. */
  recordCall(c: CallRecord): AuditEntry {
    return this.push({
      id: c.meta.callId ?? crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      operation: clip(c.operation)!,
      // 3.13.1 (security P10): a card number never reaches the feed, under any key.
      input: clipForFeed(scrubCards(c.input)) as Record<string, unknown>,
      output: clipForFeed(scrubCards(c.output)),
      success: c.success,
      source: c.actor.type === "human" ? "ui" : "agent",
      userId: c.actor.userId,
      role: c.actor.role,
      actorType: c.actor.type,
      assurance: c.actor.assurance,
      sessionId: c.actor.sessionId,
      agent: c.actor.agent && { ...c.actor.agent, ...(c.actor.agent.name !== undefined && { name: clip(c.actor.agent.name, 100) }), ...(c.actor.agent.version !== undefined && { version: clip(c.actor.agent.version, 50) }) },
      channel: c.meta.channel,
      requestId: clip(c.meta.requestId),
      callId: c.meta.callId,
      parentCallId: c.meta.parentCallId,
      errorCode: c.errorCode,
      durationMs: c.durationMs,
      ...(c.internal && { internal: true as const }),
      ...(c.write && { write: true as const }),
    });
  }

  private push(entry: AuditEntry): AuditEntry {
    this.entries.unshift(entry);
    if (this.entries.length > 100) this.entries.pop();
    this.pending.push(entry);
    if (this.pending.length > 100) this.pending.shift();
    return entry;
  }

  /** The entries recorded since the last call, oldest first; clears them. */
  takePending(): AuditEntry[] {
    const out = this.pending;
    this.pending = [];
    return out;
  }

  /** Put back entries a failed push couldn't send, ahead of newer ones. */
  requeue(entries: AuditEntry[]): void {
    this.pending = [...entries, ...this.pending].slice(-100);
  }

  record(
    operation: string,
    input: Record<string, unknown>,
    success: boolean,
    source: "ui" | "agent" = "ui",
    output?: unknown
  ): AuditEntry {
    const entry: AuditEntry = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      operation: clip(operation)!,
      input: clipForFeed(input) as Record<string, unknown>,
      output: clipForFeed(output),
      success,
      source,
    };
    return this.push(entry);
  }

  getEntries(): AuditEntry[] {
    return [...this.entries];
  }

  /** For lib/shared-state. Empty means "nothing recorded on this instance yet",
   *  which restore() must be able to distinguish from "never hydrated". */
  snapshot(): AuditEntry[] {
    return [...this.entries];
  }

  /** Restore IN PLACE — see BookingStore.restore() for why. */
  restore(data: AuditEntry[]): void {
    this.entries.length = 0;
    this.entries.push(...data);
    this.pending = [];
  }
}

declare global {
  // eslint-disable-next-line no-var
  var __auditLog: AuditLog | undefined;
}

export const auditLog: AuditLog =
  globalThis.__auditLog ?? (globalThis.__auditLog = new AuditLog());

// Every call execute() runs lands in this feed (GET /api/audit).
installCallLog((c) => { auditLog.recordCall(c); });
