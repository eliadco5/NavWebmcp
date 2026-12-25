import { AttachmentKind } from "@navwebmcp/bug-reporter/schema";
import { memoryAttachmentStore, type AttachmentStore } from "./attachments.js";
import { memoryReportStore, storeSink, type ReportStore } from "./store.js";
import { hmacUploadTokens, type UploadTokens } from "./tokens.js";
import {
  addAttachment, finalizeBugReport, submitBugReport, DEFAULT_MAX_BODY_BYTES,
  type BugReportDeps, type Reporter,
} from "./core.js";
import type { BugReportSink } from "./sinks.js";

export interface BugReportHandlerOptions {
  /** Who may do what. Both may be async. */
  authorize: {
    /** The signed-in person submitting, or null (answered 401). */
    submit(req: Request): Promise<Reporter | null> | Reporter | null;
    /** May this request download attachments (an admin, say)? false is answered 403. */
    read(req: Request): Promise<boolean> | boolean;
  };
  /** Default: in memory, the newest 20. */
  store?: ReportStore;
  /** Default: in memory, 50 MB in total. */
  attachments?: AttachmentStore;
  /** Sinks that run after the store (Jira, chat, …). */
  sinks?: readonly BugReportSink[];
  /** Upload tokens. Give either these or `secret`. */
  uploadTokens?: UploadTokens;
  /** Secret for the default HMAC upload tokens. */
  secret?: string;
  /** Largest JSON report. Default 1.5 MB. */
  maxBodyBytes?: number;
  /** Largest single attachment upload. Default 4.5 MB (Vercel's body limit). */
  maxUploadBytes?: number;
  /** 3.13.1: told of every attachment download, allowed or refused (to audit it).
   *  Never given the content. Optional. */
  onAccess?: (e: { req: Request; reportId: string; kind: string; allowed: boolean }) => Promise<void> | void;
  /** 3.13.0: the app's own credential formats, removed from every field of a
   *  report before it is stored or sent to a sink (on top of the defaults). */
  secretPatterns?: readonly RegExp[];
  /** 3.13.0: keep only the derived calls this reporter could make (the
   *  registry and their access decide); the rest are dropped from `calls` and
   *  `repro.invoke`. */
  filterCalls?: BugReportDeps["filterCalls"];
}

export interface BugReportHandler {
  /** POST <base>: submit a report. */
  submit(req: Request): Promise<Response>;
  /** PUT <base>/<id>/attachments/<kind>: upload one attachment (x-upload-token). */
  upload(req: Request, id: string, kind: string): Promise<Response>;
  /** POST <base>/<id>/finalize: uploads are done; run the deferred sinks (x-upload-token). */
  finalize(req: Request, id: string): Promise<Response>;
  /** GET <base>/<id>/attachments/<kind>: download one attachment (authorize.read). */
  download(req: Request, id: string, kind: string): Promise<Response>;
  /** All four behind one catch-all route: dispatches on method and the path after `base`. */
  handle(req: Request, base?: string): Promise<Response>;
  /** The same work without HTTP, for tests and other transports. */
  deps: BugReportDeps;
}

export function errorResponse(status: number, code: string, message: string): Response {
  return Response.json({ success: false, error: { code, message } }, { status });
}

/** Reads the body as bytes, stopping as soon as more than `limit` arrive (a 413
 *  Response then), whatever length it declares. */
export async function readBytesCapped(req: Request, limit: number, code = "PAYLOAD_TOO_LARGE", message = `Request body exceeds ${limit} bytes.`): Promise<Buffer | Response> {
  const tooLarge = () => errorResponse(413, code, message);
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) return tooLarge();
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** Reads the body as text, stopping at `limit` bytes (a 413 Response then). */
export async function readTextCapped(req: Request, limit: number): Promise<string | Response> {
  const tooLarge = () => errorResponse(413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${limit} bytes.`);
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) return tooLarge();
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Streams one stored attachment back. Callers do the auth check. */
export async function attachmentResponse(attachments: AttachmentStore, reportId: string, kindRaw: string): Promise<Response> {
  const kind = AttachmentKind.safeParse(kindRaw);
  if (!kind.success) return errorResponse(400, "INVALID_INPUT", `Unknown attachment kind ${kindRaw}.`);
  const att = await attachments.get(reportId, kind.data);
  if (!att) return errorResponse(404, "NOT_FOUND", `No ${kind.data} for report ${reportId}.`);
  return new Response(new Uint8Array(att.data), {
    headers: {
      "Content-Type": att.mime,
      "Content-Length": String(att.data.length),
      "Cache-Control": "private, max-age=300",
      // The replay is gzip bytes the player decompresses itself — don't let
      // anything treat it as Content-Encoding.
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * The server half of the bug reporter as Web-standard handlers
 * (Request → Response), so they mount in Next.js route handlers, Hono, Bun,
 * Deno or anything else with fetch-style routing.
 */
export function createBugReportHandler(opts: BugReportHandlerOptions): BugReportHandler {
  const store = opts.store ?? memoryReportStore();
  const attachments = opts.attachments ?? memoryAttachmentStore();
  const tokens = opts.uploadTokens ?? (opts.secret ? hmacUploadTokens(opts.secret) : null);
  if (!tokens) throw new Error("createBugReportHandler needs uploadTokens or a secret.");
  const maxBody = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxUpload = opts.maxUploadBytes ?? 4_500_000;
  const deps: BugReportDeps = {
    store, attachments, tokens, maxBodyBytes: maxBody,
    ...(opts.secretPatterns && { secretPatterns: opts.secretPatterns }),
    ...(opts.filterCalls && { filterCalls: opts.filterCalls }),
    sinks: [storeSink(store, attachments), ...(opts.sinks ?? [])],
  };

  const submit = async (req: Request) => {
    const reporter = await opts.authorize.submit(req);
    if (!reporter) return errorResponse(401, "UNAUTHENTICATED", "Login required.");
    const raw = await readTextCapped(req, maxBody);
    if (raw instanceof Response) return raw;
    const outcome = await submitBugReport(deps, reporter, raw);
    if (!outcome.ok) return errorResponse(outcome.status, outcome.code, outcome.message);
    const { id, sinks } = outcome.report;
    return Response.json({ success: true, data: { id, sinks, uploadToken: outcome.uploadToken } });
  };

  const upload = async (req: Request, id: string, kind: string) => {
    // Who may upload, and what, is decided before any of the body is read:
    // without a valid upload token nothing is buffered.
    const token = req.headers.get("x-upload-token");
    if (!token || !deps.tokens.verify(token, id)) return errorResponse(403, "FORBIDDEN", "Missing or expired upload token.");
    if (!AttachmentKind.safeParse(kind).success) return errorResponse(400, "INVALID_INPUT", `Unknown attachment kind ${kind}.`);
    // Then read it incrementally, stopping at the limit whatever it declares.
    const data = await readBytesCapped(req, maxUpload, "TOO_LARGE", "Attachment too large.");
    if (data instanceof Response) return data;
    const outcome = await addAttachment(deps, id, kind, req.headers.get("x-upload-token"), req.headers.get("content-type") ?? "", data);
    if (!outcome.ok) return errorResponse(outcome.status, outcome.code, outcome.message);
    return Response.json({ success: true, data: { kind, bytes: outcome.bytes } });
  };

  const finalize = async (req: Request, id: string) => {
    const outcome = await finalizeBugReport(deps, id, req.headers.get("x-upload-token"));
    if (!outcome.ok) return errorResponse(outcome.status, outcome.code, outcome.message);
    return Response.json({ success: true, data: { id, sinks: outcome.report.sinks } });
  };

  const download = async (req: Request, id: string, kind: string) => {
    const allowed = Boolean(await opts.authorize.read(req));
    await Promise.resolve(opts.onAccess?.({ req, reportId: id.slice(0, 100), kind: kind.slice(0, 40), allowed })).catch(() => undefined);
    if (!allowed) return errorResponse(403, "FORBIDDEN", "Not allowed to read bug reports.");
    return attachmentResponse(attachments, id, kind);
  };

  const handle = async (req: Request, base = "/api/bug-report") => {
    const path = new URL(req.url).pathname;
    const rest = path.startsWith(base) ? path.slice(base.length) : path;
    const parts = rest.split("/").filter(Boolean).map(decodeURIComponent);
    if (parts.length === 0 && req.method === "POST") return submit(req);
    if (parts.length === 3 && parts[1] === "attachments") {
      if (req.method === "PUT") return upload(req, parts[0], parts[2]);
      if (req.method === "GET") return download(req, parts[0], parts[2]);
    }
    if (parts.length === 2 && parts[1] === "finalize" && req.method === "POST") return finalize(req, parts[0]);
    return errorResponse(404, "NOT_FOUND", `No bug-report route for ${req.method} ${path}.`);
  };

  return { submit, upload, finalize, download, handle, deps };
}
