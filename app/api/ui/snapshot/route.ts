import { cookies } from "next/headers";
import { consumeRateLimit } from "@/lib/rate-limit";
import { crossSiteRefusal } from "@/lib/http-origin";
import { z } from "zod";
import { authenticateSession } from "@/lib/management/auth";
import { UiPageSnapshotSchema, TabRef } from "@navwebmcp/server";
import { putSnapshot, removeSnapshot } from "@/lib/ui-relay/store";
import { readTextCapped } from "@/lib/http-limits";

export const dynamic = "force-dynamic";

// The page publishes which agent-operable components it has mounted, and their
// state (lib/ui-relay/client.ts). Read back by the server-side ui_list /
// ui_get_state and used to route ui_set_state / ui_action to a live tab.

const MAX_BODY_BYTES = 256 * 1024;

const Body = z.union([
  UiPageSnapshotSchema,
  z.object({ tabId: TabRef(), closed: z.literal(true) }),
]);

export async function POST(req: Request) {
  const refused = crossSiteRefusal(req);
  if (refused) return refused;
  const { user } = await authenticateSession(await cookies());
  if (!user) {
    return Response.json({ success: false, error: { code: "UNAUTHENTICATED", message: "Login required." } }, { status: 401 });
  }
  // 3.11.4: a bounded rate per person, well above several tabs' heartbeats and polls.
  const rate = await consumeRateLimit(`ui-snapshot:${user.id}`, 1200, 60);
  if (!rate.allowed) return Response.json({ success: false, error: { code: "RATE_LIMITED", message: "Too many page updates; slow down." } }, { status: 429, headers: { "Retry-After": String(Math.ceil(rate.retryAfterMs / 1000)) } });

  // navigator.sendBeacon (tab closing) posts text/plain, so parse the raw text.
  // Stops reading at the cap instead of buffering the whole body first.
  const text = await readTextCapped(req, MAX_BODY_BYTES);
  if (text instanceof Response) return text;
  let json: unknown;
  try { json = JSON.parse(text); } catch { json = undefined; }
  const parsed = Body.safeParse(json);
  if (!parsed.success) {
    return Response.json({ success: false, error: { code: "INVALID_INPUT", message: parsed.error.issues.map((i) => i.message).join("; ") } }, { status: 400 });
  }

  if ("closed" in parsed.data) await removeSnapshot(user.id, parsed.data.tabId);
  else await putSnapshot(user.id, parsed.data);
  return Response.json({ success: true, data: {} });
}
