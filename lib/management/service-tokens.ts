// Service-token revocation (NavWebMcp 3.9.0). Service tokens are stateless
// HMAC strings, so a revocation is a per-service "not before" time in the
// shared management store: every token for that service issued earlier is
// refused, on every instance. A new token minted afterwards works again.
import { getRecordStrict, putRecord } from "./records";

export interface ServiceRevocation {
  /** Tokens issued before this (ms) are refused. */
  notBefore: number;
  /** The admin who revoked it. */
  by: string;
  at: string;
}

export async function revokeService(id: string, by: string, now = Date.now()): Promise<ServiceRevocation> {
  const rec: ServiceRevocation = { notBefore: now, by, at: new Date(now).toISOString() };
  // 3.12.2: stored in Redis when configured, or StoreUnavailable.
  await putRecord("serviceRevocations", id, rec, { durable: true });
  return rec;
}

/** The later of two revocations of one service. */
const newer = (a: ServiceRevocation, b: ServiceRevocation) => (b.notBefore > a.notBefore ? b : a);

/** True when this token was issued before its service was last revoked. */
export async function serviceTokenRevoked(claims: { id: string; iat: number }): Promise<boolean> {
  // 3.12.2: with Redis configured and unreadable, StoreUnavailable.
  // Scan 2026-12-27 (S3): a remembered revocation refuses the tokens it
  // covers throughout an outage; one it would let through, only for 30 s.
  const refuses = (r: ServiceRevocation) => claims.iat <= r.notBefore;
  const rec = await getRecordStrict<ServiceRevocation>("serviceRevocations", claims.id, { graceMs: 30_000, refuses, newer });
  return rec !== null && refuses(rec);
}

/** 3.12.3: when the service was last revoked (ms), or null. StoreUnavailable when unreadable. */
export async function serviceRevokedAt(id: string): Promise<number | null> {
  // Scan 2026-12-27 (S3): the time itself lets things through (a webhook, a
  // deferred run): from memory only within 30 s of the last read.
  const rec = await getRecordStrict<ServiceRevocation>("serviceRevocations", id, { graceMs: 30_000, refuses: () => false, newer });
  return rec ? rec.notBefore : null;
}
