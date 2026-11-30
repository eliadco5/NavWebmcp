import type { AttachmentKind, BugReport, SinkResult } from "@navwebmcp/bug-reporter/schema";
import type { Attachment } from "./attachments.js";

/** What a sink can read besides the report. */
export interface SinkContext {
  getAttachment(kind: AttachmentKind): Promise<Attachment | null>;
}

/** A destination a submitted bug report is delivered to.
 *
 *  phase "submit" runs when the JSON report arrives; "finalize" runs once the
 *  browser has finished uploading attachments (screenshots, replay, video),
 *  so external systems get the complete bundle. */
export interface BugReportSink {
  name: string;
  phase: "submit" | "finalize";
  /** Checked per run, so env changes (or tests) take effect without a restart. */
  enabled(): boolean;
  send(report: BugReport, ctx: SinkContext): Promise<{ ref?: string; url?: string }>;
}

/** Runs every enabled sink of `phase`, in order. A failing sink is recorded,
 *  never thrown: the user's report must not be lost because Jira is down. */
export async function runSinks(
  report: BugReport,
  phase: BugReportSink["phase"],
  sinks: readonly BugReportSink[],
  ctx: SinkContext,
): Promise<SinkResult[]> {
  const results: SinkResult[] = [];
  for (const sink of sinks) {
    if (sink.phase !== phase || !sink.enabled()) continue;
    try {
      const { ref, url } = await sink.send(report, ctx);
      results.push({ sink: sink.name, ok: true, ref, url });
    } catch (err) {
      results.push({ sink: sink.name, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return results;
}
