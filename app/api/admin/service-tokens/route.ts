import { readJsonOrEmpty } from "@/lib/http-limits";
import { NextRequest } from "next/server";
import { auditAdmin } from "@/lib/audit";
import { serviceGrantProblems } from "@/lib/services/grant";
import { requireAdmin, isResponse } from "@/lib/management/guard";
import { revokeService } from "@/lib/management/service-tokens";
import { StoreUnavailable, unavailableResponse } from "@/lib/management/records";
import { applyWebhookChoice, removeServiceWebhook, webhookSummary, webhookUrlProblem } from "@/lib/services/webhooks";
import { removeSubscriptionsOf } from "@/lib/events/webhooks/store";
import {
  issueServiceToken, serviceTokenProblems, claimsForServiceToken, serviceTokensEnabled,
} from "@/lib/auth-tokens";

export const dynamic = "force-dynamic";

const invalid = (message: string) =>
  Response.json({ success: false, error: { code: "INVALID_INPUT", message } }, { status: 400 });

// POST /api/admin/service-tokens { id, operations, expiresInS?, owner?, webhook?: { url } }
// Mints a service token (NavWebMcp 3.9.0): another service calls
// /api/service/call with it, reaching exactly the operations listed (internal
// or public). Admin only, audited. Each name must be a registered operation,
// and none may have a secure field (a payment), which a service never calls.
//
// 3.10.0: a listed confirmed write (requiresConfirmation, site approval
// included) is one the service may ask for; its `owner`, an admin (by default
// the one minting), approves or declines each request on the site. With
// `webhook.url`, each decided request's outcome is POSTed there, signed with
// the `webhookSecret` returned here once; minting again replaces it.
export async function POST(req: NextRequest) {
  const admin = await requireAdmin(req, "admin.service_token_issued");
  if (isResponse(admin)) return admin;
  if (!serviceTokensEnabled()) {
    return Response.json({ success: false, error: { code: "HANDLER_ERROR", message: "Service tokens need AUTH_SECRET set on this server." } }, { status: 503 });
  }
  const body = (await readJsonOrEmpty(req)) as { id?: unknown; operations?: unknown; expiresInS?: unknown; owner?: unknown; webhook?: unknown; keepWebhook?: unknown };
  const owner = body.owner === undefined ? admin.user.id : body.owner;
  const problems = serviceGrantProblems(body.id, body.operations, owner, admin.user);
  // 3.11.4: delegating what the admin is denied is a denial, on the record.
  if (problems.some((x) => x.includes("not permitted for you"))) {
    await auditAdmin({ action: "admin.service_token_issued", outcome: "denied", errorCode: "FORBIDDEN", actor: admin.actor, ...admin.info, detail: { operations: body.operations } });
  }
  if (body.expiresInS !== undefined && (typeof body.expiresInS !== "number" || !Number.isFinite(body.expiresInS))) {
    problems.push("expiresInS: a number of seconds.");
  }
  const webhook = body.webhook as { url?: unknown } | undefined;
  if (webhook !== undefined) {
    const p = typeof webhook === "object" && webhook !== null ? webhookUrlProblem(webhook.url) : "webhook: { url }.";
    if (p) problems.push(p);
  }
  if (problems.length > 0) return invalid(problems.join(" "));
  const id = body.id as string;
  const operations = body.operations as string[];
  const token = issueServiceToken(id, operations, { expiresInS: body.expiresInS as number | undefined, owner: owner as string });
  const claims = claimsForServiceToken(token)!;
  // 3.12.3: without a webhook (and without keepWebhook: true), the previous one goes.
  const webhookSecret = await applyWebhookChoice(id, webhook ? { url: webhook.url as string } : undefined, body.keepWebhook === true, admin.user.id);
  await auditAdmin({
    action: "admin.service_token_issued",
    outcome: "success",
    actor: admin.actor,
    ip: admin.info.ip,
    userAgent: admin.info.userAgent,
    target: { type: "service", id },
    detail: {
      operations: claims.operations, owner: claims.owner, expiresAt: new Date(claims.exp).toISOString(),
      ...(webhook && { webhookUrl: webhook.url }),
    },
  });
  return Response.json({
    success: true,
    data: {
      token, service: id, operations: claims.operations, owner: claims.owner, expiresAt: new Date(claims.exp).toISOString(),
      ...(webhookSecret && { webhookSecret }),
      webhook: await webhookSummary(id),
    },
  });
}

// DELETE /api/admin/service-tokens { id }               revokes every token issued for that service so far
// DELETE /api/admin/service-tokens { id, webhook: true } removes only its webhook (3.10.0)
// A token minted afterwards works again.
export async function DELETE(req: NextRequest) {
  const admin = await requireAdmin(req, "admin.service_tokens_revoked");
  if (isResponse(admin)) return admin;
  const { id, webhook } = (await readJsonOrEmpty(req)) as { id?: unknown; webhook?: unknown };
  if (serviceTokenProblems(id, ["x"]).length > 0) return invalid("id: the service id.");
  if (webhook === true) {
    await removeServiceWebhook(id as string, admin.user.id);
    await auditAdmin({
      action: "admin.service_webhook_removed", outcome: "success", actor: admin.actor,
      ip: admin.info.ip, userAgent: admin.info.userAgent, target: { type: "service", id: id as string },
    });
    return Response.json({ success: true, data: { service: id, webhook: null } });
  }
  let rec;
  try {
    rec = await revokeService(id as string, admin.user.id);
  } catch (err) {
    if (!(err instanceof StoreUnavailable)) throw err;
    // 3.12.2 (security P7): not stored in the shared store: not in force everywhere.
    await auditAdmin({
      action: "admin.service_tokens_revoked", outcome: "failure", errorCode: "UNAVAILABLE", actor: admin.actor,
      ip: admin.info.ip, userAgent: admin.info.userAgent, target: { type: "service", id: id as string }, detail: { stored: false },
    });
    return unavailableResponse("Not revoked", err);
  }
  await auditAdmin({
    action: "admin.service_tokens_revoked",
    outcome: "success",
    actor: admin.actor,
    ip: admin.info.ip,
    userAgent: admin.info.userAgent,
    target: { type: "service", id: id as string },
    detail: { notBefore: new Date(rec.notBefore).toISOString() },
  });
  // 3.12.3 (security P8): its event subscriptions end now; its webhook gets
  // nothing more (delivery skips a webhook set before the revocation) until a
  // new mint gives or keeps one.
  await removeSubscriptionsOf(`user:service:${id as string}`);
  return Response.json({ success: true, data: { service: id, revokedBefore: rec.at, webhook: await webhookSummary(id as string) } });
}
