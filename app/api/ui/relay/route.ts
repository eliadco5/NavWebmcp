import { cookies } from "next/headers";
import { consumeRateLimit } from "@/lib/rate-limit";
import { cookieWriteRefusal } from "@/lib/http-origin";
import { z } from "zod";
import { authenticateSession } from "@/lib/management/auth";
import { TabRef } from "@navwebmcp/server";
import { claimCommands, putResult } from "@/lib/ui-relay/store";
import { readJsonCapped } from "@/lib/http-limits";

export const dynamic = "force-dynamic";

// One round trip per page poll (lib/ui-relay/client.ts): the page hands back
// the results of the commands it just applied and picks up any new ones.
// Results are stored under the session's own userId, so a page can only answer
// commands addressed to its own user.

const ResultSchema = z.union([
  z.object({ success: z.literal(true), data: z.unknown() }),
  z.object({ success: z.literal(false), error: z.object({ code: z.string().max(64), message: z.string().max(2000) }) }),
]);

const Body = z.object({
  tabId: TabRef(),
  results: z.array(z.object({ cmdId: z.string().max(64), result: ResultSchema })).max(50).default([]),
});

export async function POST(req: Request) {
  const refused = cookieWriteRefusal(req);
  if (refused) return refused;
  const { user } = await authenticateSession(await cookies());
  if (!user) {
    return Response.json({ success: false, error: { code: "UNAUTHENTICATED", message: "Login required." } }, { status: 401 });
  }
  // 3.11.4: a bounded rate per person, well above several tabs' heartbeats and polls.
  const rate = await consumeRateLimit(`ui-relay:${user.id}`, 1200, 60);
  if (!rate.allowed) return Response.json({ success: false, error: { code: "RATE_LIMITED", message: "Too many page updates; slow down." } }, { status: 429, headers: { "Retry-After": String(Math.ceil(rate.retryAfterMs / 1000)) } });
  const body = await readJsonCapped(req);
  if (body instanceof Response) return body;
  const parsed = Body.safeParse(body);
  if (!parsed.success) {
    return Response.json({ success: false, error: { code: "INVALID_INPUT", message: parsed.error.issues.map((i) => i.message).join("; ") } }, { status: 400 });
  }

  const { tabId, results } = parsed.data;
  for (const { cmdId, result } of results) {
    await putResult(user.id, cmdId, result as Parameters<typeof putResult>[2]);
  }
  const commands = await claimCommands(user.id, tabId);
  return Response.json({ success: true, data: { commands } });
}
