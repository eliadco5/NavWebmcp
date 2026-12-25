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
  ApprovalQueueFull, MAX_LISTED_APPROVALS, serviceDedupeKey, serviceMaxPending,
  type ApprovalRecord, type ApprovalsPort, type ApprovalStatus,
} from "@navwebmcp/server";

const env = () => process.env.VERCEL_ENV ?? "dev";
const recKey = (id: string) => `webmcp:approval:${env()}:rec:${id}`;
const tokKey = (hash: string) => `webmcp:approval:${env()}:tok:${hash}`;
const decKey = (id: string) => `webmcp:approval:${env()}:dec:${id}`;
// 3.8.0: who runs the approved call (NX), and how it ended.
const runKey = (id: string) => `webmcp:approval:${env()}:run:${id}`;
const outKey = (id: string) => `webmcp:approval:${env()}:out:${id}`;
// 3.10.0: per approver, the ids of the requests they may decide for someone else.
/** 3.12.1: one service's identical pending request, and all its pending ones (by expiry). */
const dupKey = (k: string) => `webmcp:approval:${env()}:dup:${k}`;
const svcKey = (serviceId: string) => `webmcp:approval:${env()}:svc:${serviceId}`;
const whoKey = (userId: string) => `webmcp:approval:${env()}:who:${userId}`;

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

interface Decision { status: Exclude<ApprovalStatus, "pending">; at: string; session?: string; by?: string }

function merged(raw: string | null, dec: string | null, out: string | null = null): ApprovalRecord | null {
  if (!raw) return null;
  const rec = JSON.parse(raw) as ApprovalRecord;
  if (out) rec.outcome = JSON.parse(out);
  if (dec) {
    const d = JSON.parse(dec) as Decision;
    rec.status = d.status;
    rec.decidedAt = d.at;
    if (d.session) rec.decidedSession = d.session;
    if (d.by) rec.decidedBy = d.by;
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
      ...(input.approvers && { approvers: [...input.approvers] }), ...(input.service && { service: { ...input.service } }),
    };
    const dedupe = serviceDedupeKey(input);
    if (dedupe && input.service) {
      // 3.12.1 (security P6): one pending request per (service, operation,
      // arguments), and at most serviceMaxPending() of them per service. A
      // store error here refuses rather than queueing without the limits.
      const px = ttlOf(rec.expiresAt);
      const claimed = await timed(r.set(dupKey(dedupe), id, { NX: true, PX: px }));
      if (claimed !== "OK") {
        const other = await timed(r.get(dupKey(dedupe)));
        const same = other ? await this.get(other) : null;
        if (same && same.status === "pending" && Date.parse(same.expiresAt) > Date.now()) {
          await timed(r.set(tokKey(rec.tokenHash), same.id, { PX: ttlOf(same.expiresAt) }));
          return { ...same, reused: true };
        }
        await timed(r.set(dupKey(dedupe), id, { PX: px }));
      }
      const now = Date.now();
      const [, , count] = await timed(r.multi()
        .zRemRangeByScore(svcKey(input.service.id), "-inf", now)
        .zAdd(svcKey(input.service.id), { score: Date.parse(rec.expiresAt), value: id })
        .zCard(svcKey(input.service.id))
        .pExpire(svcKey(input.service.id), px)
        .exec()) as unknown as [unknown, unknown, number];
      if (Number(count) > serviceMaxPending()) {
        await timed(r.multi().zRem(svcKey(input.service.id), id).del(dupKey(dedupe)).exec());
        throw new ApprovalQueueFull(serviceMaxPending());
      }
    }
    try {
      const px = ttlOf(rec.expiresAt);
      const m = r.multi().set(recKey(id), JSON.stringify(rec), { PX: px }).set(tokKey(rec.tokenHash), id, { PX: px });
      // The set lives as long as its newest request (ids past their own expiry are skipped when listed).
      for (const a of rec.approvers ?? []) m.sAdd(whoKey(a), id).pExpire(whoKey(a), px);
      await timed(m.exec());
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
          const d: Decision = { status: decision, at: new Date().toISOString(), by: by.userId, ...(by.sessionId && { session: by.sessionId }) };
          const set = await timed(r.set(decKey(id), JSON.stringify(d), { NX: true, PX: ttlOf(rec.expiresAt) }));
          if (set !== "OK") return { ok: false, reason: "decided", record: (await this.get(id)) ?? rec };
          // 3.12.1: a decided request leaves its approvers' lists and its service's count.
          const tidy = r.multi();
          for (const a of rec.approvers ?? []) tidy.sRem(whoKey(a), id);
          if (rec.service) {
            tidy.zRem(svcKey(rec.service.id), id);
            const k = serviceDedupeKey(rec);
            if (k) tidy.del(dupKey(k));
          }
          await timed(tidy.exec()).catch((err) => warn("tidy", err));
          return { ok: true, record: { ...rec, status: decision, decidedAt: d.at, decidedBy: by.userId, ...(d.session && { decidedSession: d.session }) } };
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
        // 3.12.2 (security P7): a claim the store can't confirm runs nothing.
        warn("claim", err);
        return false;
      }
    } else if (process.env.REDIS_URL) {
      return false;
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
          // Kept an hour past the record's expiry, and the record with it, so a
          // service polling its action late (3.10.0) still finds the outcome.
          const px = ttlOf(rec.expiresAt) + 3_600_000;
          await timed(r.multi().set(outKey(id), JSON.stringify(outcome), { PX: px })
            .pExpire(recKey(id), px).pExpire(decKey(id), px).exec());
          return;
        }
      } catch (err) {
        warn("outcome", err);
      }
    }
    return memoryApprovalsPort.setOutcome(id, outcome);
  },
  async listPending(approverId) {
    const r = await getRedis().catch(() => null);
    if (r) {
      try {
        const ids = await timed(r.sMembers(whoKey(approverId)));
        const now = Date.now();
        const all = await Promise.all(ids.map((id) => this.get(id)));
        const recs = all.filter((x): x is ApprovalRecord =>
          x !== null && x.status === "pending" && Date.parse(x.expiresAt) > now && (x.approvers?.includes(approverId) ?? false));
        // 3.12.1: ids that are gone, decided or expired leave the set.
        const stale = ids.filter((id, i) => !recs.includes(all[i] as ApprovalRecord));
        if (stale.length) await timed(r.sRem(whoKey(approverId), stale)).catch((err) => warn("prune", err));
        return recs.sort((a, b) => b.expiresAt.localeCompare(a.expiresAt)).slice(0, MAX_LISTED_APPROVALS);
      } catch (err) {
        // 3.12.1 (security P6): a failed read is an error the page shows, not "nothing waiting".
        warn("list", err);
        throw new Error("The approvals store is unavailable; try again shortly.");
      }
    }
    return memoryApprovalsPort.listPending(approverId);
  },
};
