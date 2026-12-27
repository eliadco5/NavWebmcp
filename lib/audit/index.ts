// What the rest of the app calls to write the SOC2 audit trail. Each recorder
// builds a versioned event, redacts it, appends it to the hash-chained store,
// then hands it to the export sinks without making the caller wait for them.
import { AsyncLocalStorage } from "node:async_hooks";
import type { Principal } from "@navwebmcp/server";
import type { Actor, Channel, CallMeta, Operation } from "@navwebmcp/server";
import { redact } from "./redact";
import { appendAuditEvent } from "./store";
import { runAuditSinks } from "./sinks";
import { getOpByName, idpOf, installAuditRecorder, type OperationAudit } from "@navwebmcp/server";
import {
  AUDIT_EVENT_VERSION, outcomeFor,
  type AuditCategory, type AuditEvent, type AuditEventBody, type AuditOutcome, type AuditTarget,
} from "./types";

export type { AuditEvent, AuditTarget, AuditOutcome, AuditCategory } from "./types";
export { queryAudit, verifyAuditChain, enforceRetention, isDurable, retentionDays, undeliveredAuditEvents } from "./store";

/** Run the sinks after the response when Next can (after()), else in the background. */
async function exportLater(event: AuditEvent) {
  const job = () => runAuditSinks([event]).then(() => undefined);
  try {
    const { after } = await import("next/server");
    after(job);
  } catch {
    void job().catch(() => undefined);
  }
}

/** 3.11.3: the longest each caller-supplied label of an event is kept, so a
 *  stored event has a known maximum size whatever surface built it. */
const LABEL_MAX = { short: 128, agent: 100, version: 50, userAgent: 300 } as const;
const cut = (s: string | undefined, max: number) => (typeof s === "string" && s.length > max ? s.slice(0, max) : s);

function bounded(body: AuditEventBody): AuditEventBody {
  const agent = body.actor.agent;
  return {
    ...body,
    action: cut(body.action, LABEL_MAX.short)!,
    ...(body.errorCode !== undefined && { errorCode: cut(body.errorCode, LABEL_MAX.short) }),
    ...(body.requestId !== undefined && { requestId: cut(body.requestId, LABEL_MAX.short) }),
    ...(body.userAgent !== undefined && { userAgent: cut(body.userAgent, LABEL_MAX.userAgent) }),
    ...(body.ip !== undefined && { ip: cut(body.ip, LABEL_MAX.short) }),
    ...(body.reason !== undefined && { reason: cut(body.reason, 200) }),
    ...(body.idempotencyKey !== undefined && { idempotencyKey: cut(body.idempotencyKey, LABEL_MAX.short) }),
    ...(body.target && { target: { ...body.target, type: cut(body.target.type, LABEL_MAX.short)!, id: cut(body.target.id, LABEL_MAX.short)! } }),
    actor: {
      ...body.actor,
      userId: cut(body.actor.userId, LABEL_MAX.short)!,
      ...(body.actor.sessionId !== undefined && { sessionId: cut(body.actor.sessionId, LABEL_MAX.short) }),
      ...(agent && {
        agent: {
          ...agent,
          ...(agent.clientId !== undefined && { clientId: cut(agent.clientId, LABEL_MAX.short) }),
          ...(agent.name !== undefined && { name: cut(agent.name, LABEL_MAX.agent) }),
          ...(agent.version !== undefined && { version: cut(agent.version, LABEL_MAX.version) }),
        },
      }),
    },
  };
}

async function record(body: AuditEventBody): Promise<AuditEvent | null> {
  const event = await appendAuditEvent(bounded(body));
  if (event) await exportLater(event);
  return event;
}

// ── Target resolution ────────────────────────────────────────────────────────

/** Input keys that name the record an operation acts on, most specific first. */
const TARGET_KEYS: [key: string, type: string][] = [
  ["reservationId", "reservation"],
  ["paymentId", "payment"],
  ["adjustmentId", "adjustment"],
  ["taskId", "task"],
  ["guestId", "guest"],
  ["scheduleId", "scheduleItem"],
  ["tableId", "table"],
  ["slotId", "slot"],
  ["id", "record"],
];

function idOf(obj: unknown, type: string): string | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  const o = obj as Record<string, unknown>;
  for (const k of [`${type}Id`, "id"]) if (typeof o[k] === "string") return o[k] as string;
  return undefined;
}

/**
 * Which record a call touched, for "show me everything that happened to
 * reservation X". An op can declare it (`audit.target`); otherwise the output
 * is checked for a single wrapped entity ({ reservation: { id } }) — that's how
 * creates report the id they just assigned — then the input's id fields.
 */
export function resolveTarget(
  op: Pick<Operation, "audit"> | undefined,
  input: Record<string, unknown>,
  output: unknown
): AuditTarget | undefined {
  const declared = op?.audit?.target?.(input, output);
  if (declared !== undefined) return declared ?? undefined;

  if (output && typeof output === "object" && !Array.isArray(output)) {
    const entries = Object.entries(output as Record<string, unknown>).filter(
      ([, v]) => v && typeof v === "object" && !Array.isArray(v)
    );
    if (entries.length === 1) {
      const [type, value] = entries[0];
      const id = idOf(value, type);
      if (id) return { type, id };
    }
  }
  for (const [key, type] of TARGET_KEYS) {
    if (typeof input[key] === "string" && input[key]) return { type, id: input[key] as string };
  }
  return undefined;
}

// ── Recorders ────────────────────────────────────────────────────────────────

export type { OperationAudit };

/** 3.13.2: redaction never stops an event being recorded. If it fails (a
 *  value that throws when read, say), the event is kept with its content
 *  left out, so a crafted argument can't keep a call off the record. */
function safeRedact(value: unknown, keys?: string[]): unknown {
  try {
    return redact(value, { keys });
  } catch {
    return { omitted: "content could not be redacted" };
  }
}

function safely<T>(f: () => T): T | undefined {
  try { return f(); } catch { return undefined; }
}

export function auditOperation(a: OperationAudit): Promise<AuditEvent | null> {
  const redactKeys = a.op?.audit?.redact;
  return record({
    v: AUDIT_EVENT_VERSION,
    id: a.meta.callId ?? crypto.randomUUID(),
    ts: new Date().toISOString(),
    category: "operation",
    action: a.operation,
    outcome: outcomeFor(a.success, a.errorCode),
    errorCode: a.errorCode,
    actor: a.actor,
    channel: a.meta.channel,
    requestId: a.meta.requestId,
    callId: a.meta.callId,
    parentCallId: a.meta.parentCallId,
    ip: a.meta.ip,
    userAgent: a.meta.userAgent,
    // 3.13.0 (security P9): a page's relayed answer (ui_*) and a client's own
    // report never set the target: only the declared one or the input's ids.
    target: a.reportedBy === "client" ? undefined
      : safely(() => (a.success && !a.op?.runsInPage ? resolveTarget(a.op, a.input, a.output) : resolveTarget(a.op, a.input, undefined))),
    input: safeRedact(a.input, redactKeys),
    output: safeRedact(a.output, redactKeys),
    durationMs: a.durationMs,
    reportedBy: a.reportedBy,
    ...(a.meta.idempotencyKey !== undefined && { idempotencyKey: a.meta.idempotencyKey }),
    ...(a.meta.idempotencyReplayed && { replayed: true as const }),
    ...(a.meta.approvedBy && { approvedBy: a.meta.approvedBy }),
    ...(a.meta.dryRun && { dryRun: true as const }),
    ...(a.meta.reason && { reason: a.meta.reason }),
    ...(a.internal && { internal: true as const }),
    ...(a.internalOutput && { internalOutput: true as const }),
    ...((a.service || actorIsService(a.actor)) && { service: true as const }),
    marked: true as const,
  });
}

export interface ControlAudit {
  action: string;
  outcome: AuditOutcome;
  errorCode?: string;
  actor: Actor;
  channel?: Channel;
  ip?: string;
  userAgent?: string;
  target?: AuditTarget;
  /** Extra non-sensitive facts (redacted anyway). */
  detail?: Record<string, unknown>;
  /** Scan 2026-12-27 (S4, A2): this event is about a service, though nothing
   *  else in it says so (a summary of a service token's rejections). */
  service?: boolean;
}

/** 3.13.1 (security P10): the caller's address and user agent for every
 *  control event written while handling one request (the OAuth endpoints),
 *  without threading them through every function. */
const seenStore = new AsyncLocalStorage<{ ip?: string; userAgent?: string }>();
export function withRequestSeen<T>(seen: { ip?: string; userAgent?: string }, fn: () => Promise<T>): Promise<T> {
  return seenStore.run(seen, fn);
}

const SERVICE_ACTION = /^(admin|auth)\.service[_.]|\.service_/;
const SERVICE_TARGETS = new Set(["service", "serviceToken", "serviceClient"]);
/** Scan 2026-12-27 (S4, A2): an actor that is a service, however the writer
 *  built it (a door refusal names it only in its ids). */
export function actorIsService(actor: Actor): boolean {
  return Boolean(actor.service) || actor.userId.startsWith("service:") || Boolean(actor.agent?.clientId?.startsWith("service:"));
}
function concernsService(a: ControlAudit): boolean {
  return a.service === true || actorIsService(a.actor) || a.channel === "service" || SERVICE_ACTION.test(a.action) || (a.target !== undefined && SERVICE_TARGETS.has(a.target.type));
}
/** Whether `detail` names an operation that is internal (from the registry).
 *  Scan 2026-12-27 (S4, A1): only where the server itself names operations,
 *  each checked against the registry before it is written: `operation`,
 *  `operations` and `scope`. Never a field a caller fills in (a client_id, a
 *  grant type, a username): whether that equals an internal name must not
 *  change how the event is shown. */
const NAMES_OPERATIONS = ["operation", "operations", "scope"] as const;
function namesInternal(detail: Record<string, unknown> | undefined): boolean {
  if (!detail) return false;
  const internal = [...getOpByName().values()].filter((o) => o.visibility === "internal").map((o) => o.name);
  if (!internal.length) return false;
  let text = "";
  try { text = JSON.stringify(NAMES_OPERATIONS.map((k) => detail[k])) ?? ""; } catch { return true; }
  return new RegExp(`\\b(?:${internal.join("|")})\\b`).test(text);
}

function control(category: AuditCategory, a: ControlAudit): Promise<AuditEvent | null> {
  const seen = seenStore.getStore();
  return record({
    v: AUDIT_EVENT_VERSION,
    id: crypto.randomUUID(),
    ts: new Date().toISOString(),
    category,
    action: a.action,
    outcome: a.outcome,
    errorCode: a.errorCode,
    actor: a.actor,
    channel: a.channel ?? "ui",
    ip: a.ip ?? seen?.ip,
    userAgent: (a.userAgent ?? seen?.userAgent)?.slice(0, 300),
    target: a.target,
    output: a.detail ? safeRedact(a.detail) : undefined,
    // 3.13.0: service management is marked by the server (its target is the route's own).
    // 3.13.2 (scan 2026-12-25): every event about a service, service management
    // or the service channel, with or without a target; and an event whose
    // detail names an internal operation has it masked for agents.
    ...(concernsService(a) && { service: true as const }),
    ...(namesInternal(a.detail) && { internalOutput: true as const }),
    marked: true as const,
  });
}

/** Sign-in, sign-out, role switch, token issuance, session/client ending. */
export function auditAuth(a: ControlAudit) {
  return control("auth", a);
}

/** Administrative acts: revocations by an admin, exports, retention. */
export function auditAdmin(a: ControlAudit) {
  return control("admin", a);
}

// Importing this module (from a server entry point) is what turns on
// operation auditing in execute(); see ./port.ts.
installAuditRecorder(auditOperation);

/** Actor for an auth event about a known user acting in the browser. */
export function humanActor(user: { id: string; role: Actor["role"]; principal?: Principal }, sessionId?: string): Actor {
  return { type: "human", userId: user.id, role: user.role, assurance: "verified", sessionId, ...idpOf(user.principal) };
}

export { idpOf } from "@navwebmcp/server";
