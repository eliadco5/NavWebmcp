// The user's decision on an approval page (NavWebMcp 3.6.0): POST
// { decision: "approved" | "declined" } from /approve/<id>.
//
// Only the signed-in person the approval was made for may decide (the page's
// phishing check, MCP elicitation's "Phishing"); only once; only before it
// expires; and only from this site's own page (a same-origin Origin header,
// besides the SameSite session cookie). The agent's retry then runs the write,
// audited as approvedBy "user-site", or answers CONFIRMATION_DENIED.
import { auditRouteRefusal } from "@/lib/audit/refusals";
import { outcomeForReason } from "@/lib/audit/types";
import { cookies } from "next/headers";
import { nonJsonRefusal } from "@/lib/http-origin";
import { z } from "zod";
import { readJsonOrEmpty } from "@/lib/http-limits";
import { authenticateSession, requestInfo } from "@/lib/management/auth";
import { auditAuth, humanActor } from "@/lib/audit";
import { appOrigin } from "@/lib/access/signin";
import { serverApprovalsPort } from "@/lib/approvals/store";
import { flushFeedNow } from "@/lib/shared-state";
import { runDeferred, settleRefusal } from "@/lib/deferred/run";
import "@/lib/confirmation"; // installs the shared approvals store

export const runtime = "nodejs";

const Body = z.object({ decision: z.enum(["approved", "declined"]) }).strict();

const REFUSALS = {
  not_found: [404, "This approval doesn't exist or has expired."],
  expired: [410, "This approval has expired. Ask the agent to try again."],
  other_user: [403, "This approval belongs to another account. Sign in as the person who asked."],
  decided: [409, "This approval was already decided."],
} as const;

export async function POST(req: Request, route: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await route.params;
  // Same-origin only: the decision comes from this site's own page.
  const origin = req.headers.get("origin");
  if (!origin || origin !== appOrigin(req)) {
    return Response.json({ error: "FORBIDDEN", message: "Decide on this site's approval page." }, { status: 403 });
  }
  // 3.11.2: a JSON body only, so a cross-origin sender can't skip the preflight.
  const notJson = nonJsonRefusal(req);
  if (notJson) return notJson;

  const info = requestInfo(req.headers);
  const { user, sid } = await authenticateSession(await cookies(), info);
  if (!user) return Response.json({ error: "UNAUTHENTICATED", message: "Sign in first." }, { status: 401 });
  const parsed = Body.safeParse(await readJsonOrEmpty(req));
  if (!parsed.success) return Response.json({ error: "INVALID_INPUT", message: "Send { decision: \"approved\" | \"declined\" }." }, { status: 400 });

  // 3.10.0: a service's request is decided by its owner, who must still be an admin.
  const pre = await serverApprovalsPort.get(id);
  if (pre?.service && user.role !== "admin") {
    // 3.13.1 (security P10): recorded before the answer goes out.
    await auditRouteRefusal({ action: `approval.${parsed.data.decision === "approved" ? "approve" : "decline"}`, actor: humanActor(user, sid), errorCode: "OTHER_USER", target: { type: "approval", id }, ...info });
    const [status, message] = REFUSALS.other_user;
    return Response.json({ error: "OTHER_USER", message }, { status });
  }
  const result = await serverApprovalsPort.decide(id, { userId: user.id, ...(sid && { sessionId: sid }) }, parsed.data.decision);
  const rec = result.ok ? result.record : result.record;
  await auditAuth({
    action: `approval.${parsed.data.decision === "approved" ? "approve" : "decline"}`,
    // 3.13.1: one mapping for every route: someone who may not decide it is denied.
    outcome: result.ok ? "success" : outcomeForReason(result.reason),
    ...(!result.ok && { errorCode: result.reason.toUpperCase() }),
    actor: humanActor(user, sid),
    channel: "ui",
    ...info,
    target: { type: "approval", id },
    ...(rec && { detail: { operation: rec.operation, clientId: rec.clientId, ...(rec.service && { service: rec.service.id }) } }),
  });
  await flushFeedNow();
  if (!result.ok) {
    const [status, message] = REFUSALS[result.reason];
    return Response.json({ error: result.reason.toUpperCase(), message, ...(result.record && { status: result.record.status }) }, { status });
  }
  // 3.8.0: an approved call recorded with the page runs now, as the agent that
  // asked; a declined one is announced. The agent hears it from action.completed.
  if (result.record.status === "declined") {
    await settleRefusal("approval", result.record);
    return Response.json({ ok: true, status: "declined" });
  }
  const o = await runDeferred("approval", result.record);
  const outcome = o && { status: o.status, ...(o.result && !o.result.success && { error: { code: o.result.error.code, message: o.result.error.message } }) };
  return Response.json({ ok: true, status: result.record.status, ...(outcome && { outcome }) });
}
