// Service-token revocation (NavWebMcp 3.9.0). Service tokens are stateless
// HMAC strings, so a revocation is a per-service "not before" time in the
// shared management store: every token for that service issued earlier is
// refused, on every instance. A new token minted afterwards works again.
import { getRecord, putRecord } from "./records";

export interface ServiceRevocation {
  /** Tokens issued before this (ms) are refused. */
  notBefore: number;
  /** The admin who revoked it. */
  by: string;
  at: string;
}

export async function revokeService(id: string, by: string, now = Date.now()): Promise<ServiceRevocation> {
  const rec: ServiceRevocation = { notBefore: now, by, at: new Date(now).toISOString() };
  await putRecord("serviceRevocations", id, rec);
  return rec;
}

/** True when this token was issued before its service was last revoked. */
export async function serviceTokenRevoked(claims: { id: string; iat: number }): Promise<boolean> {
  const rec = await getRecord<ServiceRevocation>("serviceRevocations", claims.id);
  return rec !== null && claims.iat <= rec.notBefore;
}
