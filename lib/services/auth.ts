// Who is calling on the service routes (NavWebMcp 3.9.0, 3.10.0). Server-only.
// A `svc.` bearer token, verified (signature, audience, expiry) and checked
// against the service's revocation; anything else is a 401.
import { fail } from "@navwebmcp/server";
import { claimsForServiceToken, inspectRejectedToken, type ServiceClaims } from "@/lib/auth-tokens";
import { auditTokenRejection } from "@/lib/audit/refusals";
import { requestInfo } from "@/lib/management/auth";
import { serviceTokenRevoked } from "@/lib/management/service-tokens";
import { StoreUnavailable } from "@/lib/management/records";

export function unauthenticated(message: string): Response {
  return Response.json(fail("UNAUTHENTICATED", message), { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="service"' } });
}

/** The verified claims and the bearer token, or the 401 to send back. */
export async function authenticateService(req: Request): Promise<{ claims: ServiceClaims; bearer: string } | Response> {
  const header = req.headers.get("authorization") ?? "";
  const bearer = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (!bearer) return unauthenticated("A service token is required.");
  const claims = claimsForServiceToken(bearer);
  if (!claims) {
    // 3.13.1 (security P10): on the record, bounded per source; never the token.
    await auditTokenRejection({ surface: "service", rejection: inspectRejectedToken(bearer), ...requestInfo(req.headers) });
    return unauthenticated("This service token is not valid, or has expired.");
  }
  let revoked: boolean;
  try {
    revoked = await serviceTokenRevoked(claims);
  } catch (err) {
    // 3.12.2 (security P7): its revocation can't be read: refused for now, retryable.
    if (err instanceof StoreUnavailable) return Response.json(fail("UNAUTHENTICATED", err.message, { retryable: true }), { status: 503, headers: { "Retry-After": "5" } });
    throw err;
  }
  if (revoked) {
    await auditTokenRejection({ surface: "service", rejection: { kind: "service", reason: "revoked", serviceId: claims.id }, ...requestInfo(req.headers) });
    return unauthenticated("This service token was revoked.");
  }
  return { claims, bearer };
}

/** SERVICE_MAX_CALLS_PER_HOUR (default 6000). */
export function serviceMaxCallsPerHour(): number {
  const n = Number(process.env.SERVICE_MAX_CALLS_PER_HOUR);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 6000;
}
