import { NextRequest } from "next/server";
import "@/lib/operations/server"; // populates the registry, internal ops included
import { executeDetailed, serviceContext, fail } from "@navwebmcp/server";
import type { ExecuteStage } from "@navwebmcp/server";
import { authenticateService, serviceMaxCallsPerHour } from "@/lib/services/auth";
import type { ServiceClaims } from "@/lib/auth-tokens";
// 3.10.0: an approved request's outcome goes to the service's webhook.
import "@/lib/services/webhooks";
import { withSharedState } from "@/lib/shared-state";
import { readJsonCapped } from "@/lib/http-limits";
import { withRequestGate } from "@/lib/credits/gate";
// The same ports /api/call installs (a service's calls are audited, keyed and
// emit events like anyone's). Credits aren't: execute() doesn't meter services.
import "@/lib/ui-relay/store";
import "@/lib/audit";
import "@/lib/telemetry";
import "@/lib/management/service";
import "@/lib/idempotency";
import "@/lib/confirmation";
import "@/lib/call-limit";
import "@/lib/events";
import "@/lib/events/webhooks/install";

export const dynamic = "force-dynamic";

// NavWebMcp 3.9.0: service-to-service calls. Another service sends
//   Authorization: Bearer svc.…   (minted by POST /api/admin/service-tokens)
//   { name, params }
// and reaches exactly the operations its token lists, internal ones included,
// never one with a secure field (a payment). A confirmed write it asks for
// (3.10.0) waits for its owner's approval on the site: the answer is
// CONFIRMATION_REQUIRED with an actionId, read at /api/service/actions/<id>
// or delivered to its webhook. It discovers them with the always-on tools
// through this same route.
// Internal operations are never reachable through /api/call, MCP or WebMCP.
// Limits: SERVICE_MAX_INFLIGHT requests at once per service on this instance
// (429), SERVICE_MAX_CALLS_PER_HOUR calls per clock hour (RATE_LIMITED).

const STATUS: Partial<Record<ExecuteStage, number>> = { lookup: 404, rbac: 403, scope: 403, rate: 429 };

export async function POST(req: NextRequest) {
  const auth = await authenticateService(req);
  if (auth instanceof Response) return auth;
  const { claims, bearer } = auth;

  return withRequestGate(
    `s:${claims.id}`,
    "service",
    async () => {
      const body = await readJsonCapped(req);
      if (body instanceof Response) return body;
      return run(req, bearer, claims, body);
    },
    (limit) => Response.json(
      fail("RATE_LIMITED", `Service '${claims.id}' already has ${limit} requests in progress here; wait for one to finish.`, {
        retryable: true, hint: "Retry in 1 s.",
      }),
      { status: 429, headers: { "Retry-After": "1" } }
    )
  );
}

const run = withSharedState(async function run(
  req: NextRequest,
  bearer: string,
  claims: ServiceClaims,
  body: unknown
) {
  const { name, params } = (body ?? {}) as { name?: unknown; params?: unknown };
  const ctx = serviceContext({
    id: claims.id, operations: claims.operations, maxCallsPerHour: serviceMaxCallsPerHour(), ...(claims.owner && { owner: claims.owner }),
  }, bearer, req.headers);
  const { result, stage } = await executeDetailed(
    typeof name === "string" ? name : "",
    params && typeof params === "object" ? (params as Record<string, unknown>) : {},
    ctx
  );
  const status = stage === "idempotency" && !result.success ? 409 : STATUS[stage] ?? 200;
  return Response.json(result, { status, ...(result.success && result.idempotency && { headers: { "Idempotent-Replayed": "true" } }) });
});
