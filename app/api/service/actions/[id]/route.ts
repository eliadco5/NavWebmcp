import "@/lib/operations/server";
import { fail } from "@navwebmcp/server";
import { serverApprovalsPort } from "@/lib/approvals/store";
import { authenticateService } from "@/lib/services/auth";
import { withRequestGate } from "@/lib/credits/gate";
// The approvals store's own installer, as on every server entry point.
import "@/lib/confirmation";

export const dynamic = "force-dynamic";

// GET /api/service/actions/<actionId> (NavWebMcp 3.10.0), with the service's
// bearer token: where a confirmed write the service asked for stands, without
// re-sending it. The actionId is CONFIRMATION_REQUIRED's confirmation.actionId.
//   { actionId, operation, status: pending | approved | declined | expired,
//     decidedAt?, outcome?: { status, at, result? } }
// Only the service that asked sees it; anyone else gets 404, as for an id
// that doesn't exist.
const notFound = () => Response.json(fail("NOT_FOUND", "No such action for this service."), { status: 404 });

export async function GET(req: Request, route: { params: Promise<{ id: string }> }): Promise<Response> {
  const auth = await authenticateService(req);
  if (auth instanceof Response) return auth;
  const { claims } = auth;
  const { id } = await route.params;
  return withRequestGate(`s:${claims.id}`, "service", async () => {
    const rec = await serverApprovalsPort.get(id);
    if (!rec || rec.service?.id !== claims.id) return notFound();
    const expired = rec.status === "pending" && Date.parse(rec.expiresAt) <= Date.now();
    return Response.json({
      success: true,
      data: {
        actionId: rec.id,
        operation: rec.operation,
        status: expired ? "expired" : rec.status,
        expiresAt: rec.expiresAt,
        ...(rec.decidedAt && { decidedAt: rec.decidedAt }),
        ...(rec.outcome && { outcome: rec.outcome }),
      },
    });
  }, (limit) => Response.json(fail("RATE_LIMITED", `Service '${claims.id}' already has ${limit} requests in progress here.`, { retryable: true }), { status: 429, headers: { "Retry-After": "1" } }));
}
