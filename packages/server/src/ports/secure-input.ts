// Secure input on the server's own page (NavWebMcp 3.8.0). Client-safe: this
// module holds the types and an in-memory fallback; a server installs a shared
// store (Redis, say) with installSecureInput().
//
// Some input must never pass through the client or the model: a card number,
// a wallet's payment token. An operation marks such a field `secure` in its
// `asks`. Left out, execute() opens a secure-input session here and answers
// INPUT_REQUIRED with the session's page (/pay/<id>) and an opaque reference.
// The signed-in user enters the details on that page; the page's route
// tokenizes them (a PaymentsPort) and completes the session with the result
// only: a gateway token, the brand and the last four digits. The agent re-calls
// with the reference; execute() redeems it, once, for the same user, client,
// operation and arguments, and the handler gets the resolved value in its place.
//
// Like approvals, the page's id is random and says nothing about the user, and
// the page checks that the signed-in user is the one the session was made for.
import { sha256Hex } from "./idempotency.js";
import type { ActionOutcome, DeferredCall } from "./deferred.js";

/** What a payment page hands the operation: never the card itself. */
export interface SecurePaymentMethod {
  kind: "payment";
  /** The gateway's reusable reference for this method (pm_…), for charge(). */
  token: string;
  /** Which gateway minted it ("simulated", "stripe"). */
  gateway: string;
  /** "visa", "mastercard", "amex", … ("unknown" when the gateway doesn't say). */
  brand: string;
  last4: string;
  /** Set when the user paid with a wallet rather than typing a card. */
  wallet?: "google_pay" | "apple_pay" | "browser";
}

export type SecureValue = SecurePaymentMethod;

export type SecureInputStatus = "pending" | "completed" | "cancelled" | "used";

export interface SecureInputRecord {
  id: string;
  /** Where the user enters it: a path on this server (/pay/<id>). */
  path: string;
  /** sha256 of the reference the agent holds. */
  refHash: string;
  userId: string;
  /** The agent client that asked ("" when none). */
  clientId: string;
  clientName?: string;
  operation: string;
  /** The input field it fills. */
  field: string;
  /** sha256 of the call's other arguments: the reference fills only this call. */
  bindingHash: string;
  kind: "payment";
  /** What the user is paying, worked out by the server (never by the agent). */
  amount: number;
  currency: string;
  description: string;
  expiresAt: string;
  status: SecureInputStatus;
  completedAt?: string;
  /** The web session that completed it. */
  completedSession?: string;
  /** Set once completed. Never shown to the agent. */
  value?: SecureValue;
  /** The call to run once the user has entered it (3.8.0). */
  call?: DeferredCall;
  /** How that call ended, or that the user cancelled. */
  outcome?: ActionOutcome;
}

export interface NewSecureInput {
  userId: string;
  clientId: string;
  clientName?: string;
  operation: string;
  field: string;
  bindingHash: string;
  kind: "payment";
  amount: number;
  currency: string;
  description: string;
  expiresAt: string;
  call?: DeferredCall;
}

export type SessionRefusal = "not_found" | "expired" | "other_user" | "done";

export type CompleteResult =
  | { ok: true; record: SecureInputRecord }
  | { ok: false; reason: SessionRefusal; record?: SecureInputRecord };

/** Who redeems a reference, and for which call. */
export interface RedeemBinding {
  userId: string;
  clientId: string;
  operation: string;
  field: string;
  bindingHash: string;
}

export type RedeemResult =
  | { ok: true; value: SecureValue; record: SecureInputRecord }
  | { ok: false; reason: "not_found" | "mismatch" | "expired" | "pending" | "cancelled" | "used"; record?: SecureInputRecord };

export interface SecureInputPort {
  /** Open a session: its record and the reference to give the agent. */
  create(input: NewSecureInput): Promise<{ record: SecureInputRecord; ref: string }>;
  get(id: string): Promise<SecureInputRecord | null>;
  forRef(ref: string): Promise<SecureInputRecord | null>;
  /** The signed-in user entered the details: once, before it expires. */
  complete(id: string, by: { userId: string; sessionId?: string }, value: SecureValue): Promise<CompleteResult>;
  /** The signed-in user chose not to. */
  cancel(id: string, by: { userId: string; sessionId?: string }): Promise<CompleteResult>;
  /** Use the value, once, for exactly the call it was made for. */
  redeem(ref: string, binding: RedeemBinding): Promise<RedeemResult>;
  /** The same, by the session's id: for the page's route running the call itself. */
  redeemById(id: string, binding: RedeemBinding): Promise<RedeemResult>;
  /** Store how the call ended (or that the user cancelled). */
  setOutcome(id: string, outcome: ActionOutcome): Promise<void>;
}

/** The reference's shape: what a secure field accepts, and nothing else. */
export const SECURE_REF_PATTERN = /^sec_[0-9a-f]{32}$/;

export const refHashOf = (ref: string) => sha256Hex(`secure-input:${ref}`);

function randomHex(bytes: number): string {
  const b = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

export const newSecureInputId = () => randomHex(16);
export const newSecureRef = () => `sec_${randomHex(16)}`;
export const secureInputPath = (id: string) => `/pay/${id}`;

/** How long a session lives (SECURE_INPUT_TTL_SECONDS, default 10 min). */
export function secureInputTtlMs(): number {
  const n = Number(typeof process !== "undefined" ? process.env?.SECURE_INPUT_TTL_SECONDS : undefined);
  return (Number.isFinite(n) && n > 0 ? n : 600) * 1000;
}

/** The page's rules, shared by every store: the user it was made for, once, in time. */
export function checkSession(rec: SecureInputRecord | null, by: { userId: string }, now = Date.now()): CompleteResult | null {
  if (!rec) return { ok: false, reason: "not_found" };
  if (rec.userId !== by.userId) return { ok: false, reason: "other_user" };
  if (rec.status !== "pending") return { ok: false, reason: "done", record: rec };
  if (Date.parse(rec.expiresAt) <= now) return { ok: false, reason: "expired", record: rec };
  return null;
}

/** The redeem rules, shared by every store. Null: may be used now. */
export function checkRedeem(rec: SecureInputRecord | null, b: RedeemBinding, now = Date.now()): RedeemResult | null {
  if (!rec) return { ok: false, reason: "not_found" };
  if (rec.userId !== b.userId || rec.clientId !== b.clientId || rec.operation !== b.operation || rec.field !== b.field || rec.bindingHash !== b.bindingHash) {
    return { ok: false, reason: "mismatch" };
  }
  if (rec.status === "used") return { ok: false, reason: "used", record: rec };
  // 3.12.1 (security P6): settled already (the server ran it and it stopped
  // early, say): used up, and a retry gets that outcome, never a new charge.
  if (rec.outcome && rec.outcome.status !== "cancelled") return { ok: false, reason: "used", record: rec };
  if (rec.status === "cancelled") return { ok: false, reason: "cancelled", record: rec };
  if (Date.parse(rec.expiresAt) <= now) return { ok: false, reason: "expired", record: rec };
  if (rec.status !== "completed" || !rec.value) return { ok: false, reason: "pending", record: rec };
  return null;
}

/** A record for the page or a log: everything but the value's gateway token. */
export function publicRecord(rec: SecureInputRecord): Omit<SecureInputRecord, "value"> & { value?: Omit<SecureValue, "token"> } {
  const { value, ...rest } = rec;
  if (!value) return rest;
  const { token: _t, ...shown } = value;
  return { ...rest, value: shown };
}

export async function buildRecord(input: NewSecureInput, id: string, ref: string): Promise<SecureInputRecord> {
  return {
    id, path: secureInputPath(id), refHash: await refHashOf(ref),
    userId: input.userId, clientId: input.clientId, ...(input.clientName && { clientName: input.clientName }),
    operation: input.operation, field: input.field, bindingHash: input.bindingHash,
    kind: input.kind, amount: input.amount, currency: input.currency, description: input.description,
    expiresAt: input.expiresAt, status: "pending",
    ...(input.call && { call: input.call }),
  };
}

declare global {
  // eslint-disable-next-line no-var
  var __secureInputPort: SecureInputPort | undefined;
  // eslint-disable-next-line no-var
  var __secureInputMemory: { byId: Map<string, SecureInputRecord>; byRef: Map<string, string> } | undefined;
}

function mem() {
  return (globalThis.__secureInputMemory ??= { byId: new Map(), byRef: new Map() });
}

function sweep(now: number) {
  const m = mem();
  if (m.byId.size < 500) return;
  for (const [id, r] of m.byId) {
    if (Date.parse(r.expiresAt) + 60_000 <= now) {
      m.byId.delete(id);
      m.byRef.delete(r.refHash);
    }
  }
}

const copy = (r: SecureInputRecord): SecureInputRecord => ({ ...r, ...(r.value && { value: { ...r.value } }) });

/** Per process. Enough for one instance and for tests. */
export const memorySecureInputPort: SecureInputPort = {
  async create(input) {
    sweep(Date.now());
    const id = newSecureInputId();
    const ref = newSecureRef();
    const rec = await buildRecord(input, id, ref);
    mem().byId.set(id, rec);
    mem().byRef.set(rec.refHash, id);
    return { record: copy(rec), ref };
  },
  async get(id) {
    const rec = mem().byId.get(id);
    return rec ? copy(rec) : null;
  },
  async forRef(ref) {
    const id = mem().byRef.get(await refHashOf(ref));
    const rec = id ? mem().byId.get(id) : undefined;
    return rec ? copy(rec) : null;
  },
  async complete(id, by, value) {
    const rec = mem().byId.get(id) ?? null;
    const refused = checkSession(rec, by);
    if (refused) return refused;
    rec!.status = "completed";
    rec!.value = { ...value };
    rec!.completedAt = new Date().toISOString();
    if (by.sessionId) rec!.completedSession = by.sessionId;
    return { ok: true, record: copy(rec!) };
  },
  async cancel(id, by) {
    const rec = mem().byId.get(id) ?? null;
    const refused = checkSession(rec, by);
    if (refused) return refused;
    rec!.status = "cancelled";
    rec!.completedAt = new Date().toISOString();
    if (by.sessionId) rec!.completedSession = by.sessionId;
    return { ok: true, record: copy(rec!) };
  },
  async redeem(ref, binding) {
    const id = mem().byRef.get(await refHashOf(ref));
    return id ? this.redeemById(id, binding) : { ok: false, reason: "not_found" };
  },
  async setOutcome(id, outcome) {
    const rec = mem().byId.get(id);
    if (rec) rec.outcome = outcome;
  },
  async redeemById(id, binding) {
    const rec = mem().byId.get(id) ?? null;
    const refused = checkRedeem(rec, binding);
    if (refused) return refused;
    rec!.status = "used";
    const value = { ...rec!.value! };
    // Used once: the value is no longer kept.
    delete rec!.value;
    return { ok: true, value, record: copy(rec!) };
  },
};

export function installSecureInput(port: SecureInputPort): void {
  globalThis.__secureInputPort = port;
}

export function secureInputPort(): SecureInputPort {
  return globalThis.__secureInputPort ?? memorySecureInputPort;
}

/** For tests: forget every in-memory session. */
export function resetMemorySecureInput(): void {
  globalThis.__secureInputMemory = undefined;
}
