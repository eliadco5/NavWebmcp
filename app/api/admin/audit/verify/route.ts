import { NextRequest } from "next/server";
import { managementService } from "@/lib/management/service";
import { requireAdmin, isResponse } from "@/lib/management/guard";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** 3.13.2: steps this route runs in one request before handing back resumeFrom. */
const ROUTE_BUDGET_MS = 45_000;

// GET /api/admin/audit/verify[?fromSeq=] — recompute the hash chain over
// everything retained. 3.13.2 (scan 2026-12-25): the verification runs step
// after step until the whole trail (and its head) is checked. Only if that
// takes longer than this request may does it answer ok: false, problem
// "incomplete", with resumeFrom: call again with ?fromSeq= to continue.
export async function GET(req: NextRequest) {
  const admin = await requireAdmin(req, "admin.audit_verify");
  if (isResponse(admin)) return admin;
  const raw = Number(new URL(req.url).searchParams.get("fromSeq") ?? 0);
  let fromSeq = Number.isInteger(raw) && raw >= 0 ? raw : 0;
  const until = Date.now() + ROUTE_BUDGET_MS;
  let checked = 0;
  for (;;) {
    const step = await managementService.verifyAudit(fromSeq);
    checked += step.checked;
    if (step.problem !== "incomplete" || step.resumeFrom === undefined || Date.now() >= until) {
      return Response.json({ success: true, data: { ...step, checked } });
    }
    fromSeq = step.resumeFrom;
  }
}
