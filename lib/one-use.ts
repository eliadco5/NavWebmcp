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
 *  `strict`: with REDIS_URL configured, a mark counts only when Redis confirmed
 *  it (SET NX); if Redis can't be reached the answer is false (and the local mark
 *  is given back), never "this instance's memory said yes". For marks guarding
 *  something that must not happen twice (a charge). */
export async function markOnce(
  space: string, id: string, ttlMs: number, now = Date.now(), opts: { strict?: boolean } = {},
): Promise<boolean> {
  const m = mem();
  const key = `${space}:${id}`;
  for (const [k, exp] of m) if (exp <= now) m.delete(k);
  if (m.has(key)) return false;
  m.set(key, now + ttlMs);
  const configured = Boolean(process.env.REDIS_URL);
  const r = await getRedis().catch(() => null);
  if (!r) {
    if (opts.strict && configured) {
      m.delete(key);
      console.warn(`[one-use] ${space}: Redis unavailable, refusing the claim`);
      return false;
    }
    return true;
  }
  try {
    const ok = await r.set(`webmcp:once:${process.env.VERCEL_ENV ?? "dev"}:${key}`, "1", { NX: true, PX: ttlMs });
    return ok === "OK";
  } catch (err) {
    if (opts.strict) {
      m.delete(key);
      console.warn(`[one-use] ${space}: Redis failed, refusing the claim:`, (err as Error)?.message ?? err);
      return false;
    }
    console.warn(`[one-use] ${space}: fell back to this instance:`, (err as Error)?.message ?? err);
    return true;
  }
}
