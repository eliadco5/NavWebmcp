// Approvals on the server's own page (NavWebMcp 3.6.0). Client-safe: this
// module holds the types and an in-memory fallback; a server installs a shared
// store (Redis, say) with installApprovals().
//
// A write whose operation says `approval: "site"` runs for an agent only after
// the signed-in user approved it on this server's page. When such a write asks
// for confirmation, execute() mints its confirmation token as usual and records
// an approval for it here; the record's page is where the user decides. The
// token then runs the write only once its record says "approved".
//
// The page's id is random and says nothing about the user (MCP elicitation,
// "Safe URL Handling"); the page itself checks that the signed-in user is the
// one the approval was made for.
import { sha256Hex } from "./idempotency.js";
import type { ActionOutcome, DeferredCall } from "./deferred.js";

export type ApprovalStatus = "pending" | "approved" | "declined";

export interface ApprovalRecord {
  id: string;
  /** Where the user decides: a path on this server (/approve/<id>). */
  path: string;
  /** sha256 of the confirmation token it approves. */
  tokenHash: string;
  userId: string;
  /** The agent client that asked ("" when none). */
  clientId: string;
  /** Its name, when the client gave one. */
  clientName?: string;
  operation: string;
  /** The preview's summary, shown on the page. */
  summary: string;
  expiresAt: string;
  status: ApprovalStatus;
  decidedAt?: string;
  /** The web session that decided. */
  decidedSession?: string;
  /** 3.8.0: the hash of the arguments it approves (the token's binding). */
  argsHash?: string;
  /** 3.8.0: the call to run once approved, when an agent's call asked for it. */
  call?: DeferredCall;
  /** 3.8.0: how that call ended, once it ran (or that it was declined). */
  outcome?: ActionOutcome;
  /** 3.10.0: who may decide, when it isn't the caller itself (a service's
   *  request: its owner). Without it, only `userId` may. */
  approvers?: string[];
  /** 3.10.0: the service that asked. */
  service?: { id: string };
  /** 3.10.0: the person who decided. */
  decidedBy?: string;
}

export interface NewApproval {
  token: string;
  expiresAt: string;
  userId: string;
  clientId: string;
  clientName?: string;
  operation: string;
  summary: string;
  argsHash?: string;
  call?: DeferredCall;
  approvers?: string[];
  service?: { id: string };
}

export type DecideResult =
  | { ok: true; record: ApprovalRecord }
  | { ok: false; reason: "not_found" | "expired" | "other_user" | "decided"; record?: ApprovalRecord };

/** 3.12.1: a service already has as many requests waiting as it may. */
export class ApprovalQueueFull extends Error {
  constructor(public readonly max: number) {
    super(`This service already has ${max} requests waiting for its owner; wait for some to be decided.`);
    this.name = "ApprovalQueueFull";
  }
}

export interface ApprovalsPort {
  /** 3.12.1: for a service's request identical to one still pending (same
   *  operation and arguments), the pending one (`reused`), which the new token
   *  then also redeems; throws ApprovalQueueFull past a per-service cap. */
  create(input: NewApproval): Promise<ApprovalRecord & { reused?: boolean }>;
  /** The approval for this confirmation token, if one was recorded. */
  forToken(token: string): Promise<ApprovalRecord | null>;
  get(id: string): Promise<ApprovalRecord | null>;
  /** Record the signed-in user's decision, once, before it expires. */
  decide(id: string, by: { userId: string; sessionId?: string }, decision: "approved" | "declined"): Promise<DecideResult>;
  /** 3.8.0: take the right to run the approved call, once (the page's route or the agent's retry). */
  claimRun(id: string): Promise<boolean>;
  /** 3.8.0: store how it ended. */
  setOutcome(id: string, outcome: ActionOutcome): Promise<void>;
  /** 3.10.0: the pending, unexpired approvals this person may decide for
   *  someone else (a service's requests), newest first. */
  listPending(approverId: string): Promise<ApprovalRecord[]>;
}

/** 3.12.1 (security P6): how many requests one service may have waiting. */
export function serviceMaxPending(): number {
  const n = Number(process.env.SERVICE_MAX_PENDING_APPROVALS);
  return Number.isInteger(n) && n > 0 ? n : 20;
}

/** The most requests one approver's list shows (newest first). */
export const MAX_LISTED_APPROVALS = 100;

/** What makes two service requests the same one. */
export const serviceDedupeKey = (input: Pick<NewApproval, "service" | "operation" | "argsHash">) =>
  input.service && input.argsHash ? `${input.service.id}|${input.operation}|${input.argsHash}` : null;

export const tokenHashOf = (token: string) => sha256Hex(`approval:${token}`);

export function newApprovalId(): string {
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

export const approvalPath = (id: string) => `/approve/${id}`;

/** May this person decide it: one of its approvers (3.10.0), else the user it was made for. */
export function mayDecide(rec: Pick<ApprovalRecord, "userId" | "approvers">, userId: string): boolean {
  return rec.approvers ? rec.approvers.includes(userId) : rec.userId === userId;
}

/** The decision rules, shared by every store: the person who may decide, once, in time. */
export function checkDecision(rec: ApprovalRecord | null, by: { userId: string }, now = Date.now()): DecideResult | null {
  if (!rec) return { ok: false, reason: "not_found" };
  if (!mayDecide(rec, by.userId)) return { ok: false, reason: "other_user" };
  if (rec.status !== "pending") return { ok: false, reason: "decided", record: rec };
  if (Date.parse(rec.expiresAt) <= now) return { ok: false, reason: "expired", record: rec };
  return null;
}

declare global {
  // eslint-disable-next-line no-var
  var __approvalsPort: ApprovalsPort | undefined;
  // eslint-disable-next-line no-var
  var __approvalsMemory: { byId: Map<string, ApprovalRecord>; byToken: Map<string, string>; claimed: Set<string> } | undefined;
}

function mem() {
  return (globalThis.__approvalsMemory ??= { byId: new Map(), byToken: new Map(), claimed: new Set() });
}

function sweep(now: number) {
  const m = mem();
  if (m.byId.size < 500) return;
  for (const [id, r] of m.byId) {
    if (Date.parse(r.expiresAt) + 60_000 <= now) {
      m.byId.delete(id);
      m.byToken.delete(r.tokenHash);
      m.claimed.delete(id);
    }
  }
}

/** Per process. Enough for one instance and for tests. */
export const memoryApprovalsPort: ApprovalsPort = {
  async create(input) {
    const now = Date.now();
    sweep(now);
    const dedupe = serviceDedupeKey(input);
    if (dedupe) {
      const live = [...mem().byId.values()].filter((r) =>
        r.service?.id === input.service!.id && r.status === "pending" && Date.parse(r.expiresAt) > now);
      const same = live.find((r) => serviceDedupeKey(r) === dedupe);
      if (same) {
        mem().byToken.set(await tokenHashOf(input.token), same.id);
        return { ...same, reused: true };
      }
      if (live.length >= serviceMaxPending()) throw new ApprovalQueueFull(serviceMaxPending());
    }
    const id = newApprovalId();
    const rec: ApprovalRecord = {
      id, path: approvalPath(id), tokenHash: await tokenHashOf(input.token),
      userId: input.userId, clientId: input.clientId, ...(input.clientName && { clientName: input.clientName }),
      operation: input.operation, summary: input.summary, expiresAt: input.expiresAt, status: "pending",
      ...(input.argsHash && { argsHash: input.argsHash }), ...(input.call && { call: input.call }),
      ...(input.approvers && { approvers: [...input.approvers] }), ...(input.service && { service: { ...input.service } }),
    };
    mem().byId.set(id, rec);
    mem().byToken.set(rec.tokenHash, id);
    return { ...rec };
  },
  async forToken(token) {
    const id = mem().byToken.get(await tokenHashOf(token));
    const rec = id ? mem().byId.get(id) : undefined;
    return rec ? { ...rec } : null;
  },
  async get(id) {
    const rec = mem().byId.get(id);
    return rec ? { ...rec } : null;
  },
  async decide(id, by, decision) {
    const rec = mem().byId.get(id) ?? null;
    const refused = checkDecision(rec, by);
    if (refused) return refused;
    rec!.status = decision;
    rec!.decidedAt = new Date().toISOString();
    rec!.decidedBy = by.userId;
    if (by.sessionId) rec!.decidedSession = by.sessionId;
    return { ok: true, record: { ...rec! } };
  },
  async claimRun(id) {
    const m = mem();
    if (!m.byId.has(id) || m.claimed.has(id)) return false;
    m.claimed.add(id);
    return true;
  },
  async setOutcome(id, outcome) {
    const rec = mem().byId.get(id);
    if (rec) rec.outcome = outcome;
  },
  async listPending(approverId) {
    const now = Date.now();
    return [...mem().byId.values()]
      .filter((r) => r.approvers?.includes(approverId) && r.status === "pending" && Date.parse(r.expiresAt) > now)
      .map((r) => ({ ...r }))
      .reverse()
      .slice(0, MAX_LISTED_APPROVALS);
  },
};

export function installApprovals(port: ApprovalsPort): void {
  globalThis.__approvalsPort = port;
}

export function approvalsPort(): ApprovalsPort {
  return globalThis.__approvalsPort ?? memoryApprovalsPort;
}

/** For tests: forget every in-memory approval. */
export function resetMemoryApprovals(): void {
  globalThis.__approvalsMemory = undefined;
}
