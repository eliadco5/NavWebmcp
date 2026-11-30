// @navwebmcp/bug-reporter: the browser half of the in-app bug reporter.
// The React UI is in "@navwebmcp/bug-reporter/react"; the replay player in
// "@navwebmcp/bug-reporter/player"; the report format alone in
// "@navwebmcp/bug-reporter/schema".
export * from "./schema.js";
export {
  installCapture, getConsoleLog, getNetworkLog, findLastCall, lastDataFor, noteResponse,
  networkCursor, networkSince, recordConsole, resetCapture, clip, safeStringify, redactJson,
  DEFAULT_IGNORED_URLS, DEFAULT_OPERATION_URL, MAX_CONSOLE, MAX_NETWORK, type CaptureOptions,
} from "./capture.js";
export { describeElement, resolveProvenance, selectorFor, reactComponentStack, shortLabel } from "./describeElement.js";
export {
  startScenario, stopScenario, isRecording, recordingInfo, subscribe, attributeCalls,
  MAX_STEPS, MAX_DURATION_MS, type StartOptions,
} from "./scenario.js";
export { startReplay, stopReplay, gzip, gunzipJson, MAX_REPLAY_BYTES } from "./replay.js";
export { startVideo, stopVideo, videoSupported, isVideoRecording, MAX_VIDEO_MS } from "./video.js";
export { captureViewport } from "./screenshot.js";
export { dataUrlToBlob, imageFile, formatBytes, FILE_LABELS, type CapturedBase, type CapturedFile } from "./clientTypes.js";
export { sendBugReport, DEFAULT_ENDPOINT, type SendOptions, type SendResult, type UploadState } from "./send.js";
