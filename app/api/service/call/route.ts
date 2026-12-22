import { NextRequest } from "next/server";
import "@/lib/operations"; // populates the registry
import { executeDetailed, serviceContext, fail } from "@navwebmcp/server";
import type { ExecuteStage } from "@navwebmcp/server";
import { claimsForServiceToken } from "@/lib/auth-tokens";
import { withSharedState } from "@/lib/shared-state";
import { readJsonCapped } from "@/lib/http-limits";
// The same ports /api/call installs (a service's calls are audited, keyed and
// emit events like anyone's). Credits aren't: execute() doesn't meter services.
import "@/lib/ui-relay/store";
import "@/lib/audit";
import "@/lib/telemetry";
import "@/lib/management/service";
import "@/lib/idempotency";
import "@/lib/confirmation";
import "@/lib/events";
import "@/lib/events/webhooks/install";

export const dynamic = "force-dynamic";

// NavWebMcp 3.9.0: service-to-service calls. Another service sends
//   Authorization: Bearer svc.…   (minted by POST /api/admin/service-tokens)
//   { name, params }
// and reaches exactly the operations its token lists, internal ones included.
// It discovers them with the always-on tools through this same route
// (getCapabilities, explore, search, describe_tool), which list only those.
// Internal operations are never reachable through /api/call, MCP or WebMCP.

const STATUS: Partial<Record<ExecuteStage, number>> = { lookup: 404, rbac: 403, scope: 403, rate: 429 };

function unauthenticated(message: string): Response {
  return Response.json(fail("UNAUTHENTICATED", message), { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="service"' } });
}

export async function POST(req: NextRequest) {
  const header = req.headers.get("authorization") ?? "";
  const bearer = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (!bearer) return unauthenticated("A service token is required.");
  const claims = claimsForServiceToken(bearer);
  if (!claims) return unauthenticated("This service token is not valid, or has expired.");

  const body = await readJsonCapped(req);
  if (body instanceof Response) return body;
  return run(req, bearer, claims, body);
}

const run = withSharedState(async function run(
  req: NextRequest,
  bearer: string,
  claims: { id: string; operations: string[] },
  body: unknown
) {
  const { name, params } = (body ?? {}) as { name?: unknown; params?: unknown };
  const ctx = serviceContext({ id: claims.id, operations: claims.operations }, bearer, req.headers);
  const { result, stage } = await executeDetailed(
    typeof name === "string" ? name : "",
    params && typeof params === "object" ? (params as Record<string, unknown>) : {},
    ctx
  );
  const status = stage === "idempotency" && !result.success ? 409 : STATUS[stage] ?? 200;
  return Response.json(result, { status, ...(result.success && result.idempotency && { headers: { "Idempotent-Replayed": "true" } }) });
});
