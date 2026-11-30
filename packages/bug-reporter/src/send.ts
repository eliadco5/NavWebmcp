import type { AttachmentKind, BugReportInput, SinkResult } from "./types.js";
import type { CapturedFile } from "./clientTypes.js";

/** Where the server half (@navwebmcp/bug-reporter-server) is mounted. */
export const DEFAULT_ENDPOINT = "/api/bug-report";

export type UploadState = "uploading" | "done" | "failed";

export interface SendOptions {
  /** Base URL of the bug-report routes. Default "/api/bug-report". */
  endpoint?: string;
  /** Called as each attachment starts and finishes uploading. */
  onUpload?: (kind: AttachmentKind, state: UploadState) => void;
}

export interface SendResult {
  id: string;
  /** Where the report went (store, Jira, …), after the finalize step when it ran. */
  sinks: SinkResult[];
  /** Attachments that didn't upload. The report exists without them. */
  failedUploads: AttachmentKind[];
}

interface Envelope<T> { success: boolean; data?: T; error?: { message?: string } }

/**
 * Submits a report the way the server half expects: POST the JSON, PUT each
 * attachment with the upload token it returned, then POST finalize so the
 * deferred sinks (Jira, …) get the complete bundle. Throws only if the JSON
 * submit fails; after that, each upload can fail on its own without losing
 * the report.
 */
export async function sendBugReport(report: BugReportInput, files: CapturedFile[], opts: SendOptions = {}): Promise<SendResult> {
  const base = (opts.endpoint ?? DEFAULT_ENDPOINT).replace(/\/+$/, "");
  const res = await fetch(base, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(report),
  });
  const body = await res.json().catch(() => null) as Envelope<{ id: string; sinks: SinkResult[]; uploadToken: string }> | null;
  if (!body?.success || !body.data) throw new Error(body?.error?.message ?? `HTTP ${res.status}`);
  const { id, uploadToken } = body.data;

  const failedUploads: AttachmentKind[] = [];
  await Promise.all(files.map(async (f) => {
    opts.onUpload?.(f.kind, "uploading");
    let ok = false;
    try {
      const r = await fetch(`${base}/${encodeURIComponent(id)}/attachments/${f.kind}`, {
        method: "PUT",
        headers: { "Content-Type": f.blob.type, "x-upload-token": uploadToken },
        body: f.blob,
      });
      ok = r.ok;
    } catch { /* recorded below */ }
    if (!ok) failedUploads.push(f.kind);
    opts.onUpload?.(f.kind, ok ? "done" : "failed");
  }));

  const fin = await fetch(`${base}/${encodeURIComponent(id)}/finalize`, { method: "POST", headers: { "x-upload-token": uploadToken } })
    .then((r) => r.json() as Promise<Envelope<{ sinks: SinkResult[] }>>)
    .catch(() => null);
  return { id, sinks: fin?.data?.sinks ?? body.data.sinks, failedUploads };
}
