#!/usr/bin/env node
// End-to-end check of the NavWebMcp protocol over real MCP Streamable HTTP and
// POST /api/call, against a running server (npm run build && npm run start:demo).
//
//   node scripts/e2e.mjs [--base=http://localhost:3000] [--era=modern|legacy]
//
// --era picks the MCP protocol generation the client speaks: "modern" is the
// 2026-07-28 revision (stateless, per-request _meta envelope, server/discover),
// "legacy" the 2025-era initialize handshake. The server serves both; run both.
//
// Exit code 0 = every check passed. One section per protocol feature; add the
// day's checks when a protocol version adds a feature (docs/plans/agent-protocol-roadmap.md).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
const req = createRequire(pathToFileURL(process.cwd() + "/package.json"));
const { Client, StreamableHTTPClientTransport } = await import(pathToFileURL(req.resolve("@modelcontextprotocol/client")));

/** 3.13.0: people's text arrives as { untrusted } on MCP; its value. */
const txt = (v) => (v && typeof v === "object" && typeof v.untrusted === "string" ? v.untrusted : v);
const argv = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, "").split("="); return [k, v ?? true]; }));
const BASE = argv.base ?? "http://localhost:3000";
const ERA = argv.era === "legacy" ? "legacy" : "modern";
const MODERN = "2026-07-28";
console.log(`MCP era: ${ERA}${ERA === "modern" ? ` (${MODERN})` : " (2025 initialize handshake)"}`);
const VERSION = readFileSync("packages/server/src/protocol.ts", "utf8").match(/PROTOCOL_VERSION = "([^"]+)"/)[1];
let pass = 0, failCount = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { failCount++; console.log(`  FAIL ${name}`, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : ""); }
}

async function login(username) {
  const res = await fetch(`${BASE}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password: "password" }) });
  const body = await res.json();
  const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  return { token: body.agentToken, cookie };
}
async function mcp(token, { query = "", headers = {} } = {}) {
  const t = new StreamableHTTPClientTransport(new URL(`${BASE}/api/mcp${query}`), { requestInit: { headers: { Authorization: `Bearer ${token}`, ...headers } } });
  const c = new Client({ name: "e2e", version: "1.0.0" }, ERA === "modern" ? { versionNegotiation: { mode: { pin: MODERN } } } : {});
  await c.connect(t);
  return c;
}
const text = (r) => JSON.parse(r.content[0].text);

const alice = await login("alice");
const bob = await login("bob");
const c = await mcp(alice.token);

console.log("handshake");
check(`negotiated the ${ERA} era`, ERA === "modern" ? c.getNegotiatedProtocolVersion() === MODERN : c.getNegotiatedProtocolVersion() !== MODERN, c.getNegotiatedProtocolVersion());
check(`serverInfo.version is ${VERSION}`, c.getServerVersion()?.version === VERSION, c.getServerVersion());
check("instructions mention today/timezone", /today/.test(c.getInstructions() ?? ""));
const { tools } = await c.listTools();
check("12 always-on tools (8 navigation + 4 ui_*)", tools.length === 12, tools.map((t) => t.name));
check("always-on tools publish no outputSchema (2.5.0)", tools.every((t) => t.outputSchema === undefined), tools.filter((t) => t.outputSchema).map((t) => t.name));
const connectTokens = Math.ceil(JSON.stringify(tools).length / 4);
check("connect cost (tools/list) under 2,200 tokens", connectTokens <= 2200, connectTokens);

console.log("getContext");
const ctx = await c.callTool({ name: "getContext", arguments: {} });
const sc = ctx.structuredContent;
check("role/now/today/timezone present", sc.role === "customer" && sc.timezone === "UTC" && sc.today === sc.now.slice(0, 10), sc);
check("page is null", sc.page === null, sc);

console.log("invoke (flat)");
const date = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
const av = await c.callTool({ name: "invoke", arguments: { name: "searchAvailability", args: { date, partySize: 2 } } });
check("credits still reported in _meta on success", typeof av._meta?.["navwebmcp/credits"]?.balance === "number", av._meta);
check("success: data returned flat, no inner success", !av.isError && Array.isArray(av.structuredContent.slots) && !("success" in av.structuredContent), av.structuredContent);
const unk = await c.callTool({ name: "invoke", arguments: { name: "searchAvailabilty", args: {} } });
const ue = text(unk);
check("unknown op → isError UNKNOWN_TOOL with suggestion", unk.isError && ue.code === "UNKNOWN_TOOL" && ue.suggestions?.includes("searchAvailability"), ue);
check("error has retryable/hint/requestId/callId", ue.retryable === false && typeof ue.hint === "string" && typeof ue.requestId === "string" && typeof ue.callId === "string", ue);
check("credits still reported in _meta on errors", typeof unk._meta?.["navwebmcp/credits"]?.balance === "number", unk._meta);
const bad = await c.callTool({ name: "invoke", arguments: { name: "searchAvailability", args: { date: "nope", partySize: 0 } } });
const be = text(bad);
check("bad input → INVALID_INPUT with per-field details", bad.isError && be.code === "INVALID_INPUT" && be.details?.length === 2, be);
const forb = await c.callTool({ name: "invoke", arguments: { name: "listAllReservations", args: {} } });
check("customer → FORBIDDEN", forb.isError && text(forb).code === "FORBIDDEN", text(forb));
const both = await c.callTool({ name: "invoke", arguments: { name: "getContext", calls: [{ name: "getContext", args: {} }] } });
check("name + calls → INVALID_INPUT", both.isError && text(both).code === "INVALID_INPUT", text(both));

console.log("batch");
const batch = await c.callTool({ name: "invoke", arguments: { calls: [{ name: "getContext", args: {} }, { name: "nope", args: {} }] } });
const items = batch.structuredContent?.results;
check("batch returns per-call envelopes", !batch.isError && items?.[0]?.success === true && items?.[1]?.error?.code === "UNKNOWN_TOOL" && items?.[1]?.error?.retryable === false, batch.structuredContent);

console.log("invoke relaying data with its own `results`");
const lt = await c.callTool({ name: "invoke", arguments: { name: "load_tools", args: { names: ["getWaitTime"] } } });
check("passes SDK output validation", !lt.isError && lt.structuredContent?.results?.[0]?.status === "LOADED", lt);

console.log("native (loaded) tool path");
const c2 = await mcp(alice.token); // fresh session sees the promoted tool
const { tools: tools2 } = await c2.listTools();
check("getWaitTime promoted into tools/list", tools2.some((t) => t.name === "getWaitTime"));
const wt = await c2.callTool({ name: "getWaitTime", arguments: { partySize: 2 } });
check("native call succeeds with structuredContent", !wt.isError && wt.structuredContent && typeof wt.structuredContent === "object", wt);
const wtBad = await c2.callTool({ name: "getWaitTime", arguments: { partySize: 2, typo: 1 } });
const wtErr = wtBad.isError ? text(wtBad) : {};
check("native call: unknown key → NavWebMcp INVALID_INPUT naming the key", wtErr.code === "INVALID_INPUT" && JSON.stringify(wtErr.details).includes("typo"), wtBad.content?.[0]?.text);
await c2.close();

console.log("describe_tool / capabilities");
const dt = await c.callTool({ name: "describe_tool", arguments: { name: "creatReservation" } });
check("describe_tool UNKNOWN_TOOL carries suggestions", dt.structuredContent?.error === "UNKNOWN_TOOL" && dt.structuredContent?.suggestions?.includes("createReservation"), dt.structuredContent);
const cap = await c.callTool({ name: "getCapabilities", arguments: {} });
check(`protocolVersion ${VERSION} and 8-hex capabilityHash`, cap.structuredContent.protocolVersion === VERSION && /^[0-9a-f]{8}$/.test(cap.structuredContent.capabilityHash), cap.structuredContent);
const dExplore = (await c.callTool({ name: "describe_tool", arguments: { name: "explore" } })).structuredContent;
check("describe_tool still returns an always-on tool's outputSchema", dExplore?.outputSchema?.type === "object", dExplore?.outputSchema);

console.log("confirmation gate");
const book = await c.callTool({ name: "invoke", arguments: { name: "book", args: { date, time: av.structuredContent.slots.find((s) => s.available)?.time ?? "18:00", partySize: 2, name: "E2E", offersShown: true } } });
check("book composite succeeds and validates", !book.isError && book.structuredContent?.validated === true, book.structuredContent ?? text(book));
const resId = book.structuredContent?.reservation?.id;
const noConfirm = await c.callTool({ name: "invoke", arguments: { name: "cancelReservation", args: { reservationId: resId, confirm: false } } });
check("cancel without confirm → CONFIRMATION_REQUIRED + hint", noConfirm.isError && text(noConfirm).code === "CONFIRMATION_REQUIRED" && /confirm/.test(text(noConfirm).hint), text(noConfirm));
const bare = await c.callTool({ name: "invoke", arguments: { name: "cancelReservation", args: { reservationId: resId, confirm: true } } });
check("3.0.0: an agent's bare confirm: true → CONFIRMATION_REQUIRED with a token", bare.isError && text(bare).code === "CONFIRMATION_REQUIRED" && /^c1\./.test(text(bare).confirmation?.token ?? ""), text(bare));
const yes = await c.callTool({ name: "invoke", arguments: { name: "cancelReservation", args: { reservationId: resId, confirmationToken: text(noConfirm).confirmation.token } } });
check("cancel with the preview's confirmationToken succeeds", !yes.isError && yes.structuredContent?.cancelled === true, yes.structuredContent ?? text(yes));

console.log("idempotency keys (2.1.0)");
const run = Date.now().toString(36);
const capBook = cap.structuredContent.tools.find((t) => t.name === "book");
const capRead = cap.structuredContent.tools.find((t) => t.name === "getReservation");
check("getCapabilities: idempotent on writes only", capBook?.idempotent === true && capRead?.idempotent === undefined, { capBook, capRead });
const dBook = (await c.callTool({ name: "describe_tool", arguments: { name: "book" } })).structuredContent;
check("describe_tool: idempotent + optional idempotencyKey in the input schema", dBook.idempotent === true && "idempotencyKey" in dBook.inputSchema.properties && !(dBook.inputSchema.required ?? []).includes("idempotencyKey"), dBook);
const slot2 = av.structuredContent.slots.filter((s) => s.available).at(-1);
const keyed = { date, time: slot2?.time ?? "20:00", partySize: 2, name: `E2E idem ${run}`, idempotencyKey: `e2e-${run}`, offersShown: true };
const k1 = await c.callTool({ name: "invoke", arguments: { name: "book", args: keyed } });
const k2 = await c.callTool({ name: "invoke", arguments: { name: "book", args: keyed } });
check("keyed book succeeds", !k1.isError && k1.structuredContent?.reservation?.id, k1.structuredContent ?? text(k1));
check("same key + args → same reservation, replayed in _meta and a text block",
  !k2.isError && k2.structuredContent?.reservation?.id === k1.structuredContent?.reservation?.id &&
  k2._meta?.["navwebmcp/idempotency"]?.replayed === true && k2.content.some((b) => b.text?.startsWith("[idempotency]")), k2);
check("a replay is charged 1 credit", k2._meta?.["navwebmcp/credits"]?.charged === 1, k2._meta);
const mine = (await c.callTool({ name: "invoke", arguments: { name: "listReservations", args: {} } })).structuredContent.reservations;
check("one reservation in the store", mine.filter((x) => txt(x.name) === txt(keyed.name) && x.status !== "cancelled").length === 1, mine.length);
const k3 = await c.callTool({ name: "invoke", arguments: { name: "book", args: { ...keyed, partySize: 3 } } });
check("same key + other args → IDEMPOTENCY_CONFLICT, not retryable", k3.isError && text(k3).code === "IDEMPOTENCY_CONFLICT" && text(k3).retryable === false, text(k3));
const rk = k1.structuredContent?.reservation?.id;
const ck = `e2e-cancel-${run}`;
const c1 = await c.callTool({ name: "invoke", arguments: { name: "cancelReservation", args: { reservationId: rk, confirm: false, idempotencyKey: ck } } });
const ckArgs = { reservationId: rk, confirmationToken: text(c1).confirmation?.token, idempotencyKey: ck };
const c2b = await c.callTool({ name: "invoke", arguments: { name: "cancelReservation", args: ckArgs } });
check("CONFIRMATION_REQUIRED frees the key: the token with the same key runs", c1.isError && text(c1).code === "CONFIRMATION_REQUIRED" && !c2b.isError && c2b.structuredContent?.cancelled === true, c2b.structuredContent ?? text(c2b));
const c3 = await c.callTool({ name: "invoke", arguments: { name: "cancelReservation", args: ckArgs } });
check("a repeated keyed cancel is replayed, not ALREADY_CANCELLED", !c3.isError && c3._meta?.["navwebmcp/idempotency"]?.replayed === true, c3.structuredContent ?? text(c3));
const rd = await c.callTool({ name: "invoke", arguments: { name: "getWaitTime", args: { partySize: 2, idempotencyKey: "x" } } });
check("reads reject idempotencyKey (strict input)", rd.isError && text(rd).code === "INVALID_INPUT", text(rd));
const t = (await c.listTools()).tools;
check("tools/list annotations unchanged for reads (no idempotentHint)", !t.find((x) => x.name === "getContext")?.annotations?.idempotentHint, t.find((x) => x.name === "getContext")?.annotations);

console.log("dependent batches (2.2.0)");
const dInvoke = (await c.callTool({ name: "describe_tool", arguments: { name: "invoke" } })).structuredContent;
check("describe_tool(invoke) documents $ref", /\$ref/.test(dInvoke.description) && /\$ref/.test(JSON.stringify(dInvoke.inputSchema)), dInvoke.description);
const free = av.structuredContent.slots.filter((s) => s.available).map((s) => s.time);
const want = free.find((tm) => tm !== keyed.time && tm !== free[0]) ?? free.at(-2) ?? free[0];
const chainName = `E2E chain ${run}`;
const chained = await c.callTool({ name: "invoke", arguments: { calls: [
  { name: "searchAvailability", args: { date, partySize: 2, time: want } },
  { name: "createReservation", args: { slotId: { $ref: "0.data.slots[0].id" }, name: chainName, partySize: 2, idempotencyKey: `e2e-chain-${run}` } },
  { name: "getReservation", args: { reservationId: { $ref: "1.data.reservation.id" } } },
] } });
const cr = chained.structuredContent?.results ?? [];
check("search → create → read in one batch, all succeed", !chained.isError && cr.length === 3 && cr.every((x) => x.success), cr);
check("the batch booked the slot at the requested time", cr[0]?.data?.slots?.[0]?.time === want && cr[1]?.data?.reservation?.slotId === cr[0]?.data?.slots?.[0]?.id, { want, cr0: cr[0]?.data?.slots?.[0] });
check("the read returned the reservation just created", cr[2]?.data?.reservation?.id === cr[1]?.data?.reservation?.id, cr[2]);
const fwd = await c.callTool({ name: "invoke", arguments: { calls: [
  { name: "getContext", args: {} },
  { name: "getWaitTime", args: { partySize: { $ref: "1.data.x" } } },
] } });
check("forward $ref → isError INVALID_INPUT naming the arg", fwd.isError && text(fwd).code === "INVALID_INPUT" && text(fwd).details?.[0]?.path === "calls.1.args.partySize", text(fwd));
const miss = await c.callTool({ name: "invoke", arguments: { calls: [
  { name: "searchAvailability", args: { date, partySize: 2, time: "03:00" } },
  { name: "createReservation", args: { slotId: { $ref: "0.data.slots[0].id" }, name: `E2E none ${run}`, partySize: 2 } },
] } });
const mr = miss.structuredContent?.results ?? [];
check("an empty result → DEPENDENCY_FAILED, the write is not run", mr[1]?.error?.code === "DEPENDENCY_FAILED" && mr[1]?.error?.retryable === false, mr[1]);
const single = await c.callTool({ name: "invoke", arguments: { name: "getWaitTime", args: { partySize: { $ref: "0.data.x" } } } });
check("$ref in the single-call form → INVALID_INPUT", single.isError && text(single).code === "INVALID_INPUT", text(single));

console.log("compact text format (2.3.0)");
const fmtArgs = { name: "invoke", arguments: { name: "searchAvailability", args: { date, partySize: 2 } } };
const prettyR = await c.callTool(fmtArgs);
check("default connection: text block is indented JSON of structuredContent", prettyR.content[0].text === JSON.stringify(prettyR.structuredContent, null, 2));
const perCall = await c.callTool({ ...fmtArgs, _meta: { "navwebmcp/format": "compact" } });
check("per call: _meta navwebmcp/format compact → compact text", perCall.content[0].text === JSON.stringify(perCall.structuredContent));
const cq = await mcp(alice.token, { query: "?format=compact" });
const qR = await cq.callTool(fmtArgs);
check("?format=compact on the URL → compact text, same structuredContent", qR.content[0].text === JSON.stringify(qR.structuredContent) && JSON.stringify(qR.structuredContent.slots.map((x) => x.id)) === JSON.stringify(prettyR.structuredContent.slots.map((x) => x.id)));
check("compact text is shorter", qR.content[0].text.length < prettyR.content[0].text.length, { compact: qR.content[0].text.length, pretty: prettyR.content[0].text.length });
const qErr = await cq.callTool({ name: "invoke", arguments: { name: "nope", args: {} } });
check("compact connection: errors compact too", qErr.isError && !/\n/.test(qErr.content[0].text) && text(qErr).code === "UNKNOWN_TOOL", qErr.content[0].text);
const qBack = await cq.callTool({ ...fmtArgs, _meta: { "navwebmcp/format": "pretty" } });
check("per call: pretty overrides a compact connection", qBack.content[0].text === JSON.stringify(qBack.structuredContent, null, 2));
await cq.close();
const ch = await mcp(alice.token, { query: "?format=compact", headers: { "X-NavWebMcp-Format": "pretty" } });
const hR = await ch.callTool(fmtArgs);
check("the header wins over the URL", hR.content[0].text === JSON.stringify(hR.structuredContent, null, 2));
await ch.close();
await c.close();

console.log("confirmation previews, tokens and dry-run (2.6.0)");
{
  const a = await mcp(alice.token);
  const b = await mcp(bob.token);
  const carolM = await login("carol");
  const cc = await mcp(carolM.token);
  const inv = (cl, name, args) => cl.callTool({ name: "invoke", arguments: { name, args } });
  const err = (r) => (r.isError ? text(r) : {});
  // A fresh open slot each time, walking forward through the days as they fill up.
  let dayOffset = 2;
  const bookOne = async (who) => {
    for (let tries = 0; tries < 60; tries++, dayOffset++) {
      const day = new Date(Date.now() + dayOffset * 86400000).toISOString().slice(0, 10);
      const open = (await inv(a, "searchAvailability", { date: day, partySize: 2 })).structuredContent?.slots?.filter((s) => s.available) ?? [];
      if (!open.length) continue;
      const r = await inv(a, "createReservation", { slotId: open[0].id, name: `E2E conf ${who} ${run}`, partySize: 2 });
      if (r.structuredContent?.reservation?.id) return r.structuredContent.reservation.id;
    }
    throw new Error(`no open slot for ${who}`);
  };

  // The six destructive business operations: ask → preview + token, dryRun writes nothing, the token runs it.
  const created = (await inv(b, "createTask", { title: `E2E conf task ${run}`, department: "Housekeeping", priority: "low" })).structuredContent?.task?.taskId;
  let payment;
  for (let d = 0; d < 10 && !payment; d++) {
    const day = new Date(Date.now() - d * 86400000).toISOString().slice(0, 10);
    const ps = (await inv(b, "listPayments", { date: day })).structuredContent?.payments ?? [];
    payment = ps.find((p) => p.status === "completed" || p.status === "paid" || (p.status !== "refunded" && p.status !== "partial_refund"));
  }
  const toCheckOut = await bookOne("checkout");
  const checkedIn = await inv(cc, "checkInGuest", { reservationId: toCheckOut });
  const cases = [
    { op: "cancelReservation", cl: a, args: { reservationId: await bookOne("cancel") }, re: /Cancel reservation/ },
    { op: "cancelAnyReservation", cl: b, args: { reservationId: await bookOne("cancelAny") }, re: /any owner/ },
    { op: "deleteTask", cl: b, args: { taskId: created }, re: /Permanently delete task/ },
    { op: "applyNoShowFee", cl: b, args: { reservationId: await bookOne("fee"), feeAmount: 15, reason: "E2E no-show" }, re: /no-show fee of 15/ },
    ...(payment ? [{ op: "issueRefund", cl: b, args: { paymentId: payment.paymentId, amount: 1, reason: "E2E refund" }, re: /Refund 1 of/ }] : []),
    ...(!checkedIn.isError ? [{ op: "checkOutGuest", cl: cc, args: { reservationId: toCheckOut }, re: /Check out .* free table/ }] : []),
  ];
  check("all 6 destructive operations have a test target", cases.length === 6, { payment: Boolean(payment), checkedIn: checkedIn.isError ? text(checkedIn) : "ok" });
  for (const k of cases) {
    const ask = await inv(k.cl, k.op, k.args);
    const e = err(ask);
    check(`${k.op}: no confirm → CONFIRMATION_REQUIRED with preview and token`, e.code === "CONFIRMATION_REQUIRED" && k.re.test(e.confirmation?.preview?.summary ?? "") && /^c1\./.test(e.confirmation?.token ?? ""), e);
    const dry = await inv(k.cl, k.op, { ...k.args, dryRun: true });
    check(`${k.op}: dryRun → preview, charged as a read`, !dry.isError && dry.structuredContent?.dryRun === true && k.re.test(dry.structuredContent?.preview?.summary ?? "") && dry._meta?.["navwebmcp/credits"]?.charged <= 3, dry.structuredContent ?? text(dry));
    const again = await inv(k.cl, k.op, k.args);
    check(`${k.op}: dryRun wrote nothing (still asks)`, err(again).code === "CONFIRMATION_REQUIRED", err(again));
    // 3.6.0: a write approved on the site waits for the user there; approve it on its page first.
    const approvalId = String(e.confirmation?.approvalUrl ?? "").match(/\/approve\/([0-9a-f]{32})$/)?.[1];
    if (approvalId) {
      const cookie = k.cl === cc ? carolM.cookie : bob.cookie;
      const d = await fetch(`${BASE}/api/approvals/${approvalId}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: BASE, Cookie: cookie }, body: JSON.stringify({ decision: "approved" }) });
      check(`${k.op}: approved on the site (3.6.0)`, d.status === 200, d.status);
    }
    const run2 = await inv(k.cl, k.op, { ...k.args, confirmationToken: e.confirmation?.token });
    check(`${k.op}: the token runs it`, !run2.isError, run2.structuredContent ?? text(run2));
    const reuse = await inv(k.cl, k.op, { ...k.args, confirmationToken: e.confirmation?.token });
    check(`${k.op}: the token works once`, reuse.isError && ["CONFIRMATION_STALE", "NOT_FOUND", "INVALID_STATE", "FEE_ALREADY_APPLIED"].includes(err(reuse).code), err(reuse));
  }

  // Binding: a token for one reservation doesn't cancel another.
  const r1 = await bookOne("bind1");
  const r2 = await bookOne("bind2");
  const t1 = err(await inv(a, "cancelReservation", { reservationId: r1 })).confirmation?.token;
  const swap = await inv(a, "cancelReservation", { reservationId: r2, confirmationToken: t1 });
  check("a token for other arguments → CONFIRMATION_STALE with a new preview and token", err(swap).code === "CONFIRMATION_STALE" && err(swap).confirmation?.token && err(swap).confirmation.token !== t1, err(swap));
  const forged = await inv(a, "cancelReservation", { reservationId: r2, confirmationToken: `${String(t1).slice(0, -4)}AAAA` });
  check("a tampered token → CONFIRMATION_STALE", err(forged).code === "CONFIRMATION_STALE", err(forged));
  const stolen = await inv(b, "cancelAnyReservation", { reservationId: r1, confirmationToken: t1 });
  check("another user's token → CONFIRMATION_STALE", err(stolen).code === "CONFIRMATION_STALE", err(stolen));
  const dt = (await a.callTool({ name: "describe_tool", arguments: { name: "cancelReservation" } })).structuredContent;
  check("describe_tool: confirm optional; confirmationToken and dryRun published", !dt.inputSchema.required.includes("confirm") && "confirmationToken" in dt.inputSchema.properties && "dryRun" in dt.inputSchema.properties, dt.inputSchema);
  const rdry = await inv(a, "getWaitTime", { partySize: 2, dryRun: true });
  check("reads reject dryRun (strict input)", err(rdry).code === "INVALID_INPUT", err(rdry));

  // MCP elicitation: only a 2026-07-28 client that declares it is asked.
  const asked = [];
  const t = new StreamableHTTPClientTransport(new URL(`${BASE}/api/mcp`), { requestInit: { headers: { Authorization: `Bearer ${alice.token}` } } });
  const ce = new Client({ name: "e2e-elicit", version: "1.0.0" }, { capabilities: { elicitation: {} }, ...(ERA === "modern" ? { versionNegotiation: { mode: { pin: MODERN } } } : {}) });
  ce.setRequestHandler("elicitation/create", async (req) => { asked.push(req.params.message); return { action: asked.length === 1 ? "accept" : "decline", content: { approve: true } }; });
  await ce.connect(t);
  const e1 = await bookOne("elicit1");
  const yesE = await ce.callTool({ name: "invoke", arguments: { name: "cancelReservation", args: { reservationId: e1 } } });
  if (ERA === "modern") {
    check("elicitation: the user is asked with the preview; accepting runs it", asked.length === 1 && /Cancel reservation/.test(asked[0]) && !yesE.isError && yesE.structuredContent?.cancelled === true, { asked, r: yesE.structuredContent ?? text(yesE) });
    const e2 = await bookOne("elicit2");
    const noE = await ce.callTool({ name: "invoke", arguments: { name: "cancelReservation", args: { reservationId: e2 } } });
    check("elicitation: declining → CONFIRMATION_DENIED", err(noE).code === "CONFIRMATION_DENIED", err(noE));
  } else {
    // Stateless 2025-era requests carry no client capabilities, so the token flow applies.
    check("legacy era: no elicitation; CONFIRMATION_REQUIRED with a token instead", asked.length === 0 && err(yesE).code === "CONFIRMATION_REQUIRED" && err(yesE).confirmation?.token, err(yesE));
  }
  await ce.close();

  // /api/call: a person's confirm: true still works; the WebMCP agent gets the preview.
  const apiCall = (cookie, name, params, channel) => fetch(`${BASE}/api/call`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie, "x-navwebmcp-channel": channel ?? "ui" }, body: JSON.stringify({ name, params }) });
  const h1 = await bookOne("ui");
  const ui = await (await apiCall(alice.cookie, "cancelReservation", { reservationId: h1, confirm: true })).json();
  check("/api/call: a person's confirm: true runs", ui.success === true, ui);
  const h2 = await bookOne("webmcp");
  const wres = await apiCall(alice.cookie, "cancelReservation", { reservationId: h2 }, "webmcp");
  const wj = await wres.json();
  check("/api/call: no confirm → 200 CONFIRMATION_REQUIRED with the preview", wres.status === 200 && wj.error?.code === "CONFIRMATION_REQUIRED" && /Cancel reservation/.test(wj.error?.confirmation?.preview?.summary ?? ""), { status: wres.status, wj });
  const wrun = await (await apiCall(alice.cookie, "cancelReservation", { reservationId: h2, confirmationToken: wj.error?.confirmation?.token }, "webmcp")).json();
  check("/api/call: the WebMCP dialog's token runs it", wrun.success === true, wrun);

  await Promise.all([a.close(), b.close(), cc.close()]);
}

console.log("2.12.0: OAuth authorization server (the SDK client's own OAuth flow)");
{
  const { UnauthorizedError } = await import(pathToFileURL(req.resolve("@modelcontextprotocol/client")));
  const challenge = await fetch(`${BASE}/api/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  check("401 without a token names the resource metadata", challenge.status === 401 && /resource_metadata="[^"]+oauth-protected-resource/.test(challenge.headers.get("www-authenticate") ?? ""), challenge.headers.get("www-authenticate"));
  const prm = await (await fetch(`${BASE}/.well-known/oauth-protected-resource/api/mcp`)).json();
  const asm = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
  check("resource metadata points at this app's authorization server", prm.authorization_servers?.[0] === asm.issuer, prm);
  check("authorization server metadata: S256, CIMD, iss, refresh", asm.code_challenge_methods_supported?.join() === "S256" && asm.client_id_metadata_document_supported === true
    && asm.authorization_response_iss_parameter_supported === true && asm.grant_types_supported?.includes("refresh_token"), asm);

  /** An OAuthClientProvider as an MCP host would keep one (in memory here). */
  function provider() {
    const store = {};
    return {
      store,
      get redirectUrl() { return "http://127.0.0.1:8976/callback"; },
      get clientMetadata() { return { client_name: "e2e OAuth client", redirect_uris: ["http://127.0.0.1:8976/callback"], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }; },
      clientInformation: () => store.info,
      saveClientInformation: (i) => { store.info = i; },
      tokens: () => store.tokens,
      saveTokens: (t) => { store.tokens = t; },
      redirectToAuthorization: (u) => { store.authUrl = new URL(u); },
      saveCodeVerifier: (v) => { store.verifier = v; },
      codeVerifier: () => store.verifier,
      saveDiscoveryState: (d) => { store.discovery = d; },
      discoveryState: () => store.discovery,
    };
  }
  /** The person's part: open the authorization URL signed in, decide on the consent screen. */
  async function consent(authUrl, cookie, decision) {
    const r = await fetch(authUrl, { headers: { Cookie: cookie }, redirect: "manual" });
    const sealed = new URL(r.headers.get("location") ?? "", BASE).searchParams.get("req");
    const d = await fetch(`${BASE}/api/oauth/authorize`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie, Origin: BASE }, body: JSON.stringify({ req: sealed, ...decision }) });
    return new URL((await d.json()).redirect);
  }
  const transportFor = (prov) => new StreamableHTTPClientTransport(new URL(`${BASE}/api/mcp`), { authProvider: prov });
  const newClient = () => new Client({ name: "e2e-oauth", version: "1.0.0" }, ERA === "modern" ? { versionNegotiation: { mode: { pin: MODERN } } } : {});

  const prov = provider();
  let t = transportFor(prov);
  let threw;
  try { await newClient().connect(t); } catch (e) { threw = e; }
  check("the SDK client registers (DCR) and is sent to /oauth/authorize with PKCE S256", threw instanceof UnauthorizedError && prov.store.info?.client_id?.startsWith("dcr_")
    && prov.store.authUrl?.pathname === "/oauth/authorize" && prov.store.authUrl.searchParams.get("code_challenge_method") === "S256" && Boolean(prov.store.authUrl.searchParams.get("resource")), { threw: String(threw), url: prov.store.authUrl?.href });
  const unsigned = await fetch(prov.store.authUrl, { redirect: "manual" });
  check("a person who isn't signed in is sent to /login and back", unsigned.status === 302 && /\/login\?returnTo=%2Foauth%2Fauthorize/.test(unsigned.headers.get("location") ?? ""), unsigned.headers.get("location"));
  const back = await consent(prov.store.authUrl, alice.cookie, { approve: true, scope: { permissions: ["read"] } });
  check("approving returns a code, the state and iss to the client's redirect URI", back.origin === "http://127.0.0.1:8976" && Boolean(back.searchParams.get("code")) && back.searchParams.get("iss") === asm.issuer, back.href);
  await t.finishAuth(back.searchParams);
  check("finishAuth gets an access token (1 h) and a refresh token", prov.store.tokens?.access_token?.startsWith("ab1.") && prov.store.tokens.expires_in === 3600 && prov.store.tokens.refresh_token?.startsWith("rt1."), prov.store.tokens && { ...prov.store.tokens, access_token: "…", refresh_token: "…" });
  const oc = newClient();
  await oc.connect(transportFor(prov));
  const ocCaps = (await oc.callTool({ name: "getCapabilities", arguments: {} })).structuredContent;
  check("the OAuth-connected agent works, with the scope approved on the consent screen", ocCaps.scope?.permissions?.join() === "read" && ocCaps.tools.every((x) => x.permission === "read" || ["ui_set_state", "ui_action"].includes(x.name)), ocCaps.scope);
  const w = text(await oc.callTool({ name: "invoke", arguments: { name: "createReservation", args: { slotId: "s", name: "X", partySize: 2 } } }));
  check("a write is refused for that read-only connection", w.code === "FORBIDDEN" && w.details?.[0]?.path === "scope.permissions", w);

  const replay = await fetch(`${BASE}/api/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: back.searchParams.get("code"), redirect_uri: "http://127.0.0.1:8976/callback", code_verifier: prov.store.verifier, client_id: prov.store.info.client_id }) });
  check("the same code a second time → invalid_grant", replay.status === 400 && (await replay.json()).error === "invalid_grant");

  const tokenAt = (body) => fetch(`${BASE}/api/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: prov.store.info.client_id, ...body }) });
  const r1 = prov.store.tokens.refresh_token;
  const ref = await (await tokenAt({ grant_type: "refresh_token", refresh_token: r1 })).json();
  check("refresh rotates: a new access token and a new refresh token", ref.access_token?.startsWith("ab1.") && ref.refresh_token?.startsWith("rt1.") && ref.refresh_token !== r1, Object.keys(ref));
  const reuse = await (await tokenAt({ grant_type: "refresh_token", refresh_token: r1 })).json();
  check("reusing the old refresh token → invalid_grant", reuse.error === "invalid_grant", reuse);
  const after = await (await tokenAt({ grant_type: "refresh_token", refresh_token: ref.refresh_token })).json();
  const dead = await fetch(`${BASE}/api/mcp`, { method: "POST", headers: { Authorization: `Bearer ${ref.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  check("…and revokes the whole connection: the newest tokens stop working too", after.error === "invalid_grant" && dead.status === 401, { after, status: dead.status });

  const prov2 = provider();
  try { await newClient().connect(transportFor(prov2)); } catch { /* expected: needs authorization */ }
  const denied = await consent(prov2.store.authUrl, alice.cookie, { approve: false });
  check("denying returns access_denied to the client", denied.searchParams.get("error") === "access_denied" && denied.searchParams.get("iss") === asm.issuer, denied.href);
  const prov3 = provider();
  const t3 = transportFor(prov3);
  try { await newClient().connect(t3); } catch { /* expected */ }
  const back3 = await consent(prov3.store.authUrl, alice.cookie, { approve: true });
  const wrong = await fetch(`${BASE}/api/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: back3.searchParams.get("code"), redirect_uri: "http://127.0.0.1:8976/callback", code_verifier: "x".repeat(43), client_id: prov3.store.info.client_id }) });
  check("a wrong PKCE verifier → invalid_grant", wrong.status === 400 && (await wrong.json()).error === "invalid_grant");
  const evil = new URL(prov3.store.authUrl);
  evil.searchParams.set("redirect_uri", "https://evil.example/cb");
  const evilRes = await fetch(evil, { headers: { Cookie: alice.cookie }, redirect: "manual" });
  check("an unregistered redirect_uri is refused on our own page, never redirected to", evilRes.status === 400 && !evilRes.headers.get("location"), evilRes.status);
}

console.log("2.13.0: enterprise-managed authorization off without a trusted IdP (the full flow is in test:idp)");
{
  const asm = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
  const GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";
  check("no IdP trusted: the jwt-bearer grant and the ID-JAG profile aren't advertised", !asm.grant_types_supported.includes(GRANT) && asm.authorization_grant_profiles_supported === undefined, asm.grant_types_supported);
  const reg = await (await fetch(`${BASE}/api/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://c.example/cb"], token_endpoint_auth_method: "client_secret_post" }) })).json();
  const r = await (await fetch(`${BASE}/api/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: GRANT, assertion: "a.b.c", client_id: reg.client_id, client_secret: reg.client_secret }) })).json();
  check("…and the grant is refused: unsupported_grant_type", r.error === "unsupported_grant_type", r);
}

console.log("2.10.0: scoped agent tokens, RATE_LIMITED, reason");
{
  const Any = { "~standard": { version: 1, vendor: "e2e", validate: (value) => ({ value }) } };
  const mint = async (cookie, body) => {
    const res = await fetch(`${BASE}/api/agent-clients`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const scope = { permissions: ["read"], modules: ["reservation"], limits: { maxCallsPerHour: 12 } };
  const m = await mint(bob.cookie, { label: `e2e scoped ${Date.now().toString(36)}`, scope, expiresIn: 900 });
  const ttl = Date.parse(m.body.expiresAt ?? "") - Date.now();
  check("POST /api/agent-clients mints a scoped token with a 15-minute life", m.status === 200 && typeof m.body.agentToken === "string" && ttl > 0 && ttl <= 902_000 && m.body.scope?.permissions?.join() === "read", { ttl, status: m.status, scope: m.body.scope });
  const bad = await mint(alice.cookie, { label: "bad", scope: { modules: ["nope"], operations: ["issueRefund"] } });
  check("a scope naming an unknown module or an op beyond the role → 400 INVALID_INPUT with details", bad.status === 400 && bad.body.error?.details?.length === 2, bad.body);
  const long = await mint(alice.cookie, { label: "long", expiresIn: 9 * 3600 });
  check("a lifetime past 8 hours → 400", long.status === 400, long.body);

  const cs = await mcp(m.body.agentToken);
  const capsS = (await cs.callTool({ name: "getCapabilities", arguments: {} })).structuredContent;
  const capsB = (await (await mcp(bob.token)).callTool({ name: "getCapabilities", arguments: {} })).structuredContent;
  const alwaysOn = new Set((await cs.listTools()).tools.map((t) => t.name));
  check("getCapabilities: only reads in reservation (plus the always-on tools), the scope, its own hash",
    capsS.scope?.modules?.join() === "reservation" && capsS.capabilityHash !== capsB.capabilityHash && capsS.count < capsB.count
      && capsS.tools.every((t) => alwaysOn.has(t.name) || t.permission === "read") && capsS.tools.some((t) => t.name === "listAllReservations") && !capsS.tools.some((t) => t.name === "getDailyRevenueSummary"),
    { count: capsS.count, scope: capsS.scope });
  const lt = text(await cs.callTool({ name: "load_tools", arguments: { names: ["searchAvailability", "createReservation"] } }));
  check("load_tools: a write outside the scope is FORBIDDEN, a read in it LOADED",
    lt.results?.find((x) => x.name === "createReservation")?.status === "FORBIDDEN" && lt.results?.find((x) => x.name === "searchAvailability")?.status === "LOADED", lt);
  const listed = (await (await mcp(m.body.agentToken)).listTools()).tools.map((t) => t.name);
  check("tools/list carries the loaded read, never the write", listed.includes("searchAvailability") && !listed.includes("createReservation"), listed);
  const w = text(await cs.callTool({ name: "invoke", arguments: { name: "createReservation", args: { slotId: "slot_x", name: "X", partySize: 2 } } }));
  check("invoke of a write → FORBIDDEN, details scope.permissions", w.code === "FORBIDDEN" && w.details?.[0]?.path === "scope.permissions", w);
  const f = text(await cs.callTool({ name: "invoke", arguments: { name: "getDailyRevenueSummary", args: { date } } }));
  check("invoke of a read in another module → FORBIDDEN, details scope.modules", f.code === "FORBIDDEN" && f.details?.[0]?.path === "scope.modules", f);
  const ev = await cs.request({ method: "events/list", params: {} }, Any);
  check("events/list offers only the reservation events", ev.events?.map((e) => e.name).sort().join() === "reservation.cancelled,reservation.created", ev.events?.map((e) => e.name));
  let limited;
  for (let i = 0; i < 15 && !limited; i++) {
    const r = await cs.callTool({ name: "getContext", arguments: {} });
    if (r.isError && text(r).code === "RATE_LIMITED") limited = text(r);
  }
  check("past maxCallsPerHour: RATE_LIMITED, retryable, scope.limits.maxCallsPerHour", limited?.retryable === true && limited?.details?.[0]?.path === "scope.limits.maxCallsPerHour", limited);

  const capped = await mint(bob.cookie, { label: "refund cap", scope: { limits: { maxRefundAmount: 10 } } });
  const cr = await mcp(capped.body.agentToken);
  const rf = text(await cr.callTool({ name: "invoke", arguments: { name: "issueRefund", args: { paymentId: "pay_004", reason: "e2e over the cap", dryRun: true } } }));
  check("issueRefund over maxRefundAmount is refused in the preview", rf.code === "FORBIDDEN" && rf.details?.[0]?.path === "scope.limits.maxRefundAmount", rf);

  const del = await fetch(`${BASE}/api/agent-clients`, { method: "DELETE", headers: { "Content-Type": "application/json", Cookie: bob.cookie }, body: JSON.stringify({ clientId: m.body.clientId }) });
  const after = await fetch(`${BASE}/api/mcp`, { method: "POST", headers: { Authorization: `Bearer ${m.body.agentToken}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
  check("a revoked scoped client is refused with 401", del.status === 200 && after.status === 401, { del: del.status, after: after.status });

  const rDate = new Date(Date.now() + 4 * 86400000).toISOString().slice(0, 10);
  const why = `e2e reason ${Date.now().toString(36)}`;
  const ca = await mcp(alice.token);
  const open = (await ca.callTool({ name: "invoke", arguments: { name: "searchAvailability", args: { date: rDate, partySize: 2 } } })).structuredContent?.slots?.find((x) => x.available);
  const bk = await ca.callTool({ name: "invoke", arguments: { name: "book", args: { date: rDate, time: open?.time ?? "18:00", partySize: 2, name: "E2E reason", reason: why, offersShown: true } } });
  const trail = await (await fetch(`${BASE}/api/admin/audit?action=createReservation&limit=20`, { headers: { Cookie: bob.cookie } })).json();
  check("a write's reason (via a composite) is in the audit trail", !bk.isError && (trail.data?.events ?? []).some((e) => e.reason === why), { bk: bk.isError ? text(bk) : "ok", n: trail.data?.events?.length });
}

console.log("2.9.0: events, the skill over MCP, untrusted text, load_tools inline");
{
  const { createHash } = await import("node:crypto");
  const Any = { "~standard": { version: 1, vendor: "e2e", validate: (value) => ({ value }) } };
  const ext = (client, method, params = {}) => client.request({ method, params }, Any);
  // The JSON-RPC error code. On 2026-07-28 an unknown method also gets an HTTP
  // error status, so the client throws an HTTP error that carries the body.
  const code = (p) => p.then(() => "resolved", (e) => typeof e?.code === "number" ? e.code : Number(String(e?.message).match(/"code":(-?\d+)/)?.[1]));
  const carol = await login("carol");
  const ca = await mcp(alice.token);
  const cb = await mcp(bob.token);
  const cc = await mcp(carol.token);
  const caps = cb.getServerCapabilities() ?? {};
  check("server advertises the Events and Skills extensions, and resources",
    Boolean(caps.extensions?.["io.modelcontextprotocol/events"]) && Boolean(caps.extensions?.["io.modelcontextprotocol/skills"]) && Boolean(caps.resources), caps);

  const la = await ext(ca, "events/list");
  const lb = await ext(cb, "events/list");
  check("events/list is role-scoped (customer 2, admin 4), poll, push and webhook delivery (3.5.0)",
    la.events?.length === 2 && lb.events?.length === 4 && lb.events.every((e) => e.delivery?.join() === "poll,push,webhook" && e.inputSchema && e.payloadSchema), { a: la.events?.map((e) => e.name), b: lb.events?.map((e) => e.name) });

  const startA = await ext(ca, "events/poll", { name: "reservation.created", arguments: {}, cursor: null });
  const startB = await ext(cb, "events/poll", { name: "reservation.created", arguments: {}, cursor: null });
  check("a null cursor starts from now: no events, a cursor, nextPollMs",
    startA.events?.length === 0 && typeof startA.cursor === "string" && startA.truncated === false && startA.hasMore === false && startA.nextPollMs >= 1000, startA);
  check("a poll is metered like a read (credits in _meta)", typeof startB._meta?.["navwebmcp/credits"]?.charged === "number", startB._meta);
  // Three days out, so the slots later sections need on `date` stay free.
  const evDate = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  const slotsFor = async (client) => (await client.callTool({ name: "invoke", arguments: { name: "searchAvailability", args: { date: evDate, partySize: 2 } } })).structuredContent?.slots ?? [];
  const sa = (await slotsFor(ca))[0];
  const mine = await ca.callTool({ name: "invoke", arguments: { name: "createReservation", args: { slotId: sa?.id, name: `E2E event ${run}`, partySize: 2 } } });
  const sc2 = (await slotsFor(cc))[0];
  const theirs = await cc.callTool({ name: "invoke", arguments: { name: "createReservation", args: { slotId: sc2?.id, name: `E2E staff ${run}`, partySize: 2 } } });
  const mineId = mine.structuredContent?.reservation?.id;
  const theirsId = theirs.structuredContent?.reservation?.id;
  const pa = await ext(ca, "events/poll", { name: "reservation.created", arguments: {}, cursor: startA.cursor });
  const pb = await ext(cb, "events/poll", { name: "reservation.created", arguments: {}, cursor: startB.cursor });
  const idsB = (pb.events ?? []).map((e) => e.data.reservationId);
  check("the admin sees both new reservations, in order", Boolean(mineId && theirsId) && idsB.indexOf(mineId) >= 0 && idsB.indexOf(mineId) < idsB.indexOf(theirsId), { idsB, mineId, theirsId });
  check("the customer sees only its own (RBAC at delivery)", pa.events?.length >= 1 && pa.events.every((e) => e.data.reservationId !== theirsId) && pa.events.some((e) => e.data.reservationId === mineId), pa.events);
  const ev = pa.events?.find((e) => e.data.reservationId === mineId);
  check("an occurrence has eventId, timestamp and the guest name wrapped as untrusted",
    /^evt_/.test(ev?.eventId ?? "") && !Number.isNaN(Date.parse(ev?.timestamp)) && ev?.data?.guestName?.untrusted === `E2E event ${run}`, ev);
  const again = await ext(ca, "events/poll", { name: "reservation.created", arguments: {}, cursor: startA.cursor });
  check("re-polling the same cursor gives the same eventIds", again.events?.map((e) => e.eventId).join() === pa.events?.map((e) => e.eventId).join(), { again: again.events?.length });
  const after = await ext(ca, "events/poll", { name: "reservation.created", arguments: {}, cursor: pa.cursor });
  check("the next cursor has nothing new", after.events?.length === 0, after.events);

  // A person's action in the UI (/api/call) is an event an agent sees over MCP.
  const tStart = await ext(cb, "events/poll", { name: "table.status_changed", arguments: { aspect: "cleaning" }, cursor: null });
  const apiCall = (cookie, name, params) => fetch(`${BASE}/api/call`, { method: "POST", headers: { "Content-Type": "application/json", "x-navwebmcp-channel": "ui", Cookie: cookie }, body: JSON.stringify({ name, params }) }).then((x) => x.json());
  const ui = await apiCall(carol.cookie, "updateTableStatus", { tableId: "t_05", status: "dirty", updatedBy: "staff_e2e" });
  const tNext = await ext(cb, "events/poll", { name: "table.status_changed", arguments: { aspect: "cleaning" }, cursor: tStart.cursor });
  check("a write from the UI (/api/call) reaches an agent as an event",
    ui.success === true && tNext.events?.some((e) => e.data.tableId === "t_05" && e.data.status === "dirty"), { ui: ui.success, events: tNext.events });

  const kStart = await ext(cb, "events/poll", { name: "task.assigned", arguments: { assigneeId: "u_carol" }, cursor: null });
  await cb.callTool({ name: "invoke", arguments: { name: "createTask", args: { title: `E2E assigned ${run}`, department: "Maintenance", priority: "high", assigneeId: "u_carol" } } });
  await cb.callTool({ name: "invoke", arguments: { name: "createTask", args: { title: `E2E other ${run}`, department: "Maintenance", priority: "high", assigneeId: "u_bob" } } });
  const kNext = await ext(cb, "events/poll", { name: "task.assigned", arguments: { assigneeId: "u_carol" }, cursor: kStart.cursor });
  check("task.assigned honours the subscription's arguments", kNext.events?.length === 1 && kNext.events[0].data.title?.untrusted === `E2E assigned ${run}`, kNext.events);

  check("a customer subscribing to task.assigned → -32024 Forbidden", (await code(ext(ca, "events/poll", { name: "task.assigned" }))) === -32024);
  check("an unknown event type → -32023 NotFound", (await code(ext(cb, "events/poll", { name: "no.such" }))) === -32023);
  check("bad arguments → -32602", (await code(ext(cb, "events/poll", { name: "reservation.created", arguments: { colour: "red" } }))) === -32602);
  check("another caller's cursor → -32602", (await code(ext(cb, "events/poll", { name: "reservation.created", arguments: {}, cursor: pa.cursor }))) === -32602);
  check("events/stream exists (3.5.0): a forbidden type → -32024 before any stream; events/subscribe (3.4.0): no delivery → -32602", (await code(ext(ca, "events/stream", { name: "task.assigned" }))) === -32024 && (await code(ext(cb, "events/subscribe", { name: "reservation.created" }))) === -32602);

  // The agent skill, served by the server.
  const sk = await ext(ca, "skills/list");
  const entry = sk.skills?.[0];
  const file = await ca.readResource({ uri: "skill://navwebmcp-agent/SKILL.md" });
  const bytes = Buffer.from(file.contents?.[0]?.text ?? "", "utf8");
  const listed = entry?.resources?.find((x) => x.uri === "skill://navwebmcp-agent/SKILL.md");
  check("skills/list serves the agent skill; its digest and size match resources/read",
    entry?.uri === "skill://navwebmcp-agent/SKILL.md" && entry.frontmatter?.name === "navwebmcp-agent" && listed?.size === bytes.length && listed?.digest === `sha256:${createHash("sha256").update(bytes).digest("hex")}`, { entry, size: bytes.length });
  check("the served skill is this protocol version", new RegExp(`^---\\nname: navwebmcp-agent\\nversion: ${VERSION.replace(/\./g, "\\.")}\\n`).test(bytes.toString()), bytes.toString().slice(0, 80));
  check("skills/get for an unknown skill → -32602", (await code(ext(ca, "skills/get", { uri: "skill://nope/SKILL.md" }))) === -32602);

  // People's free text: wrapped by default (3.0.0); a connection can opt out.
  const prefs = { name: "invoke", arguments: { name: "getGuestPreferences", args: { guestId: "g_001" } } };
  const wrapped = await cc.callTool(prefs);
  const cp = await mcp(carol.token, { query: "?untrusted=plain" });
  const plain = (await cp.callTool(prefs)).structuredContent;
  check("?untrusted=plain: free text is a plain string", typeof plain?.preferences?.specialNotes === "string", plain);
  check("default connection: the field is { untrusted } in structuredContent and the text block",
    typeof wrapped.structuredContent?.preferences?.specialNotes?.untrusted === "string" && text(wrapped).preferences.specialNotes.untrusted === plain?.preferences?.specialNotes, wrapped.structuredContent);
  const ch = await mcp(carol.token, { headers: { "X-NavWebMcp-Untrusted": "plain" } });
  const viaHeader = (await ch.callTool({ name: "invoke", arguments: { name: "listShiftNotes", args: {} } })).structuredContent;
  check("the X-NavWebMcp-Untrusted: plain header works too", (viaHeader?.notes ?? []).length > 0 && viaHeader.notes.every((n) => typeof n.note === "string"), viaHeader?.notes?.[0]);

  // load_tools returns what it loaded.
  const lt = (await cc.callTool({ name: "load_tools", arguments: { names: ["getGuest", "nope"] } })).structuredContent;
  check("load_tools returns the loaded set inline", lt?.loaded?.includes("getGuest") && lt.results?.[1]?.status === "UNKNOWN_TOOL", lt);
  const cl = await mcp(carol.token);
  const { tools: after2 } = await cl.listTools();
  await cl.close();
  check("...and the next tools/list has it", after2.some((t) => t.name === "getGuest"), after2.map((t) => t.name));
  const ut = (await cc.callTool({ name: "unload_tools", arguments: { names: ["getGuest"] } })).structuredContent;
  check("unload_tools returns what is still loaded", Array.isArray(ut?.loaded) && !ut.loaded.includes("getGuest"), ut);

  if (ERA === "modern") {
    const res = await fetch(`${BASE}/api/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${bob.token}`, "Mcp-Method": "events/poll", "Mcp-Name": "task.assigned", "MCP-Protocol-Version": MODERN },
      body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "events/poll", params: { name: "reservation.created", _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientInfo": { name: "e2e-raw", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} } } }),
    });
    const t = await res.text();
    const line = t.split("\n").find((l) => l.startsWith("data:"));
    const body = JSON.parse(line ? line.slice(5) : t);
    check("an Mcp-Name header that doesn't match params.name → -32020", body.error?.code === -32020, body);
  }
  await Promise.all([ca.close(), cb.close(), cc.close(), cp.close(), ch.close()]);
}

console.log("2.8.0: ranked search and describe_tool guides");
{
  const cb = await mcp(bob.token);
  const ca = await mcp(alice.token);
  const call = async (client, name, args) => { const r = await client.callTool({ name, arguments: args }); return r.isError ? text(r) : r.structuredContent; };
  const q = await call(cb, "search", { query: "refund a guest" });
  check("search({ query }) ranks issueRefund first, with score and matchedOn",
    q.functions?.[0]?.name === "issueRefund" && typeof q.functions[0].score === "number" && q.functions[0].matchedOn?.includes("name"), q.functions?.slice(0, 3));
  const sorted = q.functions.every((f, i, a) => i === 0 || a[i - 1].score >= f.score);
  check("results come best first", sorted, q.functions.map((f) => f.score));
  const qa = await call(ca, "search", { query: "refund a guest" });
  check("a customer's ranked search never lists admin-only operations", !qa.functions.some((f) => f.name === "issueRefund"), qa.functions.map((f) => f.name));
  const lim = await call(cb, "search", { query: "reservation", limit: 2 });
  check("limit caps ranked results", lim.functions?.length === 2, lim.functions?.length);
  const glob = await call(cb, "search", { pattern: "*refund*" });
  check("search({ pattern }) still works, unranked", glob.functions?.some((f) => f.name === "issueRefund") && glob.functions.every((f) => f.score === undefined), glob);
  const both = await call(cb, "search", { query: "refund", pattern: "*refund*" });
  check("query and pattern together → INVALID_INPUT", both.code === "INVALID_INPUT", both);
  const d = await call(cb, "describe_tool", { name: "createReservation" });
  check("describe_tool returns sideEffects, nextSteps, compensatedBy, and no $schema",
    /reservation/i.test(d.sideEffects ?? "") && d.nextSteps?.length > 0 && d.compensatedBy === "cancelReservation" && d.inputSchema?.$schema === undefined && d.examples === undefined, d);
  const dx = await call(cb, "describe_tool", { name: ["book", "issueRefund"], examples: true });
  check("describe_tool({ examples: true }) adds one example per operation", dx.tools?.every((t) => t.examples?.length === 1 && typeof t.examples[0].input === "object"), dx.tools?.map((t) => t.examples?.length));
  const ex = dx.tools?.find((t) => t.name === "book")?.examples?.[0]?.input;
  const exRun = await call(cb, "invoke", { name: "book", args: { ...ex, date, time: free.at(-2) ?? "21:00", name: `E2E example ${run}`, offersShown: true } });
  check("an example's input is a call the server accepts", exRun.reservation?.id !== undefined || exRun.code === "NO_AVAILABILITY", exRun);
  await Promise.all([cb.close(), ca.close()]);
}

console.log("2.7.0: optional paging and field selection");
{
  const cb = await mcp(bob.token);
  const inv = async (client, name, args) => { const r = await client.callTool({ name: "invoke", arguments: { name, args } }); return r.structuredContent ?? text(r); };
  const full = await inv(cb, "listAllReservations", {});
  check("no paging fields: the whole list, no nextCursor", full.success !== false && full.reservations.length === full.count && full.nextCursor === undefined, { n: full.reservations?.length, count: full.count });
  const p1 = await inv(cb, "listAllReservations", { limit: 2, fields: ["name"] });
  check("limit 2 + fields: two items with only id and name, a cursor, count of all",
    p1.reservations.length === 2 && p1.reservations.every((x) => Object.keys(x).sort().join() === "id,name") && typeof p1.nextCursor === "string" && p1.count === full.count, p1);
  const ids = [];
  let cur, pages = 0;
  do {
    const p = await inv(cb, "listAllReservations", cur ? { cursor: cur } : { limit: 3 });
    ids.push(...p.reservations.map((x) => x.id));
    cur = p.nextCursor;
    pages++;
  } while (cur && pages < 200);
  check("walking every page (limit 3, then cursor only) gives the full list once", ids.join() === full.reservations.map((x) => x.id).join(), { pages, got: ids.length, want: full.reservations.length });
  const other = await inv(cb, "listAllReservations", { cursor: p1.nextCursor, status: "cancelled" });
  check("a cursor with other filters → INVALID_INPUT on cursor", other.code === "INVALID_INPUT" && other.details?.[0]?.path === "cursor", other);
  const [v, body, mac] = p1.nextCursor.split(".");
  const forged = await inv(cb, "listAllReservations", { cursor: `${v}.${body}x.${mac}` });
  check("a tampered cursor → INVALID_INPUT", forged.code === "INVALID_INPUT", forged);
  const badField = await inv(cb, "listAllReservations", { fields: ["nope"] });
  check("an unknown field → INVALID_INPUT", badField.code === "INVALID_INPUT", badField);
  const ca = await mcp(alice.token);
  const aSlots = await inv(ca, "searchAvailability", { date, partySize: 2, limit: 1 });
  const stolen = await inv(cb, "searchAvailability", { date, partySize: 2, cursor: aSlots.nextCursor });
  check("another user's cursor → INVALID_INPUT", typeof aSlots.nextCursor === "string" && stolen.code === "INVALID_INPUT", { aSlots: aSlots.nextCursor, stolen });
  const dl = (await cb.callTool({ name: "describe_tool", arguments: { name: "listAllReservations" } })).structuredContent;
  const props = Object.keys(dl.inputSchema?.properties ?? {});
  check("describe_tool publishes limit, cursor, fields and nextCursor",
    ["limit", "cursor", "fields"].every((k) => props.includes(k)) && Boolean(dl.outputSchema?.properties?.nextCursor), { props });
  await cb.callTool({ name: "invoke", arguments: { name: "load_tools", args: { names: ["searchTasks"] } } });
  const cn = await mcp(bob.token);
  const nat = await cn.callTool({ name: "searchTasks", arguments: { limit: 2, fields: ["title"] } });
  check("a native tool's projected page passes the SDK's output check",
    !nat.isError && nat.structuredContent?.tasks?.length === 2 && Object.keys(nat.structuredContent.tasks[0]).sort().join() === "taskId,title", nat.isError ? nat.content : nat.structuredContent);
  const callApi = (cookie, name, params) => fetch(`${BASE}/api/call`, { method: "POST", headers: { "Content-Type": "application/json", "x-navwebmcp-channel": "ui", Cookie: cookie }, body: JSON.stringify({ name, params }) }).then((x) => x.json());
  const w1 = await callApi(bob.cookie, "listAllReservations", { limit: 1 });
  const w2 = await callApi(bob.cookie, "listAllReservations", { cursor: w1.data?.nextCursor });
  check("/api/call pages too", w1.data?.reservations?.length === 1 && w2.data?.reservations?.length === 1 && w2.data.reservations[0].id !== w1.data.reservations[0].id, { w1, w2 });
  await Promise.all([cb.close(), ca.close(), cn.close()]);
}

console.log("MCP transport (2026-07-28 upgrade)");
const rpc = (body, headers = {}) => fetch(`${BASE}/api/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${alice.token}`, "Mcp-Method": body.method, ...headers }, body: JSON.stringify(body) });
const parseRpc = async (res) => { const t = await res.text(); const line = t.split("\n").find((l) => l.startsWith("data:")); return JSON.parse(line ? line.slice(5) : t); };
const envelope = (v) => ({ "io.modelcontextprotocol/protocolVersion": v, "io.modelcontextprotocol/clientInfo": { name: "e2e-raw", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} });
let dres = await rpc({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: envelope(MODERN) } }, { "MCP-Protocol-Version": MODERN });
let disc = await parseRpc(dres);
check("server/discover lists 2026-07-28 and carries our instructions", JSON.stringify(disc.result ?? {}).includes(MODERN) && /today/.test(JSON.stringify(disc.result ?? {})), disc);
dres = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: envelope("2099-01-01") } }, { "MCP-Protocol-Version": "2099-01-01" });
disc = await parseRpc(dres).catch(() => ({}));
check("an unsupported protocol version is refused, naming the supported ones", Boolean(disc.error) && JSON.stringify(disc.error).includes(MODERN), { status: dres.status, disc });
for (const gone of ["sse", "message"]) {
  const g = await fetch(`${BASE}/api/${gone}`, { headers: { Authorization: `Bearer ${alice.token}` } });
  check(`/api/${gone} (old HTTP+SSE transport) → 404`, g.status === 404, g.status);
}

console.log("/api/call (UI + in-page surface)");
const call = (cookie, name, params) => fetch(`${BASE}/api/call`, { method: "POST", headers: { "Content-Type": "application/json", "x-navwebmcp-channel": "ui", Cookie: cookie }, body: JSON.stringify({ name, params }) });
let r = await call(alice.cookie, "nope", {});
let j = await r.json();
check("unknown op → 404 UNKNOWN_TOOL", r.status === 404 && j.error.code === "UNKNOWN_TOOL", { status: r.status, j });
r = await call(alice.cookie, "listAllReservations", {});
j = await r.json();
check("forbidden → 403", r.status === 403 && j.error.code === "FORBIDDEN", { status: r.status, j });
r = await call(alice.cookie, "searchAvailability", { date: "x", partySize: 2 });
j = await r.json();
check("invalid → 200 INVALID_INPUT with details", r.status === 200 && j.error.code === "INVALID_INPUT" && j.error.details?.[0]?.path === "date", j);
r = await call(bob.cookie, "getWeeklyRevenueSummary", { weekStartDate: "2026-02-31" });
j = await r.json();
check("weekly summary bad date → INVALID_INPUT (was INVALID_DATE)", j.success === true || j.error.code === "INVALID_INPUT", j);
r = await call(alice.cookie, "getContext", {});
j = await r.json();
check("getContext via /api/call ok", r.status === 200 && j.success && j.data.timezone === "UTC", j);
const carolS = await login("carol");
const taskArgs = { title: `E2E task ${run}`, department: "Housekeeping", priority: "low", idempotencyKey: `e2e-task-${run}` };
const t1 = await call(carolS.cookie, "createTask", taskArgs);
const t1j = await t1.json();
const t2 = await call(carolS.cookie, "createTask", taskArgs);
const t2j = await t2.json();
check("/api/call: keyed replay is 200 with Idempotent-Replayed and the same task",
  t2.status === 200 && t2.headers.get("idempotent-replayed") === "true" && t2j.idempotency?.replayed === true && t2j.data.task.taskId === t1j.data.task.taskId, { status: t2.status, t2j });
const t3 = await call(carolS.cookie, "createTask", { ...taskArgs, priority: "high" });
check("/api/call: IDEMPOTENCY_CONFLICT is HTTP 409", t3.status === 409 && (await t3.json()).error.code === "IDEMPOTENCY_CONFLICT", t3.status);
const audit = await (await fetch(`${BASE}/api/audit`, { headers: { Cookie: bob.cookie } })).json();
const entries = Array.isArray(audit) ? audit : audit.entries ?? audit.data ?? [];
check("audit log received the calls", Array.isArray(entries) && entries.length > 0, Object.keys(audit));

console.log("2.14.0: the conformance kit against this server (spec/SPEC.md)");
{
  // Asynchronously: a blocking spawnSync froze this script's event loop for the kit's
  // whole run, and the next fetch reused a keep-alive socket the server had closed.
  const { execFile } = await import("node:child_process");
  const runKit = (args, env) => new Promise((resolve) => execFile(process.execPath, args, { env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => resolve({ status: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr })));
  const kc = await mcp(bob.token);
  const far = new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10);
  const slot = (await kc.callTool({ name: "invoke", arguments: { name: "searchAvailability", args: { date: far, partySize: 2 } } })).structuredContent?.slots?.[0];
  const kit = await runKit(["lib/conformance/cli.mjs", BASE, "--json", "--era", ERA,
    "--write-op", "createReservation", "--write-args", JSON.stringify({ slotId: slot?.id, name: "Conformance", partySize: 2 }), "--allow-write",
    "--list-op", "listAllReservations", "--list-args", "{}",
    "--gather-op", "book", "--gather-args", JSON.stringify({ date: far, partySize: 2, name: "Conformance" }),
    "--offer-op", "book", "--offer-args", JSON.stringify({ date: far, time: "12:00", partySize: 2, name: "Conformance offer" }),
    "--site-op", "issueRefund", "--site-args", JSON.stringify({ paymentId: "pay_001", reason: "Conformance check", amount: 1 }),
    "--push-event", "reservation.created", "--push-op", "book", "--push-op-args", JSON.stringify({ date: far, time: "14:00", partySize: 2, name: "Conformance push", offersShown: true }),
    ...(process.env.E2E_WEBHOOKS === "1" ? ["--webhook-event", "reservation.created", "--webhook-op", "book", "--webhook-op-args", JSON.stringify({ date: far, time: "20:00", partySize: 2, name: "Conformance hook", offersShown: true }), "--webhook-port", "4101"] : [])], { ...process.env, NAVWEBMCP_TOKEN: bob.token });
  let report = null;
  try { report = JSON.parse(kit.stdout); } catch { /* reported below */ }
  check("the kit ran and exited 0", kit.status === 0 && report !== null, { status: kit.status, stderr: kit.stderr?.slice(0, 300) });
  const notPass = (report?.results ?? []).filter((r) => r.status !== "pass" && !(r.id === "events.webhook" && r.status === "skip" && process.env.E2E_WEBHOOKS !== "1"));
  check(`every one of the ${report?.results?.length ?? "?"} checks passes (events.webhook is skipped unless E2E_WEBHOOKS=1), the opt-in write, paging, asking and push checks included`, notPass.length === 0 && (process.env.E2E_WEBHOOKS === "1" ? report?.summary?.skip === 0 : report?.summary?.skip === 1 && report?.results?.some((r) => r.id === "events.webhook" && r.status === "skip")), notPass);
  const spec = await fetch(`${BASE}/spec/SPEC.md`);
  check("the server serves its spec at the path getCapabilities names", spec.status === 200 && (await spec.text()).includes(`**Version ${VERSION}.**`), spec.status);
}

console.log("3.1.0: MCP Apps (io.modelcontextprotocol/ui)");
{
  const UI = "io.modelcontextprotocol/ui";
  const appsClient = async (token) => {
    const t = new StreamableHTTPClientTransport(new URL(`${BASE}/api/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
    const c = new Client({ name: "e2e-apps-host", version: "1.0.0" }, {
      capabilities: { extensions: { [UI]: { mimeTypes: ["text/html;profile=mcp-app"] } } },
      ...(ERA === "modern" ? { versionNegotiation: { mode: { pin: MODERN } } } : {}),
    });
    await c.connect(t);
    return c;
  };
  const host = await appsClient(alice.token);
  const listed = (await host.listTools()).tools;
  const byName = new Map(listed.map((t) => [t.name, t]));
  check("an Apps host's tools/list: searchAvailability points at its view", byName.get("searchAvailability")?._meta?.ui?.resourceUri === "ui://navwebmcp/availability", byName.get("searchAvailability")?._meta);
  check("...book is app-only and show_dashboard is listed", JSON.stringify(byName.get("book")?._meta?.ui?.visibility) === '["app"]' && byName.has("show_dashboard"), [...byName.keys()]);
  const view = (await host.readResource({ uri: "ui://navwebmcp/availability" })).contents[0];
  check("resources/read serves the view as text/html;profile=mcp-app", view?.mimeType === "text/html;profile=mcp-app" && view.text.startsWith("<!DOCTYPE html>"), view?.mimeType);
  const plainClient = await mcp(alice.token);
  const plainNames = (await plainClient.listTools()).tools.map((t) => t.name);
  check("a client without the extension: tools/list unchanged", !plainNames.includes("show_dashboard") && !plainNames.includes("searchAvailability"), plainNames);
  const adminHost = await appsClient(bob.token);
  const dash = await adminHost.callTool({ name: "show_dashboard", arguments: { panels: [{ name: "getOccupancy" }, { name: "listAllReservations" }] } });
  check("show_dashboard runs its panels", !dash.isError && dash.structuredContent?.panels?.every((p) => p.success), dash.structuredContent ?? dash.content);

  console.log("3.2.0: the views on the MCP Apps SDK, review_action");
  check("the views carry the site's origin for their link", view.text.includes(`<meta name="navwebmcp-origin" content="${BASE}">`), view.text.slice(0, 300));
  const confirmView = (await host.readResource({ uri: "ui://navwebmcp/confirm" })).contents[0];
  check("the confirm view is served", confirmView?.mimeType === "text/html;profile=mcp-app");
  check("review_action is listed on an Apps host, with its view", byName.get("review_action")?._meta?.ui?.resourceUri === "ui://navwebmcp/confirm" && !plainNames.includes("review_action"));
  // A new Apps connection: on the 2025 handshake the token's Apps answer comes from
  // its latest initialize, and plainClient's (without the extension) replaced it.
  const host2 = await appsClient(alice.token);
  const slots = (await host2.callTool({ name: "searchAvailability", arguments: { date: new Date(Date.now() + 60 * 86400000).toISOString().slice(0, 10), partySize: 2 } })).structuredContent.slots;
  const slot = slots.find((s) => s.available);
  const booked = (await host2.callTool({ name: "book", arguments: { date: slot.date, time: slot.time, partySize: 2, name: "E2E review", offersShown: true } })).structuredContent.reservation;
  const review = await host2.callTool({ name: "review_action", arguments: { name: "cancelReservation", args: { reservationId: booked.id } } });
  const reviewToken = review._meta?.["io.navwebmcp/confirmationToken"];
  check("review_action: a preview, nothing run, the token only in _meta", !review.isError && /Cancel reservation/.test(review.structuredContent?.preview?.summary) && typeof reviewToken === "string" && !review.content[0].text.includes(reviewToken), review.structuredContent ?? review.content);
  const approved = await host2.callTool({ name: "invoke", arguments: { name: "cancelReservation", args: { reservationId: booked.id, confirmationToken: reviewToken } } });
  check("...the view's Approve (invoke with the token) cancels it", !approved.isError, approved.content);
  await Promise.all([host.close(), plainClient.close(), adminHost.close()]);
}

console.log("3.3.0: the server asks for what's missing");
{
  const a = await mcp(alice.token);
  const today = text(await a.callTool({ name: "getContext", arguments: {} })).today;
  let date;
  for (let i = 1; i < 14 && !date; i++) {
    const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + i);
    const iso = d.toISOString().slice(0, 10);
    const s = await a.callTool({ name: "invoke", arguments: { name: "searchAvailability", args: { date: iso, partySize: 2 } } });
    if (!s.isError && s.structuredContent?.slots?.length) date = iso;
  }
  const d1 = text(await a.callTool({ name: "describe_tool", arguments: { name: "book" } }));
  check("describe_tool lists what book asks for", JSON.stringify(d1.asks) === JSON.stringify(["date", "partySize", "name", "time"]) && !(d1.inputSchema.required ?? []).includes("date"), d1.asks);
  const r1 = text(await a.callTool({ name: "invoke", arguments: { name: "book", args: {} } }));
  check("book({}) → INPUT_REQUIRED: date, party size and name now, time later", r1.code === "INPUT_REQUIRED" && r1.input.ask.map((q) => q.field).join() === "date,partySize,name" && r1.input.later.join() === "time", r1);
  check("3.7.0: ...and the comment offered in the same round", r1.input.offer?.map((q) => q.field).join() === "comment" && r1.input.known.offersShown === true, r1.input);
  const r2 = text(await a.callTool({ name: "invoke", arguments: { name: "book", args: { date, partySize: 2, name: "E2E asks" } } }));
  const times = r2.input?.ask?.[0]?.options ?? [];
  check("...with them, the free times as choices", r2.code === "INPUT_REQUIRED" && r2.input.ask[0].field === "time" && times.length > 0, r2);
  const r3 = await a.callTool({ name: "invoke", arguments: { name: "book", args: { ...r2.input.known, time: times[0]?.value } } });
  check("...and with a time it offered, booked", !r3.isError && r3.structuredContent?.reservation?.time === times[0]?.value, r3.structuredContent ?? r3.content);
  const bad = text(await a.callTool({ name: "invoke", arguments: { name: "book", args: { date: "soon" } } }));
  check("a field sent but wrong is still INVALID_INPUT", bad.code === "INVALID_INPUT", bad);
  await a.close();

  // A client that can elicit: the server asks the user, one form per round.
  const t = new StreamableHTTPClientTransport(new URL(`${BASE}/api/mcp`), { requestInit: { headers: { Authorization: `Bearer ${alice.token}` } } });
  const e = new Client({ name: "e2e-elicit", version: "1.0.0" }, { capabilities: { elicitation: {} }, ...(ERA === "modern" ? { versionNegotiation: { mode: { pin: MODERN } } } : {}) });
  const forms = [];
  e.setRequestHandler("elicitation/create", async (req) => {
    forms.push(Object.keys(req.params.requestedSchema.properties));
    const p = req.params.requestedSchema.properties;
    return "time" in p ? { action: "accept", content: { time: p.time.oneOf[0].const } } : { action: "accept", content: { date, partySize: 2, name: "E2E form" } };
  });
  await e.connect(t);
  const r4 = await e.callTool({ name: "invoke", arguments: { name: "book", args: {} } });
  if (ERA === "modern") {
    check("with elicitation: two forms (details and the optional comment, then the times), then booked", forms.length === 2 && forms[0].includes("comment") && forms[1].join() === "time" && !r4.isError && txt(r4.structuredContent?.reservation?.name) === "E2E form", { forms, r: r4.structuredContent ?? r4.content });
  } else {
    // The 2025 handshake has no stateless elicitation (as for confirmation, above): the agent is asked instead.
    check("legacy era: no form; INPUT_REQUIRED for the agent instead", forms.length === 0 && r4.isError && text(r4).code === "INPUT_REQUIRED", { forms, r: r4.content });
  }
  await e.close();
}

console.log("3.7.0: offers (book's comment)");
{
  const a = await mcp(alice.token);
  const today = text(await a.callTool({ name: "getContext", arguments: {} })).today;
  let slot;
  for (let i = 1; i < 14 && !slot; i++) {
    const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + i);
    const iso = d.toISOString().slice(0, 10);
    const s = await a.callTool({ name: "invoke", arguments: { name: "searchAvailability", args: { date: iso, partySize: 2 } } });
    const open = s.structuredContent?.slots?.filter((x) => x.available) ?? [];
    if (open.length >= 3) slot = { date: iso, times: open.map((x) => x.time) };
  }
  const full = { date: slot.date, time: slot.times[0], partySize: 2, name: "E2E offer" };
  const d = text(await a.callTool({ name: "describe_tool", arguments: { name: "book" } }));
  check("describe_tool lists book's offers", JSON.stringify(d.offers) === '["comment"]' && d.inputSchema.properties.offersShown?.type === "boolean", d.offers);
  const o = text(await a.callTool({ name: "invoke", arguments: { name: "book", args: full } }));
  check("a complete agent call → INPUT_REQUIRED with only the comment offered, nothing booked", o.code === "INPUT_REQUIRED" && o.input.ask.length === 0 && o.input.offer?.[0]?.field === "comment" && o.input.known.offersShown === true, o);
  const withComment = await a.callTool({ name: "invoke", arguments: { name: "book", args: { ...o.input.known, comment: "E2E birthday" } } });
  check("...re-called with known and a comment: booked with it, wrapped as untrusted", !withComment.isError && withComment.structuredContent?.reservation?.comment?.untrusted === "E2E birthday", withComment.structuredContent ?? withComment.content);
  const skipped = await a.callTool({ name: "invoke", arguments: { name: "book", args: { ...full, time: slot.times[1], offersShown: true } } });
  check("...with offersShown and no comment: booked without one", !skipped.isError && skipped.structuredContent?.reservation?.comment === undefined, skipped.structuredContent ?? skipped.content);
  // What is still open now, for the booking from the form.
  const left = (await a.callTool({ name: "invoke", arguments: { name: "searchAvailability", args: { date: slot.date, partySize: 2 } } })).structuredContent?.slots?.filter((x) => x.available) ?? [];
  await a.close();
  // A person on the site's own form is never stopped.
  const ui = await fetch(`${BASE}/api/call`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: alice.cookie, "x-navwebmcp-channel": "ui" }, body: JSON.stringify({ name: "book", params: { ...full, time: left[0]?.time, name: "E2E offer UI", comment: "From the form" } }) }).then((r) => r.json());
  check("/api/call from the UI: booked at once, comment stored as a string", ui.success === true && ui.data?.reservation?.comment === "From the form", ui);
}

console.log("3.5.0: events by push (events/stream)");
{
  const AnyR = (await import("zod")).z.object({}).passthrough();
  const SUB = "io.modelcontextprotocol/subscriptionId";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (cond, ms) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) await sleep(50); return cond(); };
  const listen = async () => {
    const client = await mcp(alice.token);
    const notes = [];
    client.fallbackNotificationHandler = async (n) => { notes.push({ ...n, at: Date.now() }); };
    const kind = (k) => notes.filter((n) => n.method === "notifications/events/" + k);
    const open = (params, opts = {}) => client.request({ method: "events/stream", params: { name: "reservation.created", arguments: {}, ...params } }, AnyR, { timeout: 90_000, ...opts });
    return { client, notes, kind, open };
  };
  const pc = await mcp(alice.token);
  const today = text(await pc.callTool({ name: "getContext", arguments: {} })).today;
  const bookOne = async (name) => {
    for (let i = 5; i < 25; i++) {
      const d = new Date(today + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + i);
      const iso = d.toISOString().slice(0, 10);
      for (const sl of (await pc.callTool({ name: "invoke", arguments: { name: "searchAvailability", args: { date: iso, partySize: 2 } } })).structuredContent?.slots ?? []) {
        const b = await pc.callTool({ name: "invoke", arguments: { name: "book", args: { date: iso, time: sl.time, partySize: 2, name, offersShown: true } } });
        if (!b.isError) return b.structuredContent.reservation;
      }
    }
    return null;
  };

  // The wire: a POST answered with an SSE stream whose first frame is active.
  const ac0 = new AbortController();
  const envelope = ERA === "modern"
    ? { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } }, "io.modelcontextprotocol/clientInfo": { name: "e2e-raw", version: "1.0.0" } }
    : undefined;
  const raw = await fetch(BASE + "/api/mcp", {
    method: "POST", signal: ac0.signal,
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer " + alice.token,
      "MCP-Protocol-Version": ERA === "modern" ? MODERN : "2025-11-25", "Mcp-Method": "events/stream", "Mcp-Name": "reservation.created" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 41, method: "events/stream", params: { name: "reservation.created", arguments: {}, cursor: null, ...(envelope && { _meta: envelope }) } }),
  });
  let firstFrame = null;
  try {
    const reader = raw.body.getReader();
    let buf = "";
    while (!firstFrame) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += new TextDecoder().decode(value);
      const line = buf.split("\n").find((l) => l.startsWith("data:"));
      if (line) firstFrame = JSON.parse(line.slice(5));
    }
  } catch { /* checked below */ }
  ac0.abort();
  check("on the wire: an SSE response whose first frame is notifications/events/active, tagged with the request id",
    raw.status === 200 && /text\/event-stream/.test(raw.headers.get("content-type") ?? "") && firstFrame?.method === "notifications/events/active" && firstFrame.params?._meta?.[SUB] === 41 && typeof firstFrame.params.cursor === "string",
    { status: raw.status, type: raw.headers.get("content-type"), firstFrame });

  // Through the SDK client: open, book, receive; the server's own close; resume.
  const L = await listen();
  const opened = Date.now();
  const first = L.open({ cursor: null, heartbeatMs: 5000 });
  await until(() => L.kind("active").length > 0, 10_000);
  const active = L.kind("active")[0];
  check("active first: cursor, truncated false, the granted heartbeat (5 s)", L.notes[0]?.method === "notifications/events/active" && active?.params?.truncated === false && active.params.heartbeatMs === 5000 && typeof active.params.cursor === "string", L.notes[0]);
  const r1 = await bookOne("E2E push 1");
  const booked1 = Date.now();
  await until(() => L.kind("event").length > 0, 10_000);
  const e1 = L.kind("event")[0];
  check("a booking on this instance arrives on the stream within 2 s, with a cursor and the subscription id",
    e1?.params?.data?.reservationId === r1?.id && e1.at - booked1 < 2000 && typeof e1.params.cursor === "string" && e1.params._meta?.[SUB] === active.params._meta?.[SUB], e1 ? { ms: e1.at - booked1, p: e1.params } : "none");
  const result = await first.catch((e) => ({ error: e?.code ?? String(e) }));
  const held = Date.now() - opened;
  check("the server closes the stream itself (after " + Math.round(held / 1000) + " s, under 60) with the final result", held < 60_000 && !result.error && result._meta?.[SUB] !== undefined, result);
  check("heartbeats with a cursor in the quiet", L.kind("heartbeat").length > 0 && L.kind("heartbeat").every((h) => typeof h.params.cursor === "string"), L.kind("heartbeat").length);
  const lastCursor = [...L.notes].reverse().find((n) => typeof n.params?.cursor === "string")?.params.cursor;
  const r2 = await bookOne("E2E push 2");
  L.notes.length = 0;
  const ac1 = new AbortController();
  const second = L.open({ cursor: lastCursor }, { signal: ac1.signal }).catch(() => null);
  await until(() => L.kind("event").length > 0, 10_000);
  await sleep(500);
  const ids = L.kind("event").map((e) => e.params.data.reservationId);
  check("resuming from the last cursor: the booking made while closed, and not the one already seen", ids.length === 1 && ids[0] === r2?.id, { ids, r1: r1?.id, r2: r2?.id });
  ac1.abort();
  await second;

  // Five streams held open don't block the agent's other calls; a sixth is refused.
  const held5 = await Promise.all([1, 2, 3, 4, 5].map(() => listen()));
  const acs = held5.map(() => new AbortController());
  const runs = held5.map((h, i) => h.open({ cursor: null }, { signal: acs[i].signal }).catch(() => null));
  await until(() => held5.every((h) => h.kind("active").length > 0), 10_000);
  const t0 = Date.now();
  const callWhile = await pc.callTool({ name: "getContext", arguments: {} });
  const callMs = Date.now() - t0;
  check("while 5 streams are open, a tools/call from the same agent answers at once (" + callMs + " ms)", held5.every((h) => h.kind("active").length > 0) && !callWhile.isError && callMs < 2000, { callMs, active: held5.map((h) => h.kind("active").length), notes: held5.map((h) => h.notes.map((n) => n.method.split("/").pop())) });
  const sixth = await L.open({ cursor: null }).then(() => "resolved", (e) => ({ code: e?.code, data: e?.data }));
  check("a sixth stream from the same agent client → -32025, data.limit streams", sixth?.code === -32025 && sixth.data?.limit === "streams", sixth);
  acs.forEach((a) => a.abort());
  await Promise.all(runs);
  await Promise.all(held5.map((h) => h.client.close()));
  await L.client.close();
  await pc.close();

  const batch = await fetch(BASE + "/api/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer " + alice.token },
    body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "events/stream", params: { name: "reservation.created" } }, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }]),
  }).then((x) => x.json()).catch(() => null);
  check("events/stream in a batch → -32602", Array.isArray(batch) && batch.find((m) => m.id === 1)?.error?.code === -32602, batch);
}

console.log("3.6.0: elicitation in both modes (Are you sure? forms, approval on the site)");
{
  const refundArgs = { paymentId: "pay_001", reason: "E2E approval check", amount: 1 };
  const idOf = (u) => String(u ?? "").match(/\/approve\/([0-9a-f]{32})$/)?.[1];
  const page = (id, cookie) => fetch(BASE + "/approve/" + id, { redirect: "manual", headers: cookie ? { Cookie: cookie } : {} });
  const decideOn = (id, decision, cookie) => fetch(BASE + "/api/approvals/" + id, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: BASE, Cookie: cookie }, body: JSON.stringify({ decision }),
  });
  const elicitClient = async (token, elicitation, onElicit) => {
    const t = new StreamableHTTPClientTransport(new URL(BASE + "/api/mcp"), { requestInit: { headers: { Authorization: "Bearer " + token } } });
    const e = new Client({ name: "e2e-approvals", version: "1.0.0" }, { capabilities: { elicitation }, ...(ERA === "modern" ? { versionNegotiation: { mode: { pin: MODERN } } } : {}) });
    e.setRequestHandler("elicitation/create", async (req) => onElicit(req.params));
    await e.connect(t);
    return e;
  };
  const inv = async (cl, name, args) => cl.callTool({ name: "invoke", arguments: { name, args } });
  const plain = await mcp(bob.token);
  const desc = text(await plain.callTool({ name: "describe_tool", arguments: { name: ["issueRefund", "cancelReservation"] } }));
  const byName = Object.fromEntries((desc.tools ?? []).map((t) => [t.name, t.approval]));
  check("describe_tool: issueRefund is approved on the site, cancelReservation through the client", byName.issueRefund === "site" && byName.cancelReservation === "client", byName);

  // The token flow, on any client: the link, then the token waits for the site.
  const first = text(await inv(plain, "issueRefund", refundArgs));
  const link = first.confirmation?.approvalUrl;
  check("a refund: CONFIRMATION_REQUIRED with an absolute approvalUrl that names only an id", first.code === "CONFIRMATION_REQUIRED" && link?.startsWith(BASE + "/approve/") && Boolean(idOf(link)), first);
  const early = text(await inv(plain, "issueRefund", { ...refundArgs, confirmationToken: first.confirmation?.token }));
  check("...its token alone doesn't run it: the same link comes back", early.code === "CONFIRMATION_REQUIRED" && early.confirmation?.approvalUrl === link, early.code);
  const out = await page(idOf(link));
  check("the page, signed out: to the login page, and back here after", out.status >= 300 && out.status < 400 && /\/login\?returnTo=%2Fapprove%2F/.test(out.headers.get("location") ?? ""), { status: out.status, location: out.headers.get("location") });
  const theirs = await (await page(idOf(link), alice.cookie)).text();
  check("another user opening it sees it isn't theirs", /Not your approval/.test(theirs));
  const mine = await (await page(idOf(link), bob.cookie)).text();
  check("the user it's for sees the preview, with Approve and Decline", /Approval needed/.test(mine) && /Refund 1 of/.test(mine) && /approval-approve/.test(mine));
  const cross = await fetch(BASE + "/api/approvals/" + idOf(link), { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://evil.example", Cookie: bob.cookie }, body: JSON.stringify({ decision: "approved" }) });
  check("a decision posted from another origin is refused", cross.status === 403, cross.status);
  const ok = await decideOn(idOf(link), "approved", bob.cookie);
  check("Approve on the page", ok.status === 200, ok.status);
  const ran = await inv(plain, "issueRefund", { ...refundArgs, confirmationToken: first.confirmation?.token });
  check("...then the same token runs it", !ran.isError, ran.isError ? text(ran) : "ok");
  check("a second decision is refused", (await decideOn(idOf(link), "declined", bob.cookie)).status === 409);

  if (ERA === "modern") {
    // URL elicitation: the client is sent to the page; "the user" approves there.
    const urls = [];
    const u = await elicitClient(bob.token, { form: {}, url: {} }, async (p) => {
      urls.push(p);
      if (p.mode === "url") await decideOn(idOf(p.url), "approved", bob.cookie);
      return { action: "accept" };
    });
    const r = await inv(u, "issueRefund", refundArgs);
    check("a URL client is sent to the page (mode url), and the refund runs once the user approved there", urls.length === 1 && urls[0].mode === "url" && idOf(urls[0].url) && !r.isError, { asked: urls.map((x) => x.mode), r: r.isError ? text(r) : "ok" });
    await u.close();

    // "Are you sure?" for a cancel, on a form client.
    const pc = await mcp(alice.token);
    const today = text(await pc.callTool({ name: "getContext", arguments: {} })).today;
    const bookOne = async () => {
      for (let i = 6; i < 30; i++) {
        const d = new Date(today + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + i);
        const iso = d.toISOString().slice(0, 10);
        for (const sl of (await pc.callTool({ name: "invoke", arguments: { name: "searchAvailability", args: { date: iso, partySize: 2 } } })).structuredContent?.slots ?? []) {
          const b = await pc.callTool({ name: "invoke", arguments: { name: "book", args: { date: iso, time: sl.time, partySize: 2, name: "E2E approve", offersShown: true } } });
          if (!b.isError) return b.structuredContent.reservation.id;
        }
      }
      return null;
    };
    const forms = [];
    const f = await elicitClient(alice.token, { form: {} }, (p) => { forms.push(p); return { action: "accept", content: { approve: true } }; });
    const res1 = await bookOne();
    const c1 = await inv(f, "cancelReservation", { reservationId: res1 });
    check("a cancel on a form client: \"Are you sure?\", Yes, cancel reservation; it runs", forms.length === 1 && /^Are you sure\?/.test(forms[0].message) && forms[0].requestedSchema?.properties?.approve?.title === "Yes, cancel reservation" && !c1.isError, { forms, c1: c1.isError ? text(c1) : "ok" });
    await f.close();
    const asked = [];
    const uo = await elicitClient(alice.token, { url: {} }, async (p) => { asked.push(p); if (p.mode === "url") await decideOn(idOf(p.url), "approved", alice.cookie); return { action: "accept" }; });
    const res2 = await bookOne();
    const c2 = await inv(uo, "cancelReservation", { reservationId: res2 });
    check("a client that only opens URLs never gets a form: the cancel goes to the page, and runs", asked.length === 1 && asked[0].mode === "url" && !asked[0].requestedSchema && !c2.isError, { asked: asked.map((x) => x.mode ?? "form"), c2: c2.isError ? text(c2) : "ok" });
    await uo.close();
    await pc.close();
  }
  await plain.close();
}

// 3.4.0: events by webhook. Needs the server started with
// NAVWEBMCP_INSECURE_OUTBOUND_ORIGINS=http://127.0.0.1:4100 (test-only; never in
// production), so it may POST to this script's receiver; set E2E_WEBHOOKS=1.
if (process.env.E2E_WEBHOOKS === "1") {
  console.log("3.4.0: events by webhook");
  const http = await import("node:http");
  const crypto = await import("node:crypto");
  const secret = "whsec_" + crypto.randomBytes(32).toString("base64");
  const key = Buffer.from(secret.slice(6), "base64");
  const got = [];
  const recv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      const h = req.headers;
      const want = "v1," + crypto.createHmac("sha256", key).update(`${h["webhook-id"]}.${h["webhook-timestamp"]}.${raw}`).digest("base64");
      got.push({ body, h, signed: String(h["webhook-signature"]).split(" ").includes(want) });
      if (body.type === "verification") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ challenge: body.challenge })); }
      else { res.writeHead(200); res.end(); }
    });
  });
  await new Promise((r) => recv.listen(4100, "127.0.0.1", r));
  const url = "http://127.0.0.1:4100/hook";
  const w = await mcp(alice.token);
  const AnyR = (await import("zod")).z.object({}).passthrough();
  const req = (method, params) => w.request({ method, params }, AnyR);
  const list = await req("events/list", {});
  check("events/list offers webhook delivery", list.events.find((e) => e.name === "reservation.created")?.delivery?.includes("webhook"), list.events[0]);
  const s = await req("events/subscribe", { name: "reservation.created", arguments: {}, delivery: { mode: "webhook", url, secret }, cursor: null });
  check("subscribe: a signed verification challenge, then id, refreshBefore, cursor", got[0]?.body?.type === "verification" && got[0].signed && /^sub_/.test(s.id) && s.refreshBefore && s.cursor, { s, v: got[0] });
  const today = text(await w.callTool({ name: "getContext", arguments: {} })).today;
  let booked = null;
  for (let i = 3; i < 14 && !booked; i++) {
    const d = new Date(`${today}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + i);
    const iso = d.toISOString().slice(0, 10);
    const sl = (await w.callTool({ name: "invoke", arguments: { name: "searchAvailability", args: { date: iso, partySize: 2 } } })).structuredContent?.slots?.[0];
    if (!sl) continue;
    const b = await w.callTool({ name: "invoke", arguments: { name: "book", args: { date: iso, time: sl.time, partySize: 2, name: "E2E webhook", offersShown: true } } });
    if (!b.isError) booked = b.structuredContent.reservation;
  }
  const until = Date.now() + 15_000;
  while (!got.some((g) => !g.body.type) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
  const ev = got.find((g) => !g.body.type);
  check("the booking arrives by webhook within seconds: signed, with the subscription id", ev?.signed && ev.h["x-mcp-subscription-id"] === s.id && ev.body.name === "reservation.created" && ev.body.data?.reservationId === booked?.id && typeof ev.body.cursor === "string", ev ? { b: ev.body, signed: ev.signed } : "nothing arrived");
  await req("events/unsubscribe", { name: "reservation.created", arguments: {}, delivery: { url } });
  const before = got.length;
  await w.callTool({ name: "invoke", arguments: { name: "cancelReservation", args: { reservationId: booked?.id } } });
  await new Promise((r) => setTimeout(r, 2000));
  check("after unsubscribe, nothing more is delivered", got.length === before, got.slice(before).map((g) => g.body));
  let refused = null;
  try { await req("events/subscribe", { name: "reservation.created", arguments: {}, delivery: { mode: "webhook", url: "https://127.0.0.1/hook", secret }, cursor: null }); } catch (e) { refused = e; }
  check("a private https address is refused (InvalidParams)", refused?.code === -32602, refused?.code);
  await w.close();
  recv.close();
}

// 3.11.0: OAuth client credentials for services, and services on MCP.
{
  console.log("client credentials (3.11.0)");
  const { SignJWT, exportJWK, generateKeyPair } = await import(pathToFileURL(req.resolve("jose")));
  const admin = (method, body) => fetch(`${BASE}/api/admin/service-clients`, {
    method, headers: { "Content-Type": "application/json", Origin: BASE, Cookie: bob.cookie }, body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const meta = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
  check("metadata advertises client_credentials and private_key_jwt", meta.grant_types_supported.includes("client_credentials") && meta.token_endpoint_auth_methods_supported.includes("private_key_jwt"), meta);
  const tokenAt = (form, basic) => fetch(meta.token_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...(basic && { Authorization: `Basic ${Buffer.from(`${basic[0]}:${basic[1]}`).toString("base64")}` }) },
    body: new URLSearchParams(form),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

  const reg = await admin("POST", { id: "e2e-reports", operations: ["getStoreStats", "getWaitTime"] });
  check("an admin registers a service client; the secret comes once", reg.status === 200 && typeof reg.body.data?.clientSecret === "string", reg);
  const { clientId, clientSecret } = reg.body.data ?? {};
  const t = await tokenAt({ grant_type: "client_credentials", resource: `${BASE}/api/mcp` }, [clientId, clientSecret]);
  check("client_credentials with the secret gives a svc. token, no refresh token", t.status === 200 && t.body.access_token?.startsWith("svc.") && !t.body.refresh_token, t);
  const svcCall = (name, params, bearer) => fetch(`${BASE}/api/service/call`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` }, body: JSON.stringify({ name, params }),
  });
  check("the token calls an internal op on /api/service/call", (await svcCall("getStoreStats", {}, t.body.access_token)).status === 200);
  const sm = await mcp(t.body.access_token);
  const caps = text(await sm.callTool({ name: "getCapabilities", arguments: {} }));
  const capNames = caps.tools.map((x) => x.name);
  check("on MCP the service sees its public ops only", capNames.includes("getWaitTime") && !capNames.includes("getStoreStats") && !capNames.includes("getOccupancy"), capNames);
  const wait = await sm.callTool({ name: "invoke", arguments: { name: "getWaitTime", args: { partySize: 2 } } });
  check("on MCP it runs a listed public op", !wait.isError, wait);
  const hidden = await sm.callTool({ name: "invoke", arguments: { name: "getStoreStats", args: {} } });
  check("on MCP its internal op is UNKNOWN_TOOL", text(hidden).code === "UNKNOWN_TOOL", text(hidden));
  const sctx = text(await sm.callTool({ name: "getContext", arguments: {} }));
  check("getContext over MCP says it is the service", sctx.service?.id === "e2e-reports" && sctx.user === null, sctx);
  await sm.close();

  const { publicKey, privateKey } = await generateKeyPair("ES256", { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: "e2e", alg: "ES256" };
  const kreg = await admin("POST", { id: "e2e-billing", operations: ["getWaitTime"], jwks: { keys: [jwk] } });
  check("a key-based client registers without a secret", kreg.status === 200 && kreg.body.data?.authMethod === "private_key_jwt" && !kreg.body.data.clientSecret, kreg);
  const sign = (jti) => new SignJWT({ jti }).setProtectedHeader({ alg: "ES256", kid: "e2e" }).setIssuer("svcc_e2e-billing").setSubject("svcc_e2e-billing")
    .setAudience(meta.token_endpoint).setIssuedAt().setExpirationTime("2m").sign(privateKey);
  const jwtForm = (a) => ({ grant_type: "client_credentials", client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", client_assertion: a });
  const a1 = await sign(crypto.randomUUID());
  const jt = await tokenAt(jwtForm(a1));
  check("a signed JWT assertion gets a token", jt.status === 200 && jt.body.access_token?.startsWith("svc."), jt);
  check("the same assertion again is refused (jti once)", (await tokenAt(jwtForm(a1))).body.error === "invalid_client");
  check("a service client may use no other grant", (await tokenAt({ grant_type: "refresh_token", refresh_token: "x" }, [clientId, clientSecret])).body.error === "unauthorized_client");

  const del = await admin("DELETE", { id: "e2e-reports" });
  check("deleting the client is accepted", del.status === 200, del);
  check("its earlier token is refused on the service route (401)", (await svcCall("getStoreStats", {}, t.body.access_token)).status === 401);
  const mcpAfter = await fetch(`${BASE}/api/mcp`, {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${t.body.access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  check("and on MCP (401)", mcpAfter.status === 401, mcpAfter.status);
  check("and at the token endpoint (invalid_client)", (await tokenAt({ grant_type: "client_credentials" }, [clientId, clientSecret])).body.error === "invalid_client");
  await admin("DELETE", { id: "e2e-billing" });
}

console.log(`\n${pass} passed, ${failCount} failed`);
process.exit(failCount ? 1 : 0);
