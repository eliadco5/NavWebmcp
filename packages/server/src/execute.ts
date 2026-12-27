import { jsonSize } from "./bounded.js";
import { fail, invalidInput } from "./result.js";
import { inputObject, checkOutput } from "./schema.js";
import { sharedStateDegraded } from "./ports/degraded.js";
import type { Result } from "./result.js";
import { logCall } from "./ports/call-log.js";
import { auditRecorder } from "./ports/audit.js";
import { telemetryObserver } from "./ports/telemetry.js";
import { credits as creditsPort, type CallOutcome } from "./ports/credits.js";
import { bytesOf } from "./credits-cost.js";
import type { CreditInfo } from "./result.js";
import { getOpByName, invalidateOpCache, registry } from "./registry.js";
import { applyPage, checkFields, openCursor, takePageRequest, type OpenedCursor, type PageRequest } from "./paging.js";
import { acceptsDryRun, type Actor, type CallMeta, type Channel, type Operation, type OperationContext } from "./types.js";
import type { ActionPreview, ConfirmationInfo } from "./result.js";
import {
  CONFIRMATION_TOKEN_FIELD, DRY_RUN_FIELD, checkConfirmationToken, confirmationTokenRequired, mintConfirmationToken,
  redeemConfirmationToken, serviceApprovalTtlMs, siteConfirmationTtlMs,
  type ApprovedBy, type ConfirmationBinding,
} from "./ports/confirmation.js";
import { approvalsPort, type ApprovalRecord, ApprovalQueueFull } from "./ports/approvals.js";
import {
  IDEMPOTENCY_KEY_FIELD, canonicalArgs, idempotencyPendingTtlMs, idempotencyStore, idempotencyTtlMs,
  isIdempotentOp, scopeKey, sha256Hex, type IdempotencyRecord,
} from "./ports/idempotency.js";
import { captureEvents } from "./ports/events.js";
import { accessOf, canAccess, hiddenFrom, needsPerson, principalRefusal, scopeRefusal, serviceRefusal, type Access } from "./scope.js";
import { roles } from "./roles.js";
import type { ServiceIdentity } from "./access.js";
import { REASON_FIELD, hasInjectedReason, reasonOf } from "./reason.js";
import { CALL_WINDOW_MS, callCounter, callWindow } from "./ports/call-limit.js";
import { OFFERS_SHOWN_FIELD, deferredCallOf, gatherInput, invalidSecure, missingAsks, missingOffers, resolveSecureFields, secureFields } from "./asks.js";
import { SECURE_REF_PATTERN, secureInputPort } from "./ports/secure-input.js";
import { announceAction, storedResult, waitForOutcome, type ActionKind, type DeferredCall } from "./ports/deferred.js";

/** Store and announce how a page-backed action ended (3.8.0). Never throws. */
function actionSettler(kind: ActionKind, a: { id: string; userId: string; clientId: string }, operation: string) {
  return async (r: Result<unknown>) => {
    const outcome = { status: r.success ? "succeeded" as const : "failed" as const, at: new Date().toISOString(), result: storedResult(r) };
    try {
      await (kind === "payment" ? secureInputPort().setOutcome(a.id, outcome) : approvalsPort().setOutcome(a.id, outcome));
    } catch (err) {
      console.warn("[deferred] could not store an outcome:", err);
    }
    await announceAction({ ...a, kind, operation }, outcome);
  };
}

/** The call's input for the logs, with every secure field's value hidden (3.8.0). */
function scrubSecure(op: Parameters<typeof secureFields>[0] | undefined, args: Record<string, unknown>, depth = 0): Record<string, unknown> {
  if (!op || !args || typeof args !== "object") return args;
  // 3.13.1 (security P10): an operation that carries others' arguments (invoke,
  // single or batch, nested) has each target's secure fields scrubbed too.
  if ((op as { dispatchesOps?: boolean }).dispatchesOps && depth < 8) {
    const out: Record<string, unknown> = { ...args };
    const of = (n: unknown) => (typeof n === "string" ? getOpByName().get(n) : undefined);
    if (typeof args.name === "string" && args.args && typeof args.args === "object") {
      out.args = scrubSecure(of(args.name), args.args as Record<string, unknown>, depth + 1);
    }
    if (Array.isArray(args.calls)) {
      out.calls = args.calls.map((c) => {
        const call = c as { name?: unknown; args?: unknown };
        return call && typeof call === "object" && call.args && typeof call.args === "object"
          ? { ...call, args: scrubSecure(of(call.name), call.args as Record<string, unknown>, depth + 1) }
          : c;
      });
    }
    return out;
  }
  const fields = secureFields(op as Parameters<typeof secureFields>[0]);
  if (fields.length === 0) return args;
  const out = { ...args };
  for (const f of fields) if (out[f] !== undefined) out[f] = "[SECURE]";
  return out;
}

/**
 * The single execution path for every operation call, whatever surface it came
 * through: POST /api/call (UI clicks and the in-page WebMCP agent), MCP tool
 * calls, and nested calls made by invoke and the composites. It does lookup →
 * RBAC → input validation → handler → output check, and records exactly one
 * audit entry per call — denials and validation failures included — carrying
 * who acted (human / agent / system), on whose behalf, through which channel,
 * and how the call relates to the request that caused it.
 */

// Since protocol 2.0.0 every surface uses the same error codes (UNKNOWN_TOOL,
// INVALID_INPUT). Before, /api/call and MCP said NOT_FOUND / INVALID_INPUT while
// invoke and composites said UNKNOWN_TOOL / INVALID_ARGS for the same conditions.

export { getOpByName, invalidateOpCache };

/** Actor for a context nobody labelled — tests, scripts, the benchmarks. */
function defaultActor(ctx: OperationContext): Actor {
  return { type: "system", userId: ctx.userId, role: ctx.role, assurance: "asserted" };
}

/** Build the request-level meta a surface attaches to its context. */
export function requestMeta(channel: Channel, headers?: Headers): CallMeta {
  const forwarded = headers?.get("x-forwarded-for");
  return {
    requestId: headers?.get("x-request-id") || crypto.randomUUID(),
    channel,
    ip: forwarded ? forwarded.split(",")[0].trim() : headers?.get("x-real-ip") ?? undefined,
    userAgent: headers?.get("user-agent") ?? undefined,
  };
}

/** The context for a call from another service (3.9.0), once the host has
 *  verified its service token. Its actor is "system", accountable as
 *  `service:<id>`; it holds the lowest role only because a context needs one:
 *  what it may call is its identity's list, not a role. `meta`: the surface's
 *  own request meta (3.11.0: a service over MCP keeps channel "mcp"). */
export function serviceContext(service: ServiceIdentity, token: string, headers?: Headers, meta?: CallMeta): OperationContext {
  const userId = `service:${service.id}`;
  const role = roles()[0];
  return {
    userId, role, token, service,
    actor: { type: "system", userId, role, assurance: "verified", service: { id: service.id } },
    meta: meta ?? requestMeta("service", headers),
  };
}

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length];
}

/** Up to 3 operation names the caller can see that look like `name`:
 *  case-insensitive substring matches first, then small edit distances. Never
 *  names an op the caller's role or token scope excludes, so it can't leak
 *  what exists. */
export function suggestOpNames(name: string, access: Access): string[] {
  const needle = name.toLowerCase();
  if (!needle) return [];
  const scored: { name: string; score: number }[] = [];
  for (const op of registry) {
    if (!canAccess(access, op)) continue;
    const hay = op.name.toLowerCase();
    const substring = hay.includes(needle) || needle.includes(hay);
    const dist = editDistance(needle, hay);
    if (substring || dist <= Math.max(2, Math.floor(needle.length / 3))) {
      scored.push({ name: op.name, score: substring ? -1 : dist });
    }
  }
  return scored.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name)).slice(0, 3).map((s) => s.name);
}

/** Give every failure the full ProtocolError shape (retryable, default hint) and
 *  the ids that find it in the audit trail. Handlers build errors with fail(),
 *  but a hand-written literal may lack fields. An id already present wins: it is
 *  a nested call's (invoke relaying a failed op), which points at the specific call. */
function normaliseFailure(result: Result<unknown>, meta: CallMeta): Result<unknown> {
  if (result.success) return result;
  const { code, message, ...extra } = result.error;
  const normalised = fail(code, message, {
    ...extra,
    requestId: extra.requestId ?? meta.requestId,
    callId: extra.callId ?? meta.callId,
  });
  return result.credits ? { ...normalised, credits: result.credits } : normalised;
}

/** Codes whose meaning the caller still acts on (wait, retry, split the
 *  request), kept when an internal step's error is masked. */
const KEEP_WHEN_MASKED = new Set(["FORBIDDEN", "HANDLER_TIMEOUT", "IDEMPOTENCY_IN_PROGRESS", "RATE_LIMITED", "FANOUT_LIMIT"]);

/** The in-page agent (WebMCP): it may only redeem tokens the page's dialog
 *  asked the person about, so it is never handed one it could replay itself. */
function pageAgent(actor: Actor, meta: CallMeta): boolean {
  return meta.channel === "webmcp" && actor.type === "agent";
}

/** The identifier-like words in every key and string of `v` (iterative, each
 *  value visited once: linear in what the caller sent, whatever its shape). */
function wordsIn(v: unknown): Set<string> {
  const out = new Set<string>();
  const add = (s: string) => { for (const w of s.match(/[A-Za-z0-9_]+/g) ?? []) out.add(w); };
  const seen = new Set<object>();
  const stack: unknown[] = [v];
  while (stack.length) {
    const x = stack.pop();
    if (typeof x === "string") add(x);
    else if (x && typeof x === "object" && !seen.has(x)) {
      seen.add(x);
      try {
        for (const [k, y] of Object.entries(x)) { add(k); stack.push(y); }
      } catch { /* a value that can't be read gives nothing */ }
    }
  }
  return out;
}

/** 3.9.0: a failure going back to a caller that names an internal op hidden
 *  from it (a composite relaying its internal step's error, say) becomes a
 *  plain HANDLER_ERROR: no message, details, hint or suggestions of the step.
 *  Names the caller gave itself (the operation, or one in its arguments, as
 *  with invoke) aren't news to it: an error about those passes unchanged, so
 *  a hidden name answers exactly like a made-up one. */
function maskInternal(result: Result<unknown>, access: Access, self: string, args: Record<string, unknown>): Result<unknown> {
  if (result.success) return result;
  // 3.13.2 (scan 2026-12-25): every word the caller wrote, in any key or
  // string at any depth (no truncated preview, which could miss a name).
  const given = wordsIn(args);
  const names = registry
    .filter((o) => o.name !== self && hiddenFrom(access, o) && !given.has(o.name))
    .map((o) => o.name);
  if (names.length === 0) return result;
  const e = result.error;
  const text = [e.message, e.hint, ...(e.details ?? []).map((d) => `${d.path} ${d.message}`), ...(e.suggestions ?? [])].join("\n");
  const re = new RegExp(`\\b(?:${names.map((n) => n.replace(/[^A-Za-z0-9_]/g, "")).join("|")})\\b`);
  if (!re.test(text)) return result;
  const keep = KEEP_WHEN_MASKED.has(e.code);
  const masked = fail(keep ? e.code : "HANDLER_ERROR", `A step inside '${self}' failed (${e.code}).`, {
    ...(keep && { retryable: e.retryable }),
    ...(e.requestId && { requestId: e.requestId }),
    ...(e.callId && { callId: e.callId }),
  });
  return result.credits ? { ...masked, credits: result.credits } : masked;
}

/** Where a call stopped. Lets a surface map gate failures to its own status
 *  codes (HTTP 404/403/429) without confusing them with a handler's own errors. */
export type ExecuteStage =
  | "credits" | "fanout" | "lookup" | "rbac" | "scope" | "rate" | "input" | "idempotency" | "confirmation" | "handler";

/** Fan-out limits for one request (invoke batches, composites, invoke inside invoke). */
/** What an operation name can look like: an identifier of at most 128 characters. */
const OP_NAME_SHAPE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** The name a call with an impossible one is handled under (3.11.3). */
export const INVALID_OP_NAME = "invalid_operation_name";

export const FANOUT = {
  /** Deepest nesting allowed: invoke(0) → invoke(1) → book(2) → createReservation(3). */
  maxDepth: 3,
  /** Most operations one top-level call may run underneath it. */
  maxNested: 200,
  /** 3.11.3: the most result data (JSON bytes) the calls under one top-level
   *  call may produce together; past it, the rest are refused with FANOUT_LIMIT. */
  maxResultBytes: 4 * 1024 * 1024,
};

/** Default handler deadline (ms); OP_DEADLINE_MS overrides, op.deadlineMs per op. */
function defaultDeadlineMs(): number {
  const n = Number(typeof process !== "undefined" ? process.env?.OP_DEADLINE_MS : undefined);
  return Number.isFinite(n) && n > 0 ? n : 15_000;
}

class DeadlineExceeded extends Error {}

function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DeadlineExceeded()), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export interface ExecuteDetail {
  result: Result<unknown>;
  stage: ExecuteStage;
  /** Credit state after a metered top-level call — always, for surfaces that
   *  carry it out of band (MCP _meta, HTTP headers). The Result itself only
   *  carries it when there's a hint. */
  credits?: CreditInfo;
}

export async function execute(
  name: string,
  args: Record<string, unknown>,
  ctx: OperationContext
): Promise<Result<unknown>> {
  return (await executeDetailed(name, args, ctx)).result;
}

export async function executeDetailed(
  name: string,
  args: Record<string, unknown>,
  ctx: OperationContext
): Promise<ExecuteDetail> {
  // 3.11.3: a name no operation could have (too long, or not an identifier) is
  // looked up, suggested from, audited and counted as this fixed label instead,
  // so whatever a caller sends, what this call does and records stays small.
  if (typeof name !== "string" || !OP_NAME_SHAPE.test(name)) name = INVALID_OP_NAME;
  const started = performance.now();
  const startedAt = Date.now();
  const actor = ctx.actor ?? defaultActor(ctx);
  const parentMeta = ctx.meta ?? requestMeta("internal");
  // A context that already has a callId is the parent's: we're nested.
  const nested = parentMeta.callId !== undefined;
  const meta: CallMeta = {
    ...parentMeta,
    callId: crypto.randomUUID(),
    parentCallId: parentMeta.callId,
    depth: nested ? (parentMeta.depth ?? 0) + 1 : 0,
    // One counter object per top-level call, shared by everything under it.
    fanout: nested ? parentMeta.fanout ?? { count: 0 } : { count: 0 },
    // Per call, never inherited from the parent (set below for keyed writes).
    idempotencyKey: undefined,
    idempotencyReplayed: undefined,
    childKeySeq: new Map(),
    approvedBy: undefined,
    dryRun: undefined,
    dispatches: undefined,
    uses: undefined,
    reason: undefined,
  };
  const callCtx: OperationContext = { ...ctx, actor, meta };
  // 3.9.0: what this caller sees. A call whose result goes back to the caller
  // (top level, or dispatched for it by invoke) never names an internal op it
  // can't reach; a composite's own nested calls get their results raw.
  const callerAccess = accessOf({ ...ctx, role: actor.role });
  const toCaller = !nested || parentMeta.dispatches === true;

  const op = getOpByName().get(name);
  // 3.9.0: a nested call may reach an internal op only when the operation
  // running it declares it in `uses`; every other call sees only what its
  // caller's access does (invoke, or an op dispatching by a caller's name).
  const declared = nested && (parentMeta.uses?.includes(name) ?? false);
  const hidden = op !== undefined && !declared && hiddenFrom(callerAccess, op);
  let settleCredits: ((o: CallOutcome) => Promise<(CreditInfo & { hinted: boolean }) | null>) | undefined;
  // 3.8.0: the page-backed action this call runs under (a redeemed payment, a
  // claimed site approval): its outcome is stored and announced once it ends.
  let settleAction: ((r: Result<unknown>) => Promise<void>) | undefined;

  const finish = async (stage: ExecuteStage, raw: Result<unknown>, creditsOut?: CreditInfo) => {
    const result0 = normaliseFailure(raw, meta);
    if (settleAction) {
      const s = settleAction;
      settleAction = undefined;
      await s(result0);
    }
    let result = result0;
    let credits = creditsOut;
    if (settleCredits) {
      const info = await settleCredits({
        durationMs: performance.now() - started,
        responseBytes: bytesOf(result0),
        nestedOps: meta.fanout?.count ?? 0,
        replayed: meta.idempotencyReplayed === true,
      });
      if (info) {
        const { hinted, ...rest } = info;
        credits = rest;
        // Piggyback only when the caller should change what it's doing.
        if (hinted) result = { ...result0, credits: rest };
      }
    }
    const call = {
      operation: name,
      // 3.8.0: a secure field's value (a ref, or a secret pasted by mistake)
      // never reaches the activity feed, the audit trail or telemetry.
      input: scrubSecure(op, args),
      success: result.success,
      output: result.success ? result.data : result.error,
      actor,
      meta,
      errorCode: result.success ? undefined : result.error.code,
      durationMs: Math.round((performance.now() - started) * 100) / 100,
      // Only a call that reached the internal op: one that was refused as an
      // unknown name (hidden from its caller) is recorded exactly as one.
      ...(op?.visibility === "internal" && !hidden && { internal: true as const }),
      ...(op?.permission === "write" && !hidden && { write: true as const }),
      // 3.13.0 (security P9): what an agent's view of the trail decides on,
      // from the registry and the caller's identity, never from text.
      ...(!result.success && !hidden && op?.uses?.some((u) => getOpByName().get(u)?.visibility === "internal") && { internalOutput: true as const }),
      ...((ctx.service || meta.channel === "service") && { service: true as const }),
    };
    // Activity feed (the host's, if installed: ports/call-log.ts).
    logCall(call);
    // Audit trail (ports/audit.ts). Awaited so the event is stored before the
    // caller sees the result; the recorder never throws.
    // Usage metrics + OTLP alongside it; best-effort, also never throws.
    await Promise.all([
      // A hidden op's lookup is recorded exactly as an unknown name's (no op).
      auditRecorder()?.({ ...call, op: hidden ? undefined : op }),
      // 3.9.0: an internal op's runs are counted as "internal:<name>", so a view
      // for agents can leave them out without leaving out a caller's attempts
      // at the same name (counted under that name, as for any unknown one).
      telemetryObserver()?.({
        ...call,
        ...(call.internal && { operation: `internal:${name}` }),
        permission: hidden ? undefined : op?.permission, startedAt, credits: credits?.charged,
      }),
    ]);
    // The audit trail keeps the raw error; the caller gets it masked.
    if (toCaller && !result.success) result = maskInternal(result, callerAccess, name, args);
    return { result, stage, credits };
  };

  // Fan-out cap: one request can't grow without bound through invoke batches
  // nested inside invoke batches. Checked before anything else for nested calls.
  if (nested) {
    const fanout = meta.fanout!;
    fanout.count += 1;
    if ((meta.depth ?? 0) > FANOUT.maxDepth) {
      return finish("fanout", fail("FANOUT_LIMIT", `Calls may nest at most ${FANOUT.maxDepth} levels deep; '${name}' was not run. Flatten the request into one invoke batch.`));
    }
    if (fanout.count > FANOUT.maxNested) {
      return finish("fanout", fail("FANOUT_LIMIT", `One request may run at most ${FANOUT.maxNested} operations; '${name}' was not run. Split the work into several requests.`));
    }
    if ((fanout.bytes ?? 0) > FANOUT.maxResultBytes) {
      return finish("fanout", fail("FANOUT_LIMIT", `This request's results already exceed ${FANOUT.maxResultBytes} bytes; '${name}' was not run. Ask for less per request (paging, fields), or split the work.`));
    }
  }


  // Credits: only the top-level call pays, before anything runs, so a
  // composite can never run out halfway through its writes.
  // 3.9.0: another service's calls aren't metered (credits pace agents).
  const meter = nested || ctx.service ? undefined : creditsPort();
  if (meter) {
    // An op hidden from this caller is admitted (and charged) as an unknown name.
    const admission = await meter.admit({ operation: name, op: hidden ? undefined : op, args, actor, meta });
    if (!admission.admitted) {
      const c = admission.credits;
      return finish("credits", { ...fail("INSUFFICIENT_CREDITS", c.hint ?? "Out of credits; retry later."), credits: c }, c);
    }
    settleCredits = admission.finish;
  }

  // Everything after admission is inside the try, so whatever throws, finish()
  // runs and the credits reserved above are always settled.
  const deadlineMs = op?.deadlineMs ?? defaultDeadlineMs();
  // This call's idempotency claim, while it is open.
  let idem: { scope: string; token: string } | undefined;
  try {
    // 3.9.0: an internal op the caller can't reach answers exactly as a
    // missing name, so nothing tells it the op exists.
    if (!op || hidden) {
      return finish("lookup", fail("UNKNOWN_TOOL", `No operation named '${name}'.`, { suggestions: suggestOpNames(name, callerAccess) }));
    }
    // RBAC: the role, plus the principal's per-operation grants and denies (2.11.0).
    // 3.9.0: for a service, its list (or the running composite's `uses`), and
    // never an op only a person can complete; a user's role applies as ever.
    const denied = ctx.service
      ? serviceRefusal(ctx.service, op, ctx.service.operations.includes(name) || declared, { nested })
      : principalRefusal(accessOf({ ...ctx, role: actor.role, scope: undefined }), op);
    if (denied) {
      return finish("rbac", fail("FORBIDDEN", denied, ctx.service
        ? { hint: needsPerson(op)
            ? "Only a person can approve this. Don't retry from a service."
            : "This service token doesn't list it. Don't retry; use a token that does." }
        : undefined));
    }
    // 2.10.0: the agent token's scope, after the role (it can only narrow it).
    // Nested calls inherit ctx.scope, so invoke and composites are held to it too.
    const outOfScope = scopeRefusal(ctx.scope, op);
    if (outOfScope) {
      return finish("scope", fail("FORBIDDEN", outOfScope.message, {
        details: [outOfScope],
        hint: "This agent token doesn't allow it. Don't retry; tell the user, who can connect a token whose scope does.",
      }));
    }
    const maxPerHour = ctx.scope?.limits?.maxCallsPerHour;
    if (maxPerHour !== undefined && !nested) {
      const w = callWindow(Date.now());
      const count = await callCounter().hit(`c:${actor.agent?.clientId ?? actor.userId}`, w.start, CALL_WINDOW_MS);
      if (count > maxPerHour) {
        const mins = Math.max(1, Math.ceil(w.resetMs / 60_000));
        return finish("rate", fail("RATE_LIMITED", `This agent token allows ${maxPerHour} calls per hour; the limit resets in ${mins} min.`, {
          details: [{ path: "scope.limits.maxCallsPerHour", message: `At most ${maxPerHour} calls per clock hour.` }],
          hint: `Wait ${mins} min, then retry. Batch work with invoke({ calls }) to make fewer calls.`,
        }));
      }
    }
    // 3.9.0: another service's own hourly limit, set by the host.
    const svcMax = ctx.service?.maxCallsPerHour;
    if (svcMax !== undefined && !nested) {
      const w = callWindow(Date.now());
      const count = await callCounter().hit(`s:${ctx.service!.id}`, w.start, CALL_WINDOW_MS);
      if (count > svcMax) {
        const mins = Math.max(1, Math.ceil(w.resetMs / 60_000));
        return finish("rate", fail("RATE_LIMITED", `Service '${ctx.service!.id}' may make ${svcMax} calls per hour; the limit resets in ${mins} min.`, {
          hint: `Wait ${mins} min, then retry. Batch work with invoke({ calls }) to make fewer calls.`,
        }));
      }
    }
    // 3.8.0: a secure field takes only a server-issued ref. Anything else (a
    // card number an agent was told, say) is refused before validation, with
    // a code of its own and without echoing the value.
    for (const f of secureFields(op)) {
      const v = (args as Record<string, unknown>)?.[f];
      if (v !== undefined && !(typeof v === "string" && SECURE_REF_PATTERN.test(v))) return finish("input", invalidSecure(f));
    }
    const parsed = inputObject(op.inputSchema).safeParse(args);
    if (!parsed.success) {
      const bad = invalidInput(parsed.error.issues);
      bad.error.hint = `Call describe_tool({ name: "${name}" }) for the exact input schema, fix the fields in details, then retry once.`;
      return finish("input", bad);
    }
    let data = parsed.data as Record<string, unknown>;

    // 3.3.0: an asked-for field left out. Answer with the questions (and the
    // choices, from the operation's own reads) instead of running: no
    // handler, no idempotency claim, no confirmation token.
    // 3.7.0: optional fields the server offers an agent's caller once, in the
    // same round as the questions when there are any. Only the agent's own
    // calls (top level, or dispatched for it by invoke), never a composite's,
    // and never the server finishing a call the user already saw (3.8.0).
    meta.dispatches = op.dispatchesOps === true || undefined;
    meta.uses = op.uses?.length ? op.uses : undefined;
    const ownCall = (!nested || parentMeta.dispatches === true) && !meta.deferred;
    const offered = ownCall ? missingOffers(op, data, actor) : [];
    // 3.8.0: a dryRun opens no secure page: it never needs the secret. The
    // page's route finishing a payment fills that field itself.
    const previewOnly = acceptsDryRun(op) && data[DRY_RUN_FIELD] === true;
    const secure = secureFields(op);
    const filledByPage = meta.deferred?.kind === "payment" && meta.deferred.field ? meta.deferred.field : undefined;
    const missing = missingAsks(op, data).filter((f) => !(previewOnly && secure.includes(f)) && f !== filledByPage);
    if (missing.length > 0 || offered.length > 0) {
      return finish("input", await withDeadline(gatherInput(op, data, missing, callCtx, offered), deadlineMs));
    }

    // 2.6.0 control fields: they steer execute() and never reach the handler.
    const dryRun = acceptsDryRun(op) && data[DRY_RUN_FIELD] === true;
    const presentedToken = op.requiresConfirmation ? data[CONFIRMATION_TOKEN_FIELD] : undefined;
    if (DRY_RUN_FIELD in data || CONFIRMATION_TOKEN_FIELD in data || OFFERS_SHOWN_FIELD in data) {
      data = { ...data };
      delete data[DRY_RUN_FIELD];
      delete data[CONFIRMATION_TOKEN_FIELD];
      delete data[OFFERS_SHOWN_FIELD];
    }
    // 2.10.0 audit reason: recorded for the call; the injected field never
    // reaches the handler (an op's own `reason` input does). A write inside a
    // composite without its own reason is recorded with the composite's.
    meta.reason = acceptsDryRun(op) ? reasonOf(data) ?? (nested ? parentMeta.reason : undefined) : undefined;
    if (hasInjectedReason(op) && REASON_FIELD in data) {
      data = { ...data };
      delete data[REASON_FIELD];
    }
    // 2.7.0 paging fields: the handler returns the full list, paged below.
    let page: PageRequest | undefined;
    let opened: OpenedCursor | undefined;
    const cursorBinding = () => ({ userId: actor.userId, clientId: actor.agent?.clientId ?? "", operation: op.name, args: data });
    if (op.listInfo) {
      ({ args: data, page } = takePageRequest(data));
      // Checked before the handler runs: a bad cursor or field name costs nothing.
      const badFields = checkFields(op.listInfo, page.fields);
      if (badFields) return finish("input", badFields);
      if (page.cursor !== undefined) {
        const c = await openCursor(page.cursor, cursorBinding());
        if ("success" in c) return finish("input", c);
        opened = c;
      }
    }

    // dryRun: the gates above ran, credits were admitted at read cost; now the
    // preview, never the handler, and no idempotency claim.
    if (dryRun) {
      meta.dryRun = true;
      const args = { ...data };
      delete args[IDEMPOTENCY_KEY_FIELD];
      const preview = await withDeadline(previewOf(op, args, callCtx), deadlineMs);
      if (!preview.success) return finish("handler", preview);
      // 3.12.1: a service's dry run queues nothing for its owner (its token
      // never runs anything anyway): a plain token, no approval request.
      const confirmation = op.requiresConfirmation
        ? ctx.service
          ? await mintConfirmationToken(await bindingFor(op.name, args, actor))
          : await mintFor(op, args, actor, preview.data.summary, meta.channel, ctx.service)
        : undefined;
      // 3.13.2 (scan 2026-12-25): the in-page agent never gets a usable token
      // from a dry run: only the page's own dialog, for a direct call, does.
      if (confirmation && pageAgent(actor, meta)) delete (confirmation as { token?: string }).token;
      return finish("handler", { success: true, data: { dryRun: true, preview: preview.data, ...(confirmation && { confirmation }) } });
    }

    // Shared state unreadable (Redis configured but not answering): a write
    // here would land only in this instance's memory and vanish for everyone
    // else, so refuse it, retryable, instead. Reads still run, on local state.
    if (op.permission === "write" && !op.runsInPage && sharedStateDegraded()) {
      return finish("handler", fail("HANDLER_ERROR", "The data store isn't reachable right now, so nothing was changed.", {
        retryable: true,
        hint: "Retry in a few seconds; the call had no effect.",
      }));
    }

    // Idempotency (2.1.0): a keyed write runs at most once per (user, op, key).
    if (isIdempotentOp(op)) {
      const own = data[IDEMPOTENCY_KEY_FIELD];
      if (own !== undefined) {
        data = { ...data };
        delete data[IDEMPOTENCY_KEY_FIELD];
      }
      // Computed before any await, so sibling calls get their ordinals in call order.
      const key = typeof own === "string" ? own : derivedChildKey(parentMeta, name, nested);
      if (key !== undefined) {
        meta.idempotencyKey = key;
        const scope = await scopeKey(actor.userId, name, key);
        const argsHash = await sha256Hex(canonicalArgs(data));
        const claim = await idempotencyStore().claim(scope, argsHash, idempotencyPendingTtlMs());
        if (!claim.claimed) return finish("idempotency", answerFromRecord(claim.record, argsHash, name, key, meta));
        idem = { scope, token: claim.token };
      }
    }

    // Confirmation (2.6.0). After the idempotency claim, so a keyed retry of a
    // call that already ran replays without asking again (nothing runs twice).
    if (op.requiresConfirmation) {
      const gate = await confirmationGate(op, data, presentedToken, actor, meta, callCtx, deadlineMs);
      if (!gate.approved) {
        if (idem) {
          await settleIdempotency(idem, null);
          idem = undefined;
        }
        return finish("confirmation", gate.result);
      }
      meta.approvedBy = gate.approvedBy;
      if (gate.action) settleAction = actionSettler("approval", gate.action, op.name);
      // The handler's own `confirm` check stays as a second guard; satisfy it.
      if ("confirm" in op.inputSchema) data = { ...data, confirm: true };
    }

    // 3.8.0: secure fields, last before the handler: the ref is redeemed (once)
    // for the value the user entered on the site, which only the handler sees.
    if (secure.length > 0) {
      const resolved = await resolveSecureFields(op, data, callCtx);
      if (!resolved.ok) {
        if (idem) {
          await settleIdempotency(idem, null);
          idem = undefined;
        }
        return finish("input", resolved.result);
      }
      data = resolved.data;
      meta.approvedBy ??= "user-site";
      const page = resolved.used.find((r) => r.call);
      if (page) settleAction = actionSettler("payment", { id: page.id, userId: page.userId, clientId: page.clientId }, op.name);
    }

    // 2.9.0 events: what a write emits once it succeeded (the installed event sources).
    const emit = op.permission === "write" ? captureEvents(op.name, data, callCtx) : undefined;
    const run = op.handler(data, callCtx) as Promise<Result<unknown>>;
    let result: Result<unknown>;
    try {
      result = await withDeadline(run, deadlineMs);
    } catch (err) {
      if (err instanceof DeadlineExceeded && idem) {
        // The write may still land. Keep the key pending until the handler
        // really finishes, then store its outcome: a retry with the same key
        // gets IDEMPOTENCY_IN_PROGRESS meanwhile and the real result after.
        const claimed = idem;
        idem = undefined;
        void run.then((r) => settleIdempotency(claimed, r), () => settleIdempotency(claimed, null));
      }
      throw err;
    }
    if (result.success) checkOutput(op.name, op.listInfo?.strictOutput ?? op.outputSchema, result.data, op.openOutput);
    if (result.success && emit) await emit(result.data);
    if (idem) {
      await settleIdempotency(idem, result);
      idem = undefined;
    }
    if (result.success && op.listInfo && page) {
      result = await applyPage(op.listInfo, result.data as Record<string, unknown>, page, cursorBinding(), opened);
      if (!result.success) return finish("input", result);
    }
    // 3.11.3: what the calls under one request produce, together, is bounded.
    if (nested && result.success) {
      const fanout = meta.fanout!;
      fanout.bytes = (fanout.bytes ?? 0) + jsonSize(result.data, FANOUT.maxResultBytes + 1);
      // Calls run in parallel all start before any finishes: one that ends past
      // the budget is dropped too, so what the request holds stays bounded.
      // 3.13.2 (scan 2026-12-25): never a write's. It has taken effect, so it
      // is recorded, and answered, as done; the calls after it are refused.
      if (fanout.bytes > FANOUT.maxResultBytes && (op.permission !== "write" || op.dispatchesOps)) {
        return finish("fanout", fail("FANOUT_LIMIT", `This request's results exceed ${FANOUT.maxResultBytes} bytes; the result of '${name}' was dropped. Ask for less per request (paging, fields), or split the work.`));
      }
    }
    return finish("handler", result);
  } catch (err) {
    if (idem) await settleIdempotency(idem, null);
    const keyed = meta.idempotencyKey !== undefined;
    if (err instanceof DeadlineExceeded) {
      // The handler may still finish in the background; the caller is told it
      // didn't complete in time, and the time is charged either way.
      return finish("handler", keyed
        ? fail("HANDLER_TIMEOUT", `'${name}' did not finish within ${Math.round(deadlineMs / 1000)} s and may still finish. Its outcome is kept under your idempotencyKey.`, {
            retryable: true,
            hint: "Resend the same call with the same idempotencyKey in a few seconds: you get its outcome, and it never writes twice.",
          })
        : fail("HANDLER_TIMEOUT", `'${name}' did not finish within ${Math.round(deadlineMs / 1000)} s. Check whether it took effect before retrying.`));
    }
    return finish("handler", keyed
      ? fail("HANDLER_ERROR", String(err), { hint: "Unexpected server failure; nothing was stored under your idempotencyKey. Retry once with the same key and arguments." })
      // Scan 2026-12-27 self-review: an error that says it is safe to retry
      // (a host that refused a wait outside its lock) keeps saying so.
      : (err as { retryable?: unknown } | null)?.retryable === true
      ? fail("HANDLER_ERROR", (err as Error).message, { retryable: true })
      : fail("HANDLER_ERROR", String(err)));
  }
}

/** A nested write under a keyed call gets a key derived from its parent's, so a
 *  retried composite (book → createReservation) is idempotent end to end. The
 *  ordinal tells apart two writes of the same op inside one parent call. */
function derivedChildKey(parentMeta: CallMeta, name: string, nested: boolean): string | undefined {
  if (!nested || parentMeta.idempotencyKey === undefined || !parentMeta.childKeySeq) return undefined;
  const n = (parentMeta.childKeySeq.get(name) ?? 0) + 1;
  parentMeta.childKeySeq.set(name, n);
  return `${parentMeta.idempotencyKey}/${name}#${n}`;
}

/** The key is already taken: replay, conflict, or still running. */
function answerFromRecord(
  record: IdempotencyRecord,
  argsHash: string,
  name: string,
  key: string,
  meta: CallMeta
): Result<unknown> {
  if (record.argsHash !== argsHash) {
    return fail("IDEMPOTENCY_CONFLICT", `idempotencyKey '${key}' was already used for '${name}' with different arguments; nothing was run.`, {
      details: [{ path: IDEMPOTENCY_KEY_FIELD, message: "Already used with different arguments" }],
    });
  }
  if (record.state !== "done" || !record.result) {
    return fail("IDEMPOTENCY_IN_PROGRESS", `A call to '${name}' with idempotencyKey '${key}' is still running; nothing new was run.`);
  }
  meta.idempotencyReplayed = true;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { credits: _c, idempotency: _i, ...stored } = record.result as Result<unknown> & { idempotency?: unknown };
  return { ...stored, idempotency: { key, replayed: true } } as Result<unknown>;
}

/** Store a success under the claim; release it on anything else, so a retry
 *  (after fixing the input, say) runs again. Never throws. */
async function settleIdempotency(claim: { scope: string; token: string }, result: Result<unknown> | null): Promise<void> {
  try {
    const store = idempotencyStore();
    if (result?.success) {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { credits: _c, ...stored } = result;
      await store.complete(claim.scope, claim.token, stored, idempotencyTtlMs());
    } else {
      await store.release(claim.scope, claim.token);
    }
  } catch (err) {
    console.warn("[idempotency] could not settle a claim:", err);
  }
}

// ── Confirmation and previews (NavWebMcp 2.6.0) ──────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyOp = Operation<any, any>;

/** The arguments a token is bound to: everything but `confirm` itself (and the
 *  control fields, already stripped), so confirm: true vs a token is the same call. */
async function bindingFor(operation: string, args: Record<string, unknown>, actor: Actor): Promise<ConfirmationBinding> {
  const bound = { ...args };
  delete bound.confirm;
  delete bound[IDEMPOTENCY_KEY_FIELD];
  return {
    userId: actor.userId,
    clientId: actor.agent?.clientId ?? "",
    operation,
    argsHash: await sha256Hex(canonicalArgs(bound)),
  };
}

/** A token for one call, and for a site-approved write (3.6.0) its approval
 *  record and page. A person on this site (the UI, the in-page agent's dialog)
 *  needs no page: they are already here. */
async function mintFor(op: AnyOp, args: Record<string, unknown>, actor: Actor, summary: string, channel?: Channel, service?: ServiceIdentity) {
  return mintWithBinding(op, await bindingFor(op.name, args, actor), actor, summary, channel, undefined, service);
}

/** 3.10.0: the next step for a service whose write waits for its owner. */
const SERVICE_HINT = "Its owner approves or declines it on the site. Don't re-send it in a loop: poll GET /api/service/actions/<confirmation.actionId> every few minutes, or wait for this service's webhook. Re-sending the same call with confirmationToken: confirmation.token also returns the outcome once there is one, and never runs it twice.";

/** The next step for a write the user approves on the site (3.6.0). */
const SITE_HINT = "Give the user confirmation.approvalUrl and the summary. With confirmation.actionId the server runs it once they approve and sends an action.completed event: wait for it. Otherwise, once they say they approved it, re-call with the same arguments plus confirmationToken: confirmation.token.";

function needsSite(op: AnyOp, channel: Channel | undefined, service?: ServiceIdentity): boolean {
  // 3.10.0: another service never approves its own write: always on the site,
  // by the person its identity names. 3.11.0: by its identity, whatever the
  // surface (a service over MCP is on the mcp channel).
  if (service || channel === "service") return true;
  // 3.12.1 (security P6): only a person's own clicks in the site's UI are exempt.
  // An in-page agent (webmcp) is an agent: the server can't see whether the
  // page's dialog was shown, so a site-approved write waits for the person's
  // decision on the site, as on MCP.
  return op.approval === "site" && channel !== "ui";
}

async function mintWithBinding(
  op: AnyOp, binding: ConfirmationBinding, actor: Actor, summary: string, channel?: Channel, call?: DeferredCall, service?: ServiceIdentity,
): Promise<{ token: string; expiresAt: string; approvalUrl?: string; actionId?: string }> {
  if (!needsSite(op, channel, service)) return mintConfirmationToken(binding);
  // 3.10.0: a service's request waits for its owner, who may not be looking.
  const minted = await mintConfirmationToken(binding, service ? serviceApprovalTtlMs() : siteConfirmationTtlMs());
  // 3.12.1 (security P6): a service's identical request still pending is
  // returned again instead of queueing another (and a full queue is refused).
  const rec = await approvalsPort().create({
    token: minted.token, expiresAt: minted.expiresAt, userId: actor.userId, clientId: binding.clientId,
    ...(service ? { clientName: `Service ${service.id}` } : actor.agent?.name && { clientName: actor.agent.name }),
    operation: op.name, summary,
    argsHash: binding.argsHash,
    // 3.8.0: with the call, the server runs it itself once the user approves.
    ...(call && { call }),
    // 3.10.0: who decides a service's request: its owner, not the (service) caller.
    ...(service?.owner && { approvers: [service.owner], service: { id: service.id } }),
  });
  if (rec.reused) return { token: minted.token, expiresAt: rec.expiresAt, approvalUrl: rec.path, ...(call && { actionId: rec.id }) };
  return { ...minted, approvalUrl: rec.path, ...(call && { actionId: rec.id }) };
}

/** The op's own preview, or a generic one naming the arguments. */
async function previewOf(op: AnyOp, args: Record<string, unknown>, ctx: OperationContext): Promise<Result<ActionPreview>> {
  if (op.preview) return op.preview(args, ctx);
  const shown = { ...args };
  delete shown.confirm;
  const list = Object.entries(shown).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(", ");
  return { success: true, data: { summary: `${op.title}${list ? ` (${list})` : ""}.`, data: { operation: op.name, arguments: shown } } };
}

type Gate =
  | { approved: true; approvedBy: ApprovedBy; action?: { id: string; userId: string; clientId: string } }
  | { approved: false; result: Result<unknown> };

/**
 * Decide whether a destructive call may run, in this order:
 *   1. a token the user approved through MCP elicitation (meta.elicitedTokens)
 *   2. a confirmationToken passed with the call: valid → run; anything else →
 *      CONFIRMATION_STALE with a fresh preview and token
 *   3. confirm: true: a person in the UI always; anyone else only when the
 *      server opts out with REQUIRE_CONFIRMATION_TOKEN=false (3.0.0)
 *   4. otherwise CONFIRMATION_REQUIRED with the preview and a token
 * If the preview itself fails (NOT_FOUND, say), that failure is the answer.
 */
async function confirmationGate(
  op: AnyOp,
  data: Record<string, unknown>,
  presentedToken: unknown,
  actor: Actor,
  meta: CallMeta,
  ctx: OperationContext,
  deadlineMs: number
): Promise<Gate> {
  const binding = await bindingFor(op.name, data, actor);
  const site = needsSite(op, meta.channel, ctx.service);
  const elicited = meta.elicitation;
  const denied = (): Gate => ({ approved: false, result: fail("CONFIRMATION_DENIED", `The user declined: nothing was done (${op.name}).`) });

  // 3.6.0: a token the user was sent to approve on this server's page. Its
  // record decides: approved runs once, declined ends it, pending asks again
  // with the same token and page.
  const bySite = async (t: string): Promise<Gate | null> => {
    const rec = await approvalsPort().forToken(t);
    if (!rec) return null;
    if (rec.status === "declined") return denied();
    if (rec.status === "approved") {
      // 3.8.0: a recorded call runs once, here or from the page's route:
      // whoever claims it. The other gets that run's outcome. 3.12.2 (security
      // P7): every approved record is claimed, with a recorded call or not (a
      // dry run's approval), so it runs once even if the token's own one-use
      // check can't be made; a claim the store can't confirm runs nothing.
      if (!(await approvalsPort().claimRun(rec.id))) {
        return rec.call ? ranElsewhere(rec) : { approved: false, result: fail("CONFIRMATION_STALE",
          `This approval was already used; nothing was done (${op.name}). Call it again without the token for a new approval.`) };
      }
      const redeemed = await redeemConfirmationToken(t, binding);
      if (redeemed === "unavailable") return storeDown();
      if (redeemed !== "ok") return null;
      return { approved: true, approvedBy: "user-site", ...(rec.call && { action: { id: rec.id, userId: rec.userId, clientId: rec.clientId } }) };
    }
    return pendingOnSite(t, rec);
  };
  // 3.12.2 (security P7): the shared one-use store didn't confirm a first use.
  const storeDown = (): Gate => ({ approved: false, result: fail("HANDLER_ERROR",
    `Couldn't confirm this token hasn't been used (the shared store didn't answer); nothing was done (${op.name}).`,
    { retryable: true, hint: "Retry the same call, with the same confirmationToken, in a few seconds." }) });
  const ranElsewhere = async (rec: ApprovalRecord): Promise<Gate> => {
    const outcome = rec.outcome ?? (await waitForOutcome(async () => (await approvalsPort().get(rec.id))?.outcome, { nested: (meta.depth ?? 0) > 0 }));
    if (outcome?.result) {
      // Nothing ran again: audited and charged as a replay.
      meta.idempotencyReplayed = true;
      return { approved: false, result: outcome.result };
    }
    return { approved: false, result: fail("IDEMPOTENCY_IN_PROGRESS", `The approved ${op.name} is running; nothing new was run.`, {
      hint: "Wait for the action.completed event, or re-send the same call in a few seconds for its outcome.",
    }) };
  };

  // 3.8.0: the page's route running the call the user just approved (claimed
  // there). Only the call it was recorded for: same operation, caller and arguments.
  if (meta.deferred?.kind === "approval") {
    const rec = await approvalsPort().get(meta.deferred.id);
    if (rec && rec.status === "approved" && rec.call && rec.operation === op.name && rec.userId === actor.userId
      && rec.clientId === binding.clientId && rec.argsHash === binding.argsHash) {
      return { approved: true, approvedBy: "user-site", action: { id: rec.id, userId: rec.userId, clientId: rec.clientId } };
    }
  }
  const pendingOnSite = async (t: string, rec: ApprovalRecord): Promise<Gate> => {
    const preview = await withDeadline(previewOf(op, data, ctx), deadlineMs);
    if (!preview.success) return { approved: false, result: preview };
    const confirmation: ConfirmationInfo = { preview: preview.data, token: t, expiresAt: rec.expiresAt, approvalUrl: rec.path, ...(rec.call && { actionId: rec.id }) };
    return { approved: false, result: fail("CONFIRMATION_REQUIRED", ctx.service
      ? `Not decided yet: its owner approves or declines it on the site. ${preview.data.summary}`
      : `Not approved on the site yet. Ask the user to open the approval page and approve: ${preview.data.summary}`, { confirmation, hint: ctx.service ? SERVICE_HINT : SITE_HINT }) };
  };

  for (const t of elicited?.siteTokens ?? []) {
    if ((await checkConfirmationToken(t, binding)) !== "ok") continue;
    if (elicited!.siteDeclined?.includes(t)) return denied();
    const decided = await bySite(t);
    if (decided) return decided;
  }

  // A site-approved write takes no answer given through the client.
  for (const t of site ? [] : elicited?.tokens ?? []) {
    if (elicited!.approved) {
      if ((await redeemConfirmationToken(t, binding)) === "ok") return { approved: true, approvedBy: "user-elicitation" };
    } else if ((await checkConfirmationToken(t, binding)) === "ok") {
      return { approved: false, result: fail("CONFIRMATION_DENIED", `The user declined: nothing was done (${op.name}).`) };
    }
  }

  const ask = async (code: "CONFIRMATION_REQUIRED" | "CONFIRMATION_STALE", why: string): Promise<Gate> => {
    const preview = await withDeadline(previewOf(op, data, ctx), deadlineMs);
    if (!preview.success) return { approved: false, result: preview };
    const call = deferredCallOf(op.name, {
      ...data,
      ...(meta.idempotencyKey !== undefined && { [IDEMPOTENCY_KEY_FIELD]: meta.idempotencyKey }),
      ...(hasInjectedReason(op) && meta.reason !== undefined && { [REASON_FIELD]: meta.reason }),
    }, ctx);
    let minted;
    try {
      minted = await mintWithBinding(op, binding, actor, preview.data.summary, meta.channel, call, ctx.service);
    } catch (err) {
      if (err instanceof ApprovalQueueFull) return { approved: false, result: fail("RATE_LIMITED", err.message, { retryable: true }) };
      throw err;
    }
    const confirmation: ConfirmationInfo = { preview: preview.data, ...minted };
    // 3.13.2 (scan 2026-12-25): the server decides, not the route's scrubbing.
    // An in-page agent's call below the top level (inside invoke, at any depth)
    // gets no token: the page asks the person only for a direct call.
    if (pageAgent(actor, meta) && (meta.depth ?? 0) > 0) delete (confirmation as { token?: string }).token;
    const where = ctx.service
      ? ` Its owner approves it on the site, at approvalUrl; the server then runs it. Poll GET /api/service/actions/${confirmation.actionId ?? "<actionId>"} (or re-call with the confirmationToken), or wait for this service's webhook.`
      : confirmation.actionId
      ? ` The user approves it on the site, at approvalUrl; the server then runs it and sends an action.completed event (actionId ${confirmation.actionId}). Without events, send the confirmationToken once they have.`
      : confirmation.approvalUrl ? " The user approves it on the site, at approvalUrl; then send the confirmationToken." : "";
    return { approved: false, result: fail(code, `${why} ${preview.data.summary}${where}`, { confirmation, ...(confirmation.approvalUrl && { hint: ctx.service ? SERVICE_HINT : SITE_HINT }) }) };
  };

  if (typeof presentedToken === "string" && site) {
    const check = await checkConfirmationToken(presentedToken, binding);
    if (check === "ok") {
      const decided = await bySite(presentedToken);
      if (decided) return decided;
      return ask("CONFIRMATION_STALE", "This write needs the user's approval on the site, and this token has none. Nothing was done. Needs approval:");
    }
  }

  if (typeof presentedToken === "string") {
    const check = await redeemConfirmationToken(presentedToken, binding);
    if (check === "ok") return { approved: true, approvedBy: "confirmation-token" };
    if (check === "unavailable") return storeDown();
    const why = {
      mismatch: "The arguments changed since this token was issued.",
      expired: "This confirmationToken has expired.",
      used: "This confirmationToken was already used.",
      invalid: "This confirmationToken is not valid for this call.",
    }[check];
    return ask("CONFIRMATION_STALE", `${why} Nothing was done. Needs approval again:`);
  }

  if (data.confirm === true) {
    if (actor.type === "human") return { approved: true, approvedBy: "human" };
    // A site-approved write is never approved by the agent's say-so.
    if (!confirmationTokenRequired() && !site) return { approved: true, approvedBy: "asserted" };
    return ask("CONFIRMATION_REQUIRED", "This server requires a confirmationToken; confirm: true alone is not accepted. Needs approval:");
  }
  return ask("CONFIRMATION_REQUIRED", "Nothing was done yet. Needs the user's approval:");
}
