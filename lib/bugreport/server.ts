import {
  submitBugReport as submitCore, addAttachment as addCore, finalizeBugReport as finalizeCore,
  storeSink as makeStoreSink, jiraSink as makeJiraSink, memoryAttachmentStore, redisAttachmentStore,
  DEFAULT_MAX_BODY_BYTES, DEFAULT_MEMORY_CAP_BYTES,
  type Attachment, type AttachmentStore, type BugReportDeps, type BugReportSink, type RedisLike, type Reporter, type ReportStore,
} from "@navwebmcp/bug-reporter-server";
import { ATTACHMENT_KINDS, type AttachmentKind } from "@navwebmcp/bug-reporter/schema";
import { getRedis } from "@/lib/shared-state/redis";
import { keyFor } from "@/lib/shared-state";
import { addBugAttachment, addBugReport, findBugReport, installBugReportBackend, updateBugReport } from "@/lib/bugreports";
import { signUploadToken, verifyUploadToken } from "@/lib/auth-tokens";
import { chatSink } from "./sinks/chat";

// This app's adapter for @navwebmcp/bug-reporter-server: the reports live in
// their own Redis keys (lib/bugreports.ts, 3.11.4), attachments in their own Redis
// keys (or memory without REDIS_URL), upload tokens are signed like the app's
// other tokens, and the sinks are the store, Jira and the in-app chat stub.

export const MAX_BODY_BYTES = DEFAULT_MAX_BODY_BYTES;
export const MEMORY_CAP_BYTES = DEFAULT_MEMORY_CAP_BYTES;

// Read through globalThis on every call: survives HMR, and tests reset it.
const memory = (): AttachmentStore => {
  const g = globalThis as unknown as { __bugAttachments?: AttachmentStore };
  return (g.__bugAttachments ??= memoryAttachmentStore({ capBytes: MEMORY_CAP_BYTES }));
};

export const attachments: AttachmentStore = redisAttachmentStore({
  client: async () => (await getRedis()) as unknown as RedisLike | null,
  key: (id, kind) => keyFor(`bugatt:${id}:${kind}`),
  fallback: {
    put: (id, kind, att) => memory().put(id, kind, att),
    get: (id, kind) => memory().get(id, kind),
    delete: (id, kinds) => memory().delete(id, kinds),
  },
});

/** 3.11.4: each report in its own key (lib/bugreports.ts), not in shared state. */
const store: ReportStore = { add: addBugReport, get: findBugReport, update: updateBugReport, addAttachment: addBugAttachment };

export const storeSink: BugReportSink = makeStoreSink(store, attachments);
export const jiraSink: BugReportSink = makeJiraSink();
/** Every sink, in order. */
export const SINKS: BugReportSink[] = [storeSink, jiraSink, chatSink];
/** The sinks after the store, for createBugReportHandler. */
export const EXTRA_SINKS: BugReportSink[] = [jiraSink, chatSink];

export const uploadTokens = { sign: (id: string) => signUploadToken(id), verify: (t: string, id: string) => verifyUploadToken(t, id) };
export { store as reportStore };

const deps = (sinks: readonly BugReportSink[] = SINKS): BugReportDeps => ({ store, attachments, tokens: uploadTokens, sinks, maxBodyBytes: MAX_BODY_BYTES });

export const submitBugReport = (reporter: Reporter, rawBody: string, sinks?: BugReportSink[]) => submitCore(deps(sinks), reporter, rawBody);
export const addAttachment = (reportId: string, kind: string, token: string | null, mime: string, data: Buffer) =>
  addCore(deps(), reportId, kind, token, mime, data);
export const finalizeBugReport = (reportId: string, token: string | null, sinks?: BugReportSink[]) => finalizeCore(deps(sinks), reportId, token);

export const putAttachment = async (reportId: string, kind: AttachmentKind, att: Attachment) => attachments.put(reportId, kind, att);
export const getAttachment = async (reportId: string, kind: AttachmentKind) => (await attachments.get(reportId, kind)) ?? null;
export const deleteAttachments = async (reportId: string, kinds: readonly AttachmentKind[] = ATTACHMENT_KINDS) => attachments.delete(reportId, kinds);

// 3.11.4: where lib/bugreports.ts keeps reports on the server: their own Redis keys.
installBugReportBackend({
  redis: async () => (await getRedis()) as never,
  key: keyFor,
  dropAttachments: (id) => deleteAttachments(id),
});
