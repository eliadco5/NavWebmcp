// How many agent clients one person may have (NavWebMcp 3.11.4, security P4).
// Credits, the request gate and stream slots are counted per agent client, so
// a person who could create clients without limit could multiply every one of
// those limits. Every path that creates a client checks this first: the Agent
// tab (POST /api/agent-clients), an OAuth code, an ID-JAG.
import { listClients } from "./sessions";
import { consumeRateLimit } from "@/lib/rate-limit";
import { getRedis } from "@/lib/shared-state/redis";

function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** Live (not ended, not expired) agent clients one person may hold. */
export const maxClientsPerUser = () => envInt("MAX_AGENT_CLIENTS_PER_USER", 20);
/** New agent clients one person may create per hour. */
export const maxClientsPerHour = () => envInt("MAX_AGENT_CLIENTS_PER_HOUR", 30);

/** 3.13.2 (Copilot review): creations in progress, per person, shared by every
 *  instance (an atomic counter on Redis, in process otherwise). A creation
 *  holds one while it runs, so parallel requests can't all see the same count
 *  of live clients and each add one past the cap. Expires on its own if a
 *  creation never gives it back. */
const RESERVE_TTL_S = 60;
const reserveKey = (userId: string) => `webmcp:clients:reserving:${process.env.VERCEL_ENV ?? "dev"}:${userId}`;
declare global {
  // eslint-disable-next-line no-var
  var __clientReservations: Map<string, number> | undefined;
}
const memReservations = () => (globalThis.__clientReservations ??= new Map());

async function hold(userId: string): Promise<number> {
  const r = await getRedis().catch(() => null);
  if (r) {
    try {
      const [n] = (await r.multi().incr(reserveKey(userId)).expire(reserveKey(userId), RESERVE_TTL_S).exec()) as unknown as [number];
      return Number(n);
    } catch (err) {
      console.warn("[client-quota] reservation counter failed, counting on this instance:", (err as Error)?.message ?? err);
    }
  }
  const m = memReservations();
  const n = (m.get(userId) ?? 0) + 1;
  m.set(userId, n);
  return n;
}

async function letGo(userId: string): Promise<void> {
  const m = memReservations();
  const n = (m.get(userId) ?? 0) - 1;
  if (n > 0) m.set(userId, n); else m.delete(userId);
  const r = await getRedis().catch(() => null);
  if (r) await r.decr(reserveKey(userId)).catch(() => undefined);
}

export type ClientSlot = { refusal: string } | { refusal?: undefined; release: () => Promise<void> };

/**
 * Reserve the right to create one agent client for `userId`: the live-client
 * cap counted together with every other creation in progress, and the hourly
 * rate. On success, call `release()` once the client is recorded (or the
 * creation failed). Used by every path that creates a client: the Agent tab,
 * an OAuth code and an ID-JAG.
 */
export async function reserveClientSlot(userId: string, now = Date.now()): Promise<ClientSlot> {
  const reserving = await hold(userId);
  let released = false;
  const release = async () => { if (!released) { released = true; await letGo(userId); } };
  try {
    const live = (await listClients({ userId }, now)).filter(
      (c) => c.kind !== "default" && !c.endedAt && !(c.expiresAt && Date.parse(c.expiresAt) <= now),
    );
    // This creation's own reservation is one of `reserving`.
    if (live.length + reserving > maxClientsPerUser()) {
      await release();
      return { refusal: `You already have ${live.length} connected agents${reserving > 1 ? ` (and ${reserving - 1} being connected)` : ""}, the most one person may have; revoke one on the Agent tab first.` };
    }
    const rate = await consumeRateLimit(`agent-clients:${userId}`, maxClientsPerHour(), 3600, now);
    if (!rate.allowed) {
      await release();
      return { refusal: "Too many agents connected in the last hour; try again later." };
    }
    return { release };
  } catch (err) {
    await release();
    throw err;
  }
}

/** Why `userId` may not create another agent client now, or null when they
 *  may. A check only: creating paths use reserveClientSlot. */
export async function clientQuotaRefusal(userId: string, now = Date.now()): Promise<string | null> {
  const slot = await reserveClientSlot(userId, now);
  if (slot.refusal !== undefined) return slot.refusal;
  await slot.release();
  return null;
}
