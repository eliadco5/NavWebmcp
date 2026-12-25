// Indirection between the admin.* management operations and the server-side
// management service — same reason as lib/audit/port.ts: the operation
// registry is bundled into the browser, the service needs Redis and
// node:crypto. lib/management/service.ts installs itself here when a server
// entry point imports it (app/api/call/route.ts, lib/adapters/mcp.ts).
import type { Actor, Channel } from "@navwebmcp/server";
import type { AuditEvent } from "@/lib/audit/types";
import type { AuditQuery } from "@/lib/audit/store";
import type { ChainVerification } from "@/lib/audit/chain";
import type { UsageExclude, UsageQuery, UsageSummary } from "@/lib/telemetry/summary";
import type { ClientView, SessionView } from "./sessions";
import type { CreditLedgerView, PolicyChange } from "@/lib/credits/admin";
import type { Override } from "@/lib/credits/ledger";

export interface RevokeInfo {
  ip?: string;
  userAgent?: string;
  /** Surface the revocation came through (the admin UI, or an agent). */
  channel?: Channel;
}

export interface RevokeResult {
  /** False when it was already ended (still reported as success: idempotent). */
  revoked: boolean;
  found: boolean;
  /** 3.12.2: the shared store didn't take it; it isn't in force everywhere. Retry. */
  unavailable?: string;
}

export interface ManagementPort {
  queryAudit(q: AuditQuery): Promise<{ events: AuditEvent[]; nextBeforeSeq?: number }>;
  verifyAudit(fromSeq?: number): Promise<ChainVerification & { durable: boolean }>;
  usageSummary(q: UsageQuery, exclude?: UsageExclude): Promise<UsageSummary>;
  listSessions(filter: { userId?: string }): Promise<SessionView[]>;
  listClients(filter: { userId?: string }): Promise<ClientView[]>;
  revokeSession(sid: string, by: Actor, info?: RevokeInfo): Promise<RevokeResult>;
  revokeClient(clientId: string, by: Actor, info?: RevokeInfo): Promise<RevokeResult>;
  /** Credit ledgers (lib/credits), most recently active first. */
  listCreditLedgers(filter: { kind?: "agent" | "human" }): Promise<CreditLedgerView[]>;
  /** Override one caller's credit policy (or reset it). Audited. */
  setCreditPolicy(target: { kind: "agent" | "human"; id: string }, change: PolicyChange, by: Actor, info?: RevokeInfo): Promise<Override | null>;
}

declare global {
  // eslint-disable-next-line no-var
  var __managementPort: ManagementPort | undefined;
}

export function installManagement(port: ManagementPort): void {
  globalThis.__managementPort = port;
}

export function management(): ManagementPort | undefined {
  return globalThis.__managementPort;
}
