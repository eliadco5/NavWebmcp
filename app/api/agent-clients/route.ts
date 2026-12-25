import { StoreUnavailable, unavailableResponse } from "@/lib/management/records";
import { readJsonOrEmpty } from "@/lib/http-limits";
import { reserveClientSlot } from "@/lib/management/client-quota";
import { cookieWriteRefusal } from "@/lib/http-origin";
import { NextRequest } from "next/server";
import { cookies } from "next/headers";
import { z } from "zod";
import { claimsForToken, issueToken, newClientId } from "@/lib/auth-tokens";
import { authenticateSession, requestInfo, revokeClient } from "@/lib/management/auth";
import { getClient, listClients, recordClient } from "@/lib/management/sessions";
import { auditAuth, humanActor } from "@/lib/audit";
import { registry } from "@/lib/operations"; // populated registry, to check scopes against
import { MODULE_DEFS } from "@/lib/modules";
import { TOKEN_TTL_S, TokenScopeSchema, accessOf, checkScope, normaliseScope } from "@navwebmcp/server";

// Self-service agent connections for the signed-in user:
//   GET    → the caller's own agent clients, with last-seen / revoked state
//   POST   { label, scope?, expiresIn? } → mint a token for a NEW, separately-revocable
//            agent client; scope and expiresIn (seconds) can only narrow it (2.10.0)
//   DELETE { clientId } → revoke one of the caller's own clients
// Admin-wide views and revocation of anyone's clients belong to the
// management APIs, not here.
export const dynamic = "force-dynamic";

function unauthenticated() {
  return Response.json(
    { success: false, error: { code: "UNAUTHENTICATED", message: "Login required." } },
    { status: 401 }
  );
}

export async function GET(req: NextRequest) {
  const { user } = await authenticateSession(await cookies(), requestInfo(req.headers));
  if (!user) return unauthenticated();
  return Response.json({ success: true, clients: await listClients({ userId: user.id }) });
}

const CreateBody = z.object({
  label: z.string().trim().min(1).max(60),
  scope: TokenScopeSchema.optional(),
  expiresIn: z.number().int().min(TOKEN_TTL_S.min).max(TOKEN_TTL_S.max).optional(),
}).strict();

function invalid(message: string, details?: { path: string; message: string }[]) {
  return Response.json(
    { success: false, error: { code: "INVALID_INPUT", message, retryable: false, ...(details && { details }) } },
    { status: 400 }
  );
}

export async function POST(req: NextRequest) {
  const refused = cookieWriteRefusal(req);
  if (refused) return refused;
  const { user, sid } = await authenticateSession(await cookies(), requestInfo(req.headers));
  if (!user) return unauthenticated();
  // 3.11.4: a bounded number of agents per person, created at a bounded rate.
  // 3.13.2: a slot reserved atomically, given back once the client is recorded.
  const slot = await reserveClientSlot(user.id);
  if (slot.refusal !== undefined) return Response.json({ success: false, error: { code: "RATE_LIMITED", message: slot.refusal, retryable: true } }, { status: 429, headers: { "Retry-After": "60" } });
  try {
    return await createClient(req, user, sid);
  } finally {
    await slot.release();
  }
}

async function createClient(req: NextRequest, user: NonNullable<Awaited<ReturnType<typeof authenticateSession>>["user"]>, sid: string | undefined): Promise<Response> {
  const parsed = CreateBody.safeParse((await readJsonOrEmpty(req)) as unknown);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message }));
    return invalid(details.map((d) => (d.path ? `${d.path}: ${d.message}` : d.message)).join("; "), details);
  }
  const scope = normaliseScope(parsed.data.scope);
  if (scope) {
    const problems = checkScope(scope, accessOf({ role: user.role, principal: user.principal }), registry, MODULE_DEFS.map((m) => m.path));
    if (problems.length) return invalid(problems.map((p) => `${p.path}: ${p.message}`).join("; "), problems);
  }
  const expiresIn = parsed.data.expiresIn;
  const clientId = newClientId();
  const agentToken = issueToken(user, { clientId, sid, scope, expiresInS: expiresIn });
  const expiresAt = new Date(claimsForToken(agentToken)!.exp).toISOString();
  await recordClient({
    clientId,
    userId: user.id,
    role: user.role,
    kind: "connected",
    label: parsed.data.label,
    sid,
    createdAt: new Date().toISOString(),
    ...(scope && { scope }),
    expiresAt,
  });
  await auditAuth({
    action: "auth.agent_client_created",
    outcome: "success",
    actor: humanActor(user, sid),
    ...requestInfo(req.headers),
    target: { type: "agentClient", id: clientId },
    detail: { label: parsed.data.label, ...(scope && { scope }), expiresAt },
  });
  return Response.json({ success: true, clientId, agentToken, expiresAt, ...(scope && { scope }) });
}

const RevokeBody = z.object({ clientId: z.string().min(1).max(100) });

export async function DELETE(req: NextRequest) {
  const refused = cookieWriteRefusal(req);
  if (refused) return refused;
  const { user, sid } = await authenticateSession(await cookies(), requestInfo(req.headers));
  if (!user) return unauthenticated();
  const parsed = RevokeBody.safeParse((await readJsonOrEmpty(req)) as unknown);
  if (!parsed.success) {
    return Response.json(
      { success: false, error: { code: "INVALID_INPUT", message: "clientId is required." } },
      { status: 400 }
    );
  }
  const client = await getClient(parsed.data.clientId);
  // Same answer for "doesn't exist" and "not yours", so ids can't be probed.
  if (!client || client.userId !== user.id) {
    return Response.json(
      { success: false, error: { code: "NOT_FOUND", message: "No such agent client." } },
      { status: 404 }
    );
  }
  try {
    await revokeClient(client.clientId, user.id);
  } catch (err) {
    if (!(err instanceof StoreUnavailable)) throw err;
    // 3.12.2 (security P7): not stored everywhere: told, and audited as such.
    await auditAuth({
      action: "auth.agent_client_revoked", outcome: "failure", errorCode: "UNAVAILABLE",
      actor: humanActor(user, sid), ...requestInfo(req.headers), target: { type: "agentClient", id: client.clientId },
    });
    return unavailableResponse("Not revoked", err);
  }
  await auditAuth({
    action: "auth.agent_client_revoked",
    outcome: "success",
    actor: humanActor(user, sid),
    ...requestInfo(req.headers),
    target: { type: "agentClient", id: client.clientId },
  });
  return Response.json({ success: true });
}
