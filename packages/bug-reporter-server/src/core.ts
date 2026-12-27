import { randomUUID } from "node:crypto";
import { AttachmentKind, BugReportInputSchema, buildRepro, callsFromNetwork, scrubSecretValue, type BugReport } from "@navwebmcp/bug-reporter/schema";
import { runSinks, type BugReportSink, type SinkContext } from "./sinks.js";
import { AttachmentStoreFull, checkAttachment, type AttachmentStore } from "./attachments.js";
import type { ReportStore } from "./store.js";
import type { UploadTokens } from "./tokens.js";

export const DEFAULT_MAX_BODY_BYTES = 1_500_000;

/** Who submitted the report, from your authorize hook. */
export interface Reporter { id: string; role: string; displayName: string }

/** What the transport-free functions below work against. */
export interface BugReportDeps {
  store: ReportStore;
  attachments: AttachmentStore;
  tokens: UploadTokens;
  /** Every sink, in order; the store sink (storeSink) is normally first. */
  sinks: readonly BugReportSink[];
  /** Largest JSON report accepted. Default 1.5 MB. */
  maxBodyBytes?: number;
  /** 3.13.0: extra credential formats to remove (scrubSecretValue's defaults always apply). */
  secretPatterns?: readonly RegExp[];
  /** 3.13.0: which derived calls to keep, for this reporter. */
  filterCalls?: (calls: { name: string; params: unknown }[], reporter: Reporter) => boolean[];
}

export type Fail = { ok: false; status: number; code: string; message: string };
const fail = (status: number, code: string, message: string): Fail => ({ ok: false, status, code, message });

const sinkContext = (deps: BugReportDeps, reportId: string): SinkContext => ({
  getAttachment: async (kind) => (await deps.attachments.get(reportId, kind)) ?? null,
});

export type SubmitOutcome = { ok: true; report: BugReport; uploadToken: string } | Fail;

/** POST /: validates the JSON report, assigns id, time, reporter and status,
 *  derives the replayable calls and the repro, and runs the "submit" sinks
 *  (the store). Attachments and the "finalize" sinks follow. */
export async function submitBugReport(deps: BugReportDeps, reporter: Reporter, rawBody: string): Promise<SubmitOutcome> {
  const max = deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (rawBody.length > max) {
    return fail(413, "TOO_LARGE", `Report exceeds ${max} bytes — try without the screenshot.`);
  }
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return fail(400, "INVALID_INPUT", "Body is not valid JSON.");
  }
  const parsed = BugReportInputSchema.safeParse(json);
  if (!parsed.success) {
    return fail(400, "INVALID_INPUT", parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  }

  const { screenshot, ...raw } = parsed.data;
  // 3.13.0 (security P9): the browser filters secrets out; the server does it
  // again, over every field, before anything is stored or sent on.
  const input = scrubSecretValue(raw, deps.secretPatterns ?? []);
  // id/createdAt/reporter/status are server-assigned — never taken from the body.
  const report: BugReport = {
    ...input,
    id: `bug_${randomUUID().slice(0, 8)}`,
    createdAt: new Date().toISOString(),
    reporter: { userId: reporter.id, role: reporter.role, displayName: reporter.displayName },
    status: "open",
    calls: callsFromNetwork(input.network),
    sinks: [],
    attachments: [],
    finalized: false,
    ...(input.scenario ? {
      repro: buildRepro(input.scenario, { expected: input.expected, actual: input.actual, description: input.description }),
    } : {}),
  };

  // 3.13.0: only calls the reporter could make go into the replayable lists.
  if (deps.filterCalls) {
    const keepCalls = deps.filterCalls(report.calls, reporter);
    report.calls = report.calls.filter((_, i) => keepCalls[i]);
    if (report.repro) {
      const keepRepro = deps.filterCalls(report.repro.invoke.map((c) => ({ name: c.name, params: c.args })), reporter);
      report.repro = { ...report.repro, invoke: report.repro.invoke.filter((_, i) => keepRepro[i]) };
    }
  }

  // Legacy inline screenshot → attachment, so every image is served the same way.
  if (screenshot) {
    const [meta, b64] = screenshot.split(",", 2);
    const mime = /data:([^;]+)/.exec(meta)?.[1] ?? "image/jpeg";
    const data = Buffer.from(b64, "base64");
    if (!checkAttachment("screenshot", mime, data.length)) {
      try {
        await deps.attachments.put(report.id, "screenshot", { mime, data });
      } catch (err) {
        // PR 7 review: the same structured refusal as an upload's.
        if (err instanceof AttachmentStoreFull) return fail(507, "STORE_FULL", err.message);
        throw err;
      }
      report.attachments.push({ kind: "screenshot", mime, bytes: data.length });
    }
  }

  const results = await runSinks(report, "submit", deps.sinks, sinkContext(deps, report.id));
  report.sinks = results;
  const stored = await deps.store.get(report.id);
  if (stored) {
    stored.sinks = results;
    await deps.store.update(stored);
  }
  return { ok: true, report, uploadToken: deps.tokens.sign(report.id) };
}

export type AttachOutcome = { ok: true; bytes: number } | Fail;

/** PUT /:id/attachments/:kind, authorized by the upload token. */
export async function addAttachment(
  deps: BugReportDeps, reportId: string, kindRaw: string, token: string | null, mime: string, data: Buffer,
): Promise<AttachOutcome> {
  if (!token || !deps.tokens.verify(token, reportId)) return fail(403, "FORBIDDEN", "Missing or expired upload token.");
  const kind = AttachmentKind.safeParse(kindRaw);
  if (!kind.success) return fail(400, "INVALID_INPUT", `Unknown attachment kind ${kindRaw}.`);
  const report = await deps.store.get(reportId);
  if (!report) return fail(404, "NOT_FOUND", `Bug report ${reportId} not found.`);
  if (report.finalized) return fail(409, "FINALIZED", "Report is already finalized.");
  const cleanMime = mime.split(";")[0].trim().toLowerCase();
  const problem = checkAttachment(kind.data, cleanMime, data.length);
  if (problem) return fail(problem.startsWith("Unsupported") ? 415 : 413, "INVALID_ATTACHMENT", problem);

  try {
    await deps.attachments.put(reportId, kind.data, { mime: cleanMime, data });
  } catch (err) {
    if (err instanceof AttachmentStoreFull) return fail(507, "STORE_FULL", err.message);
    throw err;
  }
  const meta = { kind: kind.data, mime: cleanMime, bytes: data.length };
  // 3.13.2: the reporter uploads in parallel; each upload's entry must survive.
  // PR 7 review: finalize may have run while the bytes were being stored; the
  // entry is added only to a report that still exists and is still open.
  const added = deps.store.addAttachment
    ? (await deps.store.addAttachment(reportId, meta)) !== false
    : await perReport(reportId, async () => {
      const fresh = await deps.store.get(reportId);
      if (!fresh || fresh.finalized) return false;
      fresh.attachments = [...fresh.attachments.filter((a) => a.kind !== meta.kind), meta];
      await deps.store.update(fresh);
      return true;
    });
  if (!added) return fail(409, "FINALIZED", "Report is already finalized (or gone); the attachment wasn't added.");
  return { ok: true, bytes: data.length };
}

/** One metadata update at a time per report, on this instance. */
const chains = new Map<string, Promise<unknown>>();
function perReport<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const run = (chains.get(id) ?? Promise.resolve()).then(fn, fn);
  const tail = run.then(() => undefined, () => undefined);
  chains.set(id, tail);
  tail.then(() => { if (chains.get(id) === tail) chains.delete(id); });
  return run;
}

export type FinalizeOutcome = { ok: true; report: BugReport } | Fail;

/** POST /:id/finalize: runs the "finalize" sinks (Jira, …) once the uploads
 *  are done, so they get the complete bundle. Idempotent. */
export async function finalizeBugReport(deps: BugReportDeps, reportId: string, token: string | null): Promise<FinalizeOutcome> {
  if (!token || !deps.tokens.verify(token, reportId)) return fail(403, "FORBIDDEN", "Missing or expired upload token.");
  const report = await deps.store.get(reportId);
  if (!report) return fail(404, "NOT_FOUND", `Bug report ${reportId} not found.`);
  if (!report.finalized) {
    report.finalized = true;
    report.sinks = [...report.sinks, ...(await runSinks(report, "finalize", deps.sinks, sinkContext(deps, reportId)))];
    await deps.store.update(report);
  }
  return { ok: true, report };
}
