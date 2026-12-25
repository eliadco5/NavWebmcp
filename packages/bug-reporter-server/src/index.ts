// @navwebmcp/bug-reporter-server: the server half of the in-app bug reporter.
// createBugReportHandler() gives Web-standard Request → Response handlers;
// the stores, sinks and upload tokens are interfaces with defaults you can swap.
export {
  createBugReportHandler, attachmentResponse, errorResponse, readTextCapped,
  type BugReportHandler, type BugReportHandlerOptions,
} from "./handler.js";
export {
  submitBugReport, addAttachment, finalizeBugReport, DEFAULT_MAX_BODY_BYTES,
  type BugReportDeps, type Reporter, type SubmitOutcome, type AttachOutcome, type FinalizeOutcome, type Fail,
} from "./core.js";
export { memoryReportStore, storeSink, type ReportStore, type MemoryReportStore } from "./store.js";
export {
  memoryAttachmentStore, redisAttachmentStore, checkAttachment, ATTACHMENT_RULES, DEFAULT_MEMORY_CAP_BYTES, AttachmentStoreFull,
  type Attachment, type AttachmentStore, type MemoryAttachmentStore, type RedisLike, type RedisAttachmentStoreOptions,
} from "./attachments.js";
export { runSinks, type BugReportSink, type SinkContext } from "./sinks.js";
export { jiraSink, jiraConfigFromEnv, jiraSummary, jiraDescription, type JiraConfig } from "./jira.js";
export { hmacUploadTokens, type UploadTokens } from "./tokens.js";
