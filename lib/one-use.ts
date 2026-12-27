// "Accept this once" across instances: SAML assertions (2.11.0), OAuth
// authorization codes (2.12.0). Redis SET NX when configured, so two instances
// can't both accept the same thing; an in-process set otherwise (and as a first
// check either way). Server-only in practice.
import { getRedis } from "@/lib/shared-state/redis";

declare global {
  // eslint-disable-next-line no-var
  var __oneUse: Map<string, number> | undefined;
}

function mem(): Map<string, number> {
  return (globalThis.__oneUse ??= new Map());
}

/** 3.12.1: give a mark back (a claim whose work definitely didn't happen). */
export async function releaseOnce(space: string, id: string): Promise<void> {
  const key = `${space}:${id}`;
  mem().delete(key);
  const r = await getRedis().catch(() => null);
  if (!r) return;
  await r.del(`webmcp:once:${process.env.VERCEL_ENV ?? "dev"}:${key}`).catch((err: unknown) =>
    console.warn(`[one-use] ${space}: release failed:`, (err as Error)?.message ?? err));
}

/** True the first time `id` is marked in `space` (for `ttlMs`), on any instance.
 *  With REDIS_URL set, every mark is strict (3.13.2): it counts only when Redis
 *  confirmed it. `opts.strict` is accepted for callers that ask for that
 *  explicitly; it changes nothing. */
export async function markOnce(
  space: string, id: string, ttlMs: number, now = Date.now(),
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _opts: { strict?: boolean } = {},
): Promise<boolean> {
  const m = mem();
  const key = `${space}:${id}`;
  for (const [k, exp] of m) if (exp <= now) m.delete(k);
  if (m.has(key)) return false;
  m.set(key, now + ttlMs);
  // 3.13.2 (scan 2026-12-25): with REDIS_URL set, only a confirmed shared SET
  // NX counts. If Redis can't be reached or the SET fails, the mark is refused
  // (and this instance's copy dropped, so a retry once Redis is back can
  // succeed): another instance may have accepted the same thing meanwhile.
  const shared = Boolean(process.env.REDIS_URL);
  const r = await getRedis().catch(() => null);
  if (!r) {
    if (!shared) return true;
    m.delete(key);
    console.warn(`[one-use] ${space}: Redis unavailable; refused rather than accepted on this instance alone`);
    return false;
  }
  try {
    const ok = await r.set(`webmcp:once:${process.env.VERCEL_ENV ?? "dev"}:${key}`, "1", { NX: true, PX: ttlMs });
    return ok === "OK";
  } catch (err) {
    m.delete(key);
    console.warn(`[one-use] ${space}: Redis failed; refused rather than accepted on this instance alone:`, (err as Error)?.message ?? err);
    return false;
  }
}
