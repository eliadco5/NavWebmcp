// How many agent clients one person may have (NavWebMcp 3.11.4, security P4).
// Credits, the request gate and stream slots are counted per agent client, so
// a person who could create clients without limit could multiply every one of
// those limits. Every path that creates a client checks this first: the Agent
// tab (POST /api/agent-clients), an OAuth code, an ID-JAG.
import { listClients } from "./sessions";
import { consumeRateLimit } from "@/lib/rate-limit";
import { LockTimeout, withSharedLock } from "@/lib/shared-lock";

function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** Live (not ended, not expired) agent clients one person may hold. */
export const maxClientsPerUser = () => envInt("MAX_AGENT_CLIENTS_PER_USER", 20);
/** New agent clients one person may create per hour. */
export const maxClientsPerHour = () => envInt("MAX_AGENT_CLIENTS_PER_HOUR", 30);

async function liveCount(userId: string, now: number): Promise<number> {
  const live = (await listClients({ userId }, now)).filter(
    (c) => c.kind !== "default" && !c.endedAt && !(c.expiresAt && Date.parse(c.expiresAt) <= now),
  );
  return live.length;
}

const liveRefusal = (n: number) => `You already have ${n} connected agents, the most one person may have; revoke one on the Agent tab first.`;

/** Why `userId` may not create another agent client now, or null when they may.
 *  A first check (it counts the hour's hit): the live-client cap is only
 *  enforced against races by recordClientWithinQuota, around the creation. */
export async function clientQuotaRefusal(userId: string, now = Date.now()): Promise<string | null> {
  const live = await liveCount(userId, now);
  if (live >= maxClientsPerUser()) return liveRefusal(live);
  const rate = await consumeRateLimit(`agent-clients:${userId}`, maxClientsPerHour(), 3600, now);
  if (!rate.allowed) return "Too many agents connected in the last hour; try again later.";
  return null;
}

/** Create the agent client (`record`, normally recordClient) holding the person's
 *  quota lock, counting live clients again inside it, so parallel requests at
 *  19 of 20 can't all pass. Returns the refusal, or null when it was created. */
export async function recordClientWithinQuota(userId: string, record: () => Promise<unknown>, now = Date.now()): Promise<string | null> {
  try {
    return await withSharedLock(`agent-clients:${userId}`, async () => {
      const live = await liveCount(userId, now);
      if (live >= maxClientsPerUser()) return liveRefusal(live);
      await record();
      return null;
    });
  } catch (err) {
    if (err instanceof LockTimeout) return "Too many agents are being created at once; try again in a moment.";
    throw err;
  }
}
