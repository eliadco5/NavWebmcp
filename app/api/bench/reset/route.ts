import { cookies } from "next/headers";
import { crossSiteRefusal } from "@/lib/http-origin";
import { resetAllSeedStores } from "@/lib/seed";
import { withSharedState } from "@/lib/shared-state";
import { demoEnabled } from "@/lib/access/config";
import { authenticateSession, requestInfo } from "@/lib/management/auth";
import { auditAuth, humanActor } from "@/lib/audit";

// Re-seeds every operations store (CRM, tasks, housekeeping, finance,
// front-office) to its initial demo state, in place. Two callers:
//   - scripts/bench.mjs, so it can re-run flows without restarting the server
//     (checkOutGuest is a one-way transition, so without this the seeded
//     res_003 could only be seated once per server lifetime)
//   - the "Reset demo data" button in the Agent tab, as recovery for a judge
//     who's checked out every guest and is stuck looking at an empty panel.
//
// 3.11.1: demo mode only (the same decision as the role switcher, so never with
// AUTH_MODE=idp), signed in, and on the audit trail. No admin gate on top: in
// demo mode the role switcher already lets any signed-in visitor become admin.
export const POST = withSharedState(async function POST(req: Request) {
  if (!demoEnabled()) {
    return Response.json({ success: false, error: { code: "FORBIDDEN", message: "Disabled." } }, { status: 404 });
  }
  const crossSite = crossSiteRefusal(req);
  if (crossSite) return crossSite;
  const info = requestInfo(req.headers);
  // An existing session: not one DEMO_MODE=true would provision for this request.
  const { user, sid, provisioned } = await authenticateSession(await cookies(), info);
  if (!user || provisioned) {
    return Response.json({ success: false, error: { code: "UNAUTHENTICATED", message: "Login required." } }, { status: 401 });
  }

  // Wrapped in withSharedState so the freshly reseeded data (not the stale
  // hydrated-from-Redis data resetAllSeedStores() just overwrote) is what gets
  // flushed back. booking/audit/loaded aren't touched by resetAllSeedStores(),
  // so their snapshots won't have changed and flush skips writing them.
  resetAllSeedStores();
  await auditAuth({
    action: "demo.reset",
    outcome: "success",
    actor: humanActor(user, sid),
    ...info,
    target: { type: "demo", id: "seed-stores" },
  });
  return Response.json({ success: true });
});
