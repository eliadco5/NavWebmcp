import { readJsonOrEmpty } from "@/lib/http-limits";
import { NextRequest } from "next/server";
import { registry } from "@/lib/operations";
import { auditAdmin } from "@/lib/audit";
import { requireAdmin, isResponse } from "@/lib/management/guard";
import { issueServiceToken, serviceTokenProblems, claimsForServiceToken } from "@/lib/auth-tokens";

export const dynamic = "force-dynamic";

// POST /api/admin/service-tokens { id, operations, expiresInS? }
// Mints a service token (NavWebMcp 3.9.0): another service calls
// /api/service/call with it, reaching exactly the operations listed (internal
// or public). Admin only, audited; each name must be a registered operation.
export async function POST(req: NextRequest) {
  const admin = await requireAdmin(req, "admin.service_token_issued");
  if (isResponse(admin)) return admin;
  const body = (await readJsonOrEmpty(req)) as { id?: unknown; operations?: unknown; expiresInS?: unknown };
  const problems = serviceTokenProblems(body.id, body.operations);
  if (problems.length === 0) {
    const known = new Set(registry.filter((op) => !op.alwaysOn).map((op) => op.name));
    for (const name of body.operations as string[]) if (!known.has(name)) problems.push(`operations: no operation '${name}'.`);
  }
  if (body.expiresInS !== undefined && (typeof body.expiresInS !== "number" || !Number.isFinite(body.expiresInS))) {
    problems.push("expiresInS: a number of seconds.");
  }
  if (problems.length > 0) {
    return Response.json({ success: false, error: { code: "INVALID_INPUT", message: problems.join(" ") } }, { status: 400 });
  }
  const id = body.id as string;
  const operations = body.operations as string[];
  const token = issueServiceToken(id, operations, body.expiresInS as number | undefined);
  const claims = claimsForServiceToken(token)!;
  await auditAdmin({
    action: "admin.service_token_issued",
    outcome: "success",
    actor: admin.actor,
    ip: admin.info.ip,
    userAgent: admin.info.userAgent,
    target: { type: "service", id },
    detail: { operations: claims.operations, expiresAt: new Date(claims.exp).toISOString() },
  });
  return Response.json({
    success: true,
    data: { token, service: id, operations: claims.operations, expiresAt: new Date(claims.exp).toISOString() },
  });
}
