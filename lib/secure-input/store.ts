// Secure-input sessions (NavWebMcp 3.7.0). Server-only. Installed by
// lib/confirmation, with the approvals store.
//
// With REDIS_URL, every instance shares the sessions, so the payment page can
// be served by one instance and the agent's retry land on another. The record
// is written once; its outcome (completed with the value, or cancelled) is a
// key of its own set with NX, so the first one wins; redeeming is another NX
// key, so a reference is used once even when two retries race. Without Redis,
// or while it is down, the package's in-process store is used.
import { getRedis } from "@/lib/shared-state/redis";
import {
  buildRecord, checkRedeem, checkSession, memorySecureInputPort, newSecureInputId, newSecureRef, refHashOf,
  type SecureInputPort, type SecureInputRecord, type SecureValue,
} from "@navwebmcp/server";

const env = () => process.env.VERCEL_ENV ?? "dev";
const recKey = (id: string) => `webmcp:secure:${env()}:rec:${id}`;
const refKey = (hash: string) => `webmcp:secure:${env()}:ref:${hash}`;
const outKey = (id: string) => `webmcp:secure:${env()}:out:${id}`;
const useKey = (id: string) => `webmcp:secure:${env()}:use:${id}`;
// 3.7.0: how the call ended (or that the user cancelled).
const actKey = (id: string) => `webmcp:secure:${env()}:act:${id}`;

function timeoutMs(): number {
  const n = Number(process.env.APPROVALS_REDIS_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 500;
}

function timed<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`redis took over ${timeoutMs()} ms`)), timeoutMs());
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

function warn(what: string, err: unknown) {
  console.warn(`[secure-input] redis ${what} failed, using the in-process store:`, (err as Error)?.message ?? err);
}

const ttlOf = (expiresAt: string) => Math.max(1000, Date.parse(expiresAt) - Date.now() + 60_000);

interface Outcome { status: "completed" | "cancelled"; at: string; session?: string; value?: SecureValue }

function merged(raw: string | null, out: string | null, used: string | null, act: string | null = null): SecureInputRecord | null {
  if (!raw) return null;
  const rec = JSON.parse(raw) as SecureInputRecord;
  if (act) rec.outcome = JSON.parse(act);
  if (out) {
    const o = JSON.parse(out) as Outcome;
    rec.status = o.status;
    rec.completedAt = o.at;
    if (o.session) rec.completedSession = o.session;
    if (o.value) rec.value = o.value;
  }
  if (used) {
    rec.status = "used";
    delete rec.value;
  }
  return rec;
}

async function load(r: NonNullable<Awaited<ReturnType<typeof getRedis>>>, id: string) {
  const [raw, out, used, act] = await timed(Promise.all([r.get(recKey(id)), r.get(outKey(id)), r.get(useKey(id)), r.get(actKey(id))]));
  return merged(raw, out, used, act);
}

async function settle(id: string, by: { userId: string; sessionId?: string }, outcome: Omit<Outcome, "at" | "session">) {
  const r = await getRedis().catch(() => null);
  if (r) {
    try {
      const rec = await load(r, id);
      if (rec) {
        const refused = checkSession(rec, by);
        if (refused) return refused;
        const o: Outcome = { ...outcome, at: new Date().toISOString(), ...(by.sessionId && { session: by.sessionId }) };
        const set = await timed(r.set(outKey(id), JSON.stringify(o), { NX: true, PX: ttlOf(rec.expiresAt) }));
        if (set !== "OK") return { ok: false as const, reason: "done" as const, record: (await load(r, id)) ?? rec };
        return { ok: true as const, record: merged(JSON.stringify(rec), JSON.stringify(o), null)! };
      }
    } catch (err) {
      warn("settle", err);
    }
  }
  return outcome.status === "completed"
    ? memorySecureInputPort.complete(id, by, outcome.value!)
    : memorySecureInputPort.cancel(id, by);
}

export const serverSecureInputPort: SecureInputPort = {
  async create(input) {
    const r = await getRedis().catch(() => null);
    if (!r) return memorySecureInputPort.create(input);
    const id = newSecureInputId();
    const ref = newSecureRef();
    const rec = await buildRecord(input, id, ref);
    try {
      const px = ttlOf(rec.expiresAt);
      await timed(r.multi().set(recKey(id), JSON.stringify(rec), { PX: px }).set(refKey(rec.refHash), id, { PX: px }).exec());
      return { record: rec, ref };
    } catch (err) {
      warn("create", err);
      return memorySecureInputPort.create(input);
    }
  },
  async get(id) {
    if (!/^[0-9a-f]{32}$/.test(id)) return null;
    const r = await getRedis().catch(() => null);
    if (r) {
      try {
        const rec = await load(r, id);
        if (rec) return rec;
      } catch (err) {
        warn("get", err);
      }
    }
    return memorySecureInputPort.get(id);
  },
  async forRef(ref) {
    const r = await getRedis().catch(() => null);
    if (r) {
      try {
        const id = await timed(r.get(refKey(await refHashOf(ref))));
        if (id) return await this.get(id);
      } catch (err) {
        warn("lookup", err);
      }
    }
    return memorySecureInputPort.forRef(ref);
  },
  complete(id, by, value) {
    return settle(id, by, { status: "completed", value });
  },
  cancel(id, by) {
    return settle(id, by, { status: "cancelled" });
  },
  async redeem(ref, binding) {
    const r = await getRedis().catch(() => null);
    if (r) {
      try {
        const id = await timed(r.get(refKey(await refHashOf(ref))));
        if (id) return await this.redeemById(id, binding);
      } catch (err) {
        warn("redeem", err);
      }
    }
    return memorySecureInputPort.redeem(ref, binding);
  },
  async redeemById(id, binding) {
    const r = await getRedis().catch(() => null);
    if (r) {
      try {
        const rec = await load(r, id);
        if (rec) {
          const refused = checkRedeem(rec, binding);
          if (refused) return refused;
          const set = await timed(r.set(useKey(id), new Date().toISOString(), { NX: true, PX: ttlOf(rec.expiresAt) }));
          if (set !== "OK") return { ok: false, reason: "used", record: (await load(r, id)) ?? { ...rec, status: "used" } };
          const value = rec.value!;
          // Used once: drop the value from the shared store.
          await timed(r.del(outKey(id))).catch(() => undefined);
          const { value: _v, ...rest } = rec;
          return { ok: true, value, record: { ...rest, status: "used" } };
        }
      } catch (err) {
        warn("redeem", err);
      }
    }
    return memorySecureInputPort.redeemById(id, binding);
  },
  async setOutcome(id, outcome) {
    const r = await getRedis().catch(() => null);
    if (r) {
      try {
        const raw = await timed(r.get(recKey(id)));
        if (raw) {
          const rec = JSON.parse(raw) as SecureInputRecord;
          await timed(r.set(actKey(id), JSON.stringify(outcome), { PX: ttlOf(rec.expiresAt) + 3_600_000 }));
          return;
        }
      } catch (err) {
        warn("outcome", err);
      }
    }
    return memorySecureInputPort.setOutcome(id, outcome);
  },
};
