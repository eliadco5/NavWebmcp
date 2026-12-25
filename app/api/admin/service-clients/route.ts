import { readJsonOrEmpty } from "@/lib/http-limits";
import { getRedis } from "@/lib/shared-state/redis";
import { NextRequest } from "next/server";
import { auditAdmin } from "@/lib/audit";
import { requireAdmin, isResponse } from "@/lib/management/guard";
import { listRecords, StoreUnavailable, unavailableResponse } from "@/lib/management/records";
import { revokeService } from "@/lib/management/service-tokens";
import { serviceGrantProblems } from "@/lib/services/grant";
import { applyWebhookChoice, removeServiceWebhook, webhookSummary, webhookUrlProblem } from "@/lib/services/webhooks";
import { removeSubscriptionsOf } from "@/lib/events/webhooks/store";
import { serviceTokenProblems } from "@/lib/auth-tokens";
import { ENDPOINTS, issuer, oauthEnabled } from "@/lib/oauth/config";
import { clientCredentialsEnabled } from "@/lib/oauth/client-credentials";
import type { OAuthClient } from "@/lib/oauth/clients";
import {
  disableServiceClient, getServiceClient, keyProblems, publicServiceClient, putServiceClient, rotateServiceSecret, setServiceKeys,
} from "@/lib/oauth/service-clients";

export const dynamic = "force-dynamic";

// Service clients (NavWebMcp 3.11.0): register another service once as an
// OAuth client; it then gets its own short-lived service tokens at
// /api/oauth/token with grant_type=client_credentials, for /api/service/call
// and the MCP endpoint. Admin only, audited. The same rules as a hand-minted
// service token (POST /api/admin/service-tokens): registered operations, none
// with a secure field, an admin owner who approves its confirmed writes.
//
//   GET                                                   lists them (never a secret)
//   POST   { id, operations, owner?, webhook?, jwks? | jwksUri? }
//          registers or replaces one; without keys, a client secret is returned once
//   PATCH  { id, rotateSecret: true }                     a new secret, returned once
//   PATCH  { id, jwks | jwksUri }                         switch to these public keys
//   DELETE { id }                                         deletes it and revokes its tokens

const invalid = (message: string) =>
  Response.json({ success: false, error: { code: "INVALID_INPUT", message } }, { status: 400 });

const notFound = (id: string) =>
  Response.json({ success: false, error: { code: "NOT_FOUND", message: `No service client for '${id}'.` } }, { status: 404 });

function unavailable(): Response | null {
  if (oauthEnabled() && clientCredentialsEnabled()) return null;
  return Response.json({ success: false, error: { code: "HANDLER_ERROR", message: "Service clients need OAuth on and AUTH_SECRET set on this server." } }, { status: 503 });
}

const tokenEndpoint = () => `${issuer()}${ENDPOINTS.token}`;

export async function GET(req: NextRequest) {
  const admin = await requireAdmin(req, "admin.service_clients_listed");
  if (isResponse(admin)) return admin;
  // 3.11.4: a store that can't be read is an error, not a partial list.
  if (process.env.REDIS_URL && !(await getRedis().catch(() => null))) {
    return Response.json({ success: false, error: { code: "UNAVAILABLE", message: "The client store can't be read right now; retry shortly.", retryable: true } }, { status: 503 });
  }
  const all = await listRecords<OAuthClient>("oauthClients");
  // 3.12.3 (security P8): whether each has an active webhook, and where.
  const clients = await Promise.all(all.filter((c) => c.kind === "service").map(async (c) => {
    const pub = publicServiceClient(c);
    return { ...pub, webhook: await webhookSummary(pub.service ?? pub.clientId) };
  }));
  return Response.json({ success: true, data: { tokenEndpoint: tokenEndpoint(), clients } });
}

export async function POST(req: NextRequest) {
  const admin = await requireAdmin(req, "admin.service_client_registered");
  if (isResponse(admin)) return admin;
  const off = unavailable();
  if (off) return off;
  const body = (await readJsonOrEmpty(req)) as { id?: unknown; operations?: unknown; owner?: unknown; webhook?: unknown; keepWebhook?: unknown; jwks?: unknown; jwksUri?: unknown };
  const owner = body.owner === undefined ? admin.user.id : body.owner;
  const problems = [...serviceGrantProblems(body.id, body.operations, owner, admin.user), ...keyProblems(body.jwks, body.jwksUri)];
  // 3.11.4: delegating what the admin is denied is a denial, on the record.
  if (problems.some((x) => x.includes("not permitted for you"))) {
    await auditAdmin({ action: "admin.service_client_registered", outcome: "denied", errorCode: "FORBIDDEN", actor: admin.actor, ...admin.info, detail: { operations: body.operations } });
  }
  const webhook = body.webhook as { url?: unknown } | undefined;
  if (webhook !== undefined) {
    const p = typeof webhook === "object" && webhook !== null ? webhookUrlProblem(webhook.url) : "webhook: { url }.";
    if (p) problems.push(p);
  }
  if (problems.length > 0) return invalid(problems.join(" "));
  const id = body.id as string;
  const { client, secret } = await putServiceClient(
    { id, operations: body.operations as string[], owner: owner as string },
    { ...(body.jwks !== undefined && { jwks: body.jwks as { keys: Record<string, unknown>[] } }), ...(typeof body.jwksUri === "string" && { jwksUri: body.jwksUri }) },
  );
  // 3.12.3: without a webhook (and without keepWebhook: true), the previous one goes.
  const webhookSecret = await applyWebhookChoice(id, webhook ? { url: webhook.url as string } : undefined, body.keepWebhook === true, admin.user.id);
  await auditAdmin({
    action: "admin.service_client_registered", outcome: "success", actor: admin.actor,
    ip: admin.info.ip, userAgent: admin.info.userAgent, target: { type: "service", id },
    detail: { ...publicServiceClient(client), ...(webhook && { webhookUrl: webhook.url }) },
  });
  return Response.json({
    success: true,
    data: {
      ...publicServiceClient(client), tokenEndpoint: tokenEndpoint(),
      ...(secret && { clientSecret: secret }), ...(webhookSecret && { webhookSecret }),
      webhook: await webhookSummary(id),
    },
  });
}

export async function PATCH(req: NextRequest) {
  const admin = await requireAdmin(req, "admin.service_client_updated");
  if (isResponse(admin)) return admin;
  const off = unavailable();
  if (off) return off;
  const body = (await readJsonOrEmpty(req)) as { id?: unknown; rotateSecret?: unknown; jwks?: unknown; jwksUri?: unknown };
  if (serviceTokenProblems(body.id, ["x"]).length > 0) return invalid("id: the service id.");
  const id = body.id as string;
  const client = await getServiceClient(id);
  if (!client || client.disabled) return notFound(id);
  const audit = (change: string) => auditAdmin({
    action: "admin.service_client_updated", outcome: "success", actor: admin.actor,
    ip: admin.info.ip, userAgent: admin.info.userAgent, target: { type: "service", id }, detail: { change },
  });
  if (body.rotateSecret === true) {
    if (body.jwks !== undefined || body.jwksUri !== undefined) return invalid("rotateSecret, jwks, jwksUri: one change at a time.");
    const { client: next, secret } = await rotateServiceSecret(client);
    await audit("secret_rotated");
    return Response.json({ success: true, data: { ...publicServiceClient(next), clientSecret: secret } });
  }
  if (body.jwks === undefined && body.jwksUri === undefined) return invalid("Give rotateSecret: true, or jwks / jwksUri.");
  const problems = keyProblems(body.jwks, body.jwksUri);
  if (problems.length) return invalid(problems.join(" "));
  const next = await setServiceKeys(client, {
    ...(body.jwks !== undefined && { jwks: body.jwks as { keys: Record<string, unknown>[] } }), ...(typeof body.jwksUri === "string" && { jwksUri: body.jwksUri }),
  });
  await audit("keys_replaced");
  return Response.json({ success: true, data: publicServiceClient(next) });
}

export async function DELETE(req: NextRequest) {
  const admin = await requireAdmin(req, "admin.service_client_deleted");
  if (isResponse(admin)) return admin;
  const { id } = (await readJsonOrEmpty(req)) as { id?: unknown };
  if (serviceTokenProblems(id, ["x"]).length > 0) return invalid("id: the service id.");
  const client = await getServiceClient(id as string);
  if (!client || client.disabled) return notFound(id as string);
  await disableServiceClient(client);
  // 3.12.3 (security P8): its webhook and any event subscriptions under its identity go too.
  await removeServiceWebhook(id as string, admin.user.id);
  await removeSubscriptionsOf(`user:service:${id as string}`);
  // Every service token issued for it so far is refused on its next call, everywhere.
  let rec;
  try {
    rec = await revokeService(id as string, admin.user.id);
  } catch (err) {
    if (!(err instanceof StoreUnavailable)) throw err;
    // 3.12.2 (security P7): not stored in the shared store: not in force everywhere.
    await auditAdmin({
      action: "admin.service_client_deleted", outcome: "failure", errorCode: "UNAVAILABLE", actor: admin.actor,
      ip: admin.info.ip, userAgent: admin.info.userAgent, target: { type: "service", id: id as string }, detail: { stored: false },
    });
    return unavailableResponse("Not revoked", err);
  }
  await auditAdmin({
    action: "admin.service_client_deleted", outcome: "success", actor: admin.actor,
    ip: admin.info.ip, userAgent: admin.info.userAgent, target: { type: "service", id: id as string },
    detail: { notBefore: new Date(rec.notBefore).toISOString() },
  });
  return Response.json({ success: true, data: { service: id, deleted: true, revokedBefore: rec.at, webhook: { active: false } } });
}
