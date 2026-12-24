#!/usr/bin/env node
// navwebmcp-conformance — check a running NavWebMcp server against the spec.
//
//   npm run conformance -- <url> --token <bearer> [options]
//
//   <url>                 the server's origin or its MCP endpoint (…/api/mcp is assumed for an origin)
//   --token <t>           a bearer token (or NAVWEBMCP_TOKEN)
//   --era modern|legacy   MCP generation to speak (default modern, 2026-07-28)
//   --write-op <name>     a write for the dryRun check (never really written)
//   --write-args <json>   its arguments
//   --allow-write         also run the idempotency check, which really runs that write once
//   --list-op <name>      a paged list operation for the paging check
//   --list-args <json>    its arguments
//   --gather-op <name>    an operation that asks for missing input, for the input.gather check
//   --gather-args <json>  its arguments (the first field it asks for is left out)
//   --offer-op <name>     an operation that offers optional fields, for the input.offer check
//   --offer-args <json>   its other arguments (the offered fields are left out; nothing runs)
//   --secure-op <name>    an operation with a secure asked field, for input.secure (never runs)
//   --secure-args <json>  its other arguments
//   --internal-op <name>  an internal operation (>= 3.9.0) this token must not reach, for internal.hidden
//   --webhook-event <n>   an event type offered by webhook, for events.webhook
//   --webhook-args <json> its subscription arguments
//   --webhook-op <name>   a write that emits it (really runs once)
//   --webhook-op-args <json>
//   --webhook-port <n>    where the kit's receiver listens (the server must be allowed to reach it)
//   --push-event <n>      an event type offered by push, for events.push (default: the first listed)
//   --push-args <json>    its subscription arguments
//   --push-op <name>      a write that emits it (really runs once); without one, only active and heartbeat are checked
//   --push-op-args <json>
//   --site-op <name>      a write with approval: "site", for confirm.modes (it never runs: the kit declines)
//   --service-client <id>:<secret>  a service client (>= 3.11.0), for oauth.client-credentials
//   --site-args <json>    its arguments
//   --json                print the results as JSON
//
// Exit code: 0 when every MUST passes (SHOULDs only warn), 1 otherwise, 2 on usage errors.
import { CHECKS, runChecks } from "./checks.mjs";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  if (i >= 0) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  return eq?.slice(name.length + 3);
};
const flag = (name) => args.includes(`--${name}`);
const json = (name) => {
  const v = opt(name);
  if (!v) return undefined;
  try { return JSON.parse(v); } catch { console.error(`--${name} is not JSON`); process.exit(2); }
};

const FLAGS = new Set(["--allow-write", "--json", "--help"]);
const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i].startsWith("--")) { if (!FLAGS.has(args[i]) && !args[i].includes("=")) i++; continue; }
  positional.push(args[i]);
}
const target = positional[0];
const token = opt("token") ?? process.env.NAVWEBMCP_TOKEN;
if (!target || !token || flag("help")) {
  console.error("usage: npm run conformance -- <url> --token <bearer> [--era modern|legacy] [--write-op name --write-args json [--allow-write]] [--list-op name --list-args json] [--gather-op name --gather-args json] [--offer-op name --offer-args json] [--secure-op name --secure-args json] [--internal-op name] [--webhook-event name --webhook-op name --webhook-op-args json --webhook-port n] [--push-event name --push-op name --push-op-args json] [--site-op name --site-args json] [--service-client id:secret] [--json]");
  process.exit(2);
}
const url = /\/mcp\/?$/.test(new URL(target).pathname) ? target : `${target.replace(/\/$/, "")}/api/mcp`;
const asJson = flag("json");
const mark = { pass: "ok  ", fail: "FAIL", warn: "warn", skip: "skip" };

if (!asJson) console.log(`NavWebMcp conformance: ${url} (${opt("era") ?? "modern"} era, ${CHECKS.length} checks)`);
const results = await runChecks({
  url, token, era: opt("era") === "legacy" ? "legacy" : "modern",
  writeOp: opt("write-op"), writeArgs: json("write-args"), allowWrite: flag("allow-write"),
  listOp: opt("list-op"), listArgs: json("list-args"),
  gatherOp: opt("gather-op"), gatherArgs: json("gather-args"),
  offerOp: opt("offer-op"), offerArgs: json("offer-args"),
  secureOp: opt("secure-op"), secureArgs: json("secure-args"),
  internalOp: opt("internal-op"),
  webhookEvent: opt("webhook-event"), webhookArgs: json("webhook-args"), webhookOp: opt("webhook-op"), webhookOpArgs: json("webhook-op-args"),
  pushEvent: opt("push-event"), pushArgs: json("push-args"), pushOp: opt("push-op"), pushOpArgs: json("push-op-args"),
  siteOp: opt("site-op"), siteArgs: json("site-args"),
  serviceClient: opt("service-client"),
  webhookPort: opt("webhook-port") ? Number(opt("webhook-port")) : undefined, webhookUrl: opt("webhook-url"),
  onResult: asJson ? undefined : (r) => console.log(`  ${mark[r.status]} ${r.id.padEnd(22)} §${r.rule.padEnd(11)}${r.detail && r.status !== "pass" ? ` ${r.detail}` : ""}`),
});
const count = (s) => results.filter((r) => r.status === s).length;
const summary = { pass: count("pass"), fail: count("fail"), warn: count("warn"), skip: count("skip") };
if (asJson) console.log(JSON.stringify({ url, summary, results }, null, 2));
else console.log(`\n${summary.pass} passed, ${summary.fail} failed, ${summary.warn} warnings, ${summary.skip} skipped`);
process.exit(summary.fail ? 1 : 0);
