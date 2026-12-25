import { NextRequest } from "next/server";
import { z } from "zod";
import { readJsonOrEmpty } from "@/lib/http-limits";
import { requireAdmin, isResponse } from "@/lib/management/guard";
import { withSharedState } from "@/lib/shared-state";
import { auditAdmin } from "@/lib/audit";
import { crmCommunications, housekeepingInspections } from "@/lib/seed";
import { shiftNotes } from "@/lib/seed/frontoffice";

export const dynamic = "force-dynamic";

// POST /api/admin/records/prune { collection, olderThanDays } (NavWebMcp
// 3.13.2, scan 2026-12-25): remove old guest communications, shift notes or
// inspections, so a whole-state section that reached its byte ceiling
// (MAX_SECTION_BYTES, GET /api/admin/health shows each section's size) takes
// new records again. Admins only, audited.

const COLLECTIONS = {
  crmCommunications: { list: crmCommunications, at: (r: { createdAt?: string }) => r.createdAt },
  shiftNotes: { list: shiftNotes, at: (r: { createdAt?: string }) => r.createdAt },
  housekeepingInspections: { list: housekeepingInspections, at: (r: { timestamp?: string }) => r.timestamp },
} as const;

const Body = z.object({
  collection: z.enum(Object.keys(COLLECTIONS) as [keyof typeof COLLECTIONS, ...(keyof typeof COLLECTIONS)[]]),
  olderThanDays: z.number().int().min(0).max(3650),
});

async function prune(req: NextRequest): Promise<Response> {
  const admin = await requireAdmin(req, "admin.records_prune");
  if (isResponse(admin)) return admin;
  const parsed = Body.safeParse((await readJsonOrEmpty(req)) as unknown);
  if (!parsed.success) {
    return Response.json({ success: false, error: { code: "INVALID_INPUT", message: "collection (crmCommunications, shiftNotes or housekeepingInspections) and olderThanDays are required." } }, { status: 400 });
  }
  const { collection, olderThanDays } = parsed.data;
  const c = COLLECTIONS[collection];
  const list = c.list() as { createdAt?: string; timestamp?: string }[];
  const cutoff = Date.now() - olderThanDays * 86_400_000;
  const keep = list.filter((r) => { const t = Date.parse(c.at(r as never) ?? ""); return Number.isFinite(t) && t > cutoff; });
  const removed = list.length - keep.length;
  list.length = 0;
  list.push(...(keep as never[]));
  await auditAdmin({ action: "admin.records_prune", outcome: "success", actor: admin.actor, ...admin.info, target: { type: "collection", id: collection }, detail: { olderThanDays, removed } });
  return Response.json({ success: true, data: { collection, removed, remaining: keep.length } });
}

export const POST = withSharedState(prune);
