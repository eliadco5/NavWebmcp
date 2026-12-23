import { readJsonOrEmpty } from "@/lib/http-limits";
import { NextRequest } from "next/server";
import { registry } from "@/lib/operations/server";
import { needsPerson } from "@navwebmcp/server";
import { auditAdmin } from "@/lib/audit";
import { requireAdmin, isResponse } from "@/lib/management/guard";
import { revokeService } from "@/lib/management/service-tokens";
import {
  issueServiceToken, serviceTokenProblems, claimsForServiceToken, serviceTokensEnabled,
} from "@/lib/auth-tokens";

export const dynamic = "force-dynamic";

const invalid = (message: string) =>
  Response.json({ success: false, error: { code: "INVALID_INPUT", message } }, { status: 400 });

// POST /api/admin/service-tokens { id, operations, expiresInS? }
// Mints a service token (NavWebMcp 3.9.0): another service calls
// /api/service/call with it, reaching exactly the operations listed (internal
// or public). Admin only, audited. Each name must be a registered operation
// that no person needs to complete: nothing with requiresConfirmation (site
// approval included) or a secure field, which a service can never call.
export async function POST(req: NextRequest) {
  const admin = await requireAdmin(req, "admin.service_token_issued");
  if (isResponse(admin)) return admin;
  if (!serviceTokensEnabled()) {
    return Response.json({ success: false, error: { code: "HANDLER_ERROR", message: "Service tokens need AUTH_SECRET set on this server." } }, { status: 503 });
  }
  const body = (await readJsonOrEmpty(req)) as { id?: unknown; operations?: unknown; expiresInS?: unknown };
  const problems = serviceTokenProblems(body.id, body.operations);
  if (problems.length === 0) {
    const byName = new Map(registry.filter((op) => !op.alwaysOn).map((op) => [op.name, op]));
    for (const name of body.operations as string[]) {
      const op = byName.get(name);
      if (!op) problems.push(`operations: no operation '${name}'.`);
      else if (needsPerson(op)) problems.push(`operations: '${name}' needs a person's approval; a service can't call it.`);
    }
  }
  if (body.expiresInS !== undefined && (typeof body.expiresInS !== "number" || !Number.isFinite(body.expiresInS))) {
    problems.push("expiresInS: a number of seconds.");
  }
  if (problems.length > 0) return invalid(problems.join(" "));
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

// DELETE /api/admin/service-tokens { id }
// Revokes every token issued for that service so far, on every instance. A
// token minted afterwards works again.
export async function DELETE(req: NextRequest) {
  const admin = await requireAdmin(req, "admin.service_tokens_revoked");
  if (isResponse(admin)) return admin;
  const { id } = (await readJsonOrEmpty(req)) as { id?: unknown };
  if (serviceTokenProblems(id, ["x"]).length > 0) return invalid("id: the service id.");
  const rec = await revokeService(id as string, admin.user.id);
  await auditAdmin({
    action: "admin.service_tokens_revoked",
    outcome: "success",
    actor: admin.actor,
    ip: admin.info.ip,
    userAgent: admin.info.userAgent,
    target: { type: "service", id: id as string },
    detail: { notBefore: new Date(rec.notBefore).toISOString() },
  });
  return Response.json({ success: true, data: { service: id, revokedBefore: rec.at } });
}
