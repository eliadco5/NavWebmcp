// Approvals on this site's own page (NavWebMcp 3.6.0). Server-only. Installed by
// lib/confirmation (imported by every server entry point that runs operations).
//
// With REDIS_URL, every instance shares the records, so the page can be served
// by one instance and the agent's retry land on another. The record is written
// once; the decision is a key of its own, set with NX, so the first decision
// wins and a second one (or a race between two tabs) is refused. Without Redis,
// or while it is down, the package's in-process store is used.
import { getRedis } from "@/lib/shared-state/redis";
import {
  approvalPath, checkDecision, memoryApprovalsPort, newApprovalId, tokenHashOf,
  type ApprovalRecord, type ApprovalsPort, type ApprovalStatus,
} from "@navwebmcp/server";

const env = () => process.env.VERCEL_ENV ?? "dev";
const recKey = (id: string) => `webmcp:approval:${env()}:rec:${id}`;
const tokKey = (hash: string) => `webmcp:approval:${env()}:tok:${hash}`;
const decKey = (id: string) => `webmcp:approval:${env()}:dec:${id}`;
// 3.7.0: who runs the approved call (NX), and how it ended.
const runKey = (id: string) => `webmcp:approval:${env()}:run:${id}`;
const outKey = (id: string) => `webmcp:approval:${env()}:out:${id}`;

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
  console.warn(`[approvals] redis ${what} failed, using the in-process store:`, (err as Error)?.message ?? err);
}

/** Keep records a minute past their expiry, so the page can say "expired". */
const ttlOf = (expiresAt: string) => Math.max(1000, Date.parse(expiresAt) - Date.now() + 60_000);

interface Decision { status: Exclude<ApprovalStatus, "pending">; at: string; session?: string }

function merged(raw: string | null, dec: string | null, out: string | null = null): ApprovalRecord | null {
  if (!raw) return null;
  const rec = JSON.parse(raw) as ApprovalRecord;
  if (out) rec.outcome = JSON.parse(out);
  if (dec) {
    const d = JSON.parse(dec) as Decision;
    rec.status = d.status;
    rec.decidedAt = d.at;
    if (d.session) rec.decidedSession = d.session;
  }
  return rec;
}

export const serverApprovalsPort: ApprovalsPort = {
  async create(input) {
    const r = await getRedis().catch(() => null);
    if (!r) return memoryApprovalsPort.create(input);
    const id = newApprovalId();
    const rec: ApprovalRecord = {
      id, path: approvalPath(id), tokenHash: await tokenHashOf(input.token),
      userId: input.userId, clientId: input.clientId, ...(input.clientName && { clientName: input.clientName }),
      operation: input.operation, summary: input.summary, expiresAt: input.expiresAt, status: "pending",
      ...(input.argsHash && { argsHash: input.argsHash }), ...(input.call && { call: input.call }),
    };
    try {
      const px = ttlOf(rec.expiresAt);
      await timed(r.multi().set(recKey(id), JSON.stringify(rec), { PX: px }).set(tokKey(rec.tokenHash), id, { PX: px }).exec());
      return rec;
    } catch (err) {
      warn("create", err);
      return memoryApprovalsPort.create(input);
    }
  },
  async forToken(token) {
    const r = await getRedis().catch(() => null);
    if (r) {
      try {
        const id = await timed(r.get(tokKey(await tokenHashOf(token))));
        if (id) return await this.get(id);
      } catch (err) {
        warn("lookup", err);
      }
    }
    return memoryApprovalsPort.forToken(token);
  },
  async get(id) {
    if (!/^[0-9a-f]{32}$/.test(id)) return null;
    const r = await getRedis().catch(() => null);
    if (r) {
      try {
        const [raw, dec, out] = await timed(Promise.all([r.get(recKey(id)), r.get(decKey(id)), r.get(outKey(id))]));
        const rec = merged(raw, dec, out);
        if (rec) return rec;
      } catch (err) {
        warn("get", err);
      }
    }
    return memoryApprovalsPort.get(id);
  },
  async decide(id, by, decision) {
    const r = await getRedis().catch(() => null);
    if (r) {
      try {
        const [raw, dec] = await timed(Promise.all([r.get(recKey(id)), r.get(decKey(id))]));
        const rec = merged(raw, dec);
        if (rec) {
          const refused = checkDecision(rec, by);
          if (refused) return refused;
          const d: Decision = { status: decision, at: new Date().toISOString(), ...(by.sessionId && { session: by.sessionId }) };
          const set = await timed(r.set(decKey(id), JSON.stringify(d), { NX: true, PX: ttlOf(rec.expiresAt) }));
          if (set !== "OK") return { ok: false, reason: "decided", record: (await this.get(id)) ?? rec };
          return { ok: true, record: { ...rec, status: decision, decidedAt: d.at, ...(d.session && { decidedSession: d.session }) } };
        }
      } catch (err) {
        warn("decide", err);
      }
    }
    return memoryApprovalsPort.decide(id, by, decision);
  },
  async claimRun(id) {
    const r = await getRedis().catch(() => null);
    if (r) {
      try {
        const raw = await timed(r.get(recKey(id)));
        if (raw) {
          const rec = JSON.parse(raw) as ApprovalRecord;
          return (await timed(r.set(runKey(id), new Date().toISOString(), { NX: true, PX: ttlOf(rec.expiresAt) }))) === "OK";
        }
      } catch (err) {
        warn("claim", err);
      }
    }
    return memoryApprovalsPort.claimRun(id);
  },
  async setOutcome(id, outcome) {
    const r = await getRedis().catch(() => null);
    if (r) {
      try {
        const raw = await timed(r.get(recKey(id)));
        if (raw) {
          const rec = JSON.parse(raw) as ApprovalRecord;
          await timed(r.set(outKey(id), JSON.stringify(outcome), { PX: ttlOf(rec.expiresAt) + 3_600_000 }));
          return;
        }
      } catch (err) {
        warn("outcome", err);
      }
    }
    return memoryApprovalsPort.setOutcome(id, outcome);
  },
};
