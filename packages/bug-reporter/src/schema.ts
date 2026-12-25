// Server-safe half of the package: the report format (Zod), the repro builder
// and the provenance helpers. No DOM, no browser dependencies, so the server
// part (@navwebmcp/bug-reporter-server) and operations that read reports can
// import it.
export * from "./types.js";
export * from "./secrets.js";
export { buildRepro, toInvokeScript, toPlaywright } from "./repro.js";
export { provenanceVerdict } from "./verdict.js";
export { bugSource, bugComponent, valueAtPath, type BugSourceProps } from "./annotate.js";
