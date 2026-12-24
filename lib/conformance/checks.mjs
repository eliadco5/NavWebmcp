// The NavWebMcp conformance checks (spec/SPEC.md, Appendix B). Each check names
// the rule it tests; runChecks() runs them in order against a live server and
// returns one result per check: pass, fail (a MUST), warn (a SHOULD) or skip.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { loadSchemas } from "./schemas.mjs";

export const MODERN = "2026-07-28";

/** Every check, with its rule and level. Order is run order. */
export const CHECKS = [
  ["auth.no-token", "3.2", "MUST"],
  ["auth.bad-token", "3.3", "MUST"],
  ["conn.connect", "3.1", "MUST"],
  ["conn.server-version", "2.2", "MUST"],
  ["list.always-on", "4.1", "MUST"],
  ["list.no-business-ops", "4.2", "MUST"],
  ["cap.schema", "4.3, 5.1.1", "MUST"],
  ["cap.count", "5.1.1", "MUST"],
  ["cap.protocol-version", "2.1", "MUST"],
  ["cap.spec", "2.4", "SHOULD"],
  ["cap.hash-format", "5.2.1", "MUST"],
  ["cap.hash-stable", "5.2.2", "MUST"],
  ["ctx.schema", "4.3, 5.3.1", "MUST"],
  ["ctx.clock", "5.3.1", "MUST"],
  ["explore.schema", "4.3, 5.4.1", "MUST"],
  ["explore.module", "5.4.1", "MUST"],
  ["search.schema", "4.3, 5.5.1", "MUST"],
  ["search.exactly-one", "5.5.1", "MUST"],
  ["describe.schema", "4.3, 5.6.1", "MUST"],
  ["describe.unknown", "5.6.1", "MUST"],
  ["invoke.single", "6.1, 7.1", "MUST"],
  ["invoke.batch", "6.2, 7.1", "MUST"],
  ["invoke.ref", "6.3", "MUST"],
  ["invoke.ref-missing", "6.4", "MUST"],
  ["invoke.ref-forward", "6.5", "MUST"],
  ["invoke.unknown", "8.5", "SHOULD"],
  ["invoke.invalid-input", "4.4, 8.4", "MUST"],
  ["load.roundtrip", "6.6", "MUST"],
  ["ui.list-schema", "4.3", "MUST"],
  ["write.dry-run", "9.3.1", "MUST"],
  ["write.idempotent", "9.1.2", "MUST"],
  ["list.paging", "10.1.2", "MUST"],
  ["input.gather", "9.4.1, 9.4.2", "MUST"],
  ["input.offer", "9.4.8, 9.4.9", "MUST"],
  ["input.secure", "9.4.11", "MUST"],
  ["internal.hidden", "5.1.4, 5.6.4, 6.9", "MUST"],
  ["events.webhook", "13.4.1, 13.4.3, 13.4.4", "MUST"],
  ["events.push", "13.5.1, 13.5.2", "MUST"],
  ["confirm.modes", "9.2.4, 9.2.5", "MUST"],
  ["oauth.client-credentials", "11.6, 3.8", "MUST"],
  ["errors.shape", "8.1", "MUST"],
  ["errors.retryable", "8.2", "MUST"],
];
export const CHECK_IDS = CHECKS.map(([id]) => id);

const ALWAYS_ON = ["getContext", "getCapabilities", "explore", "search", "describe_tool", "invoke", "load_tools", "unload_tools",
  "ui_list", "ui_get_state", "ui_set_state", "ui_action"];

/**
 * @param {object} o
 * @param {string} o.url        the MCP endpoint, e.g. https://host/api/mcp
 * @param {string} o.token      a bearer token
 * @param {"modern"|"legacy"} [o.era]
 * @param {string} [o.writeOp]  a write to use for dryRun and idempotency (never really run without dryRun, except a keyed replay pair)
 * @param {object} [o.writeArgs]
 * @param {boolean} [o.allowWrite]  let write.idempotent really run the write (twice, with one key)
 * @param {string} [o.listOp]   a paged list operation
 * @param {object} [o.listArgs]
 * @param {string} [o.gatherOp] an operation that asks for missing input (describe_tool lists `asks`)
 * @param {object} [o.gatherArgs] arguments for it; the first asked field is left out
 * @param {string} [o.offerOp]  an operation that offers optional fields (describe_tool lists `offers`)
 * @param {object} [o.offerArgs] every other argument it needs; the offered fields are left out. Nothing runs
 * @param {string} [o.secureOp] an operation with a secure asked field (a payment), for input.secure (never runs)
 * @param {object} [o.secureArgs] its other arguments, all known
 * @param {string} [o.internalOp] an internal operation's name (>= 3.9.0), which this token must not reach
 * @param {string} [o.webhookEvent] an event type offered by webhook, for events.webhook
 * @param {object} [o.webhookArgs] its subscription arguments
 * @param {string} [o.webhookOp]   a write that emits it (really runs once)
 * @param {object} [o.webhookOpArgs]
 * @param {number} [o.webhookPort] where the kit's receiver listens (default: any free port on 127.0.0.1)
 * @param {string} [o.webhookUrl]  the URL the server should POST to, if not http://127.0.0.1:<port>/hook
 * @param {string} [o.pushEvent]   an event type offered by push, for events.push (default: the first listed)
 * @param {object} [o.pushArgs]    its subscription arguments
 * @param {string} [o.pushOp]      a write that emits it (really runs once); without one, delivery isn't checked
 * @param {object} [o.pushOpArgs]
 * @param {string} [o.siteOp]      a write with approval: "site", for confirm.modes (never runs: the kit declines)
 * @param {object} [o.siteArgs]
 * @param {string} [o.serviceClient] "<client_id>:<secret>" of a service client (>= 3.11.0), for oauth.client-credentials
 * @param {(r: object) => void} [o.onResult]
 */
export async function runChecks(o) {
  const schemas = await loadSchemas();
  const results = new Map();
  const level = Object.fromEntries(CHECKS.map(([id, rule, lvl]) => [id, { rule, lvl }]));
  const record = (id, ok, detail, skip = false) => {
    if (results.has(id) && results.get(id).status === "fail") return;
    const { rule, lvl } = level[id];
    const status = skip ? "skip" : ok ? "pass" : lvl === "SHOULD" ? "warn" : "fail";
    const r = { id, rule, level: lvl, status, ...(detail !== undefined && { detail: typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 300) }) };
    results.set(id, r);
    o.onResult?.(r);
  };
  const errorsSeen = [];
  const noteErrors = (result) => {
    if (result && result.success === false && result.error) errorsSeen.push(result.error);
    if (result && Array.isArray(result.results)) result.results.forEach(noteErrors);
  };

  // ── 3. Transport and authentication ─────────────────────────────────────
  const rpc = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  try {
    const r = await fetch(o.url, { method: "POST", headers, body: JSON.stringify(rpc) });
    const www = r.headers.get("www-authenticate") ?? "";
    record("auth.no-token", r.status === 401, r.status === 401 && !/resource_metadata=/.test(www) ? "401 without resource_metadata (a SHOULD)" : `${r.status} ${www}`);
    const b = await fetch(o.url, { method: "POST", headers: { ...headers, Authorization: "Bearer not-a-valid-token" }, body: JSON.stringify(rpc) });
    record("auth.bad-token", b.status === 401, b.status);
  } catch (e) {
    record("auth.no-token", false, String(e));
    record("auth.bad-token", false, String(e));
  }

  let client;
  try {
    const t = new StreamableHTTPClientTransport(new URL(o.url), { requestInit: { headers: { Authorization: `Bearer ${o.token}` } } });
    client = new Client({ name: "navwebmcp-conformance", version: "3.0.0" }, o.era === "legacy" ? {} : { versionNegotiation: { mode: { pin: MODERN } } });
    await client.connect(t);
    record("conn.connect", true, client.getNegotiatedProtocolVersion?.());
  } catch (e) {
    record("conn.connect", false, String(e));
    for (const id of CHECK_IDS) if (!results.has(id)) record(id, false, "not run: could not connect", true);
    return [...results.values()];
  }

  /** A native call's data (structuredContent, else the text block). */
  const native = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const parsed = r.structuredContent ?? (() => { try { return JSON.parse(r.content?.[0]?.text ?? "null"); } catch { return null; } })();
    return { isError: Boolean(r.isError), data: parsed };
  };
  /** invoke(...)'s Result. On MCP (spec 7.3) a success is the data (structuredContent
   *  and the text block), a failure is isError with the error object as text. */
  const invoke = async (args) => {
    const r = await client.callTool({ name: "invoke", arguments: args });
    let body = null;
    try { body = JSON.parse(r.content?.[0]?.text ?? "null"); } catch { /* not JSON */ }
    const meta = r._meta ?? {};
    const extra = { ...(meta["navwebmcp/credits"] && { credits: meta["navwebmcp/credits"] }) };
    const result = r.isError
      ? { success: false, error: body, ...extra }
      : { success: true, data: r.structuredContent ?? body, ...extra, ...(meta["navwebmcp/idempotency"] && { idempotency: meta["navwebmcp/idempotency"] }) };
    noteErrors(result);
    if (result.success && Array.isArray(result.data?.results)) noteErrors(result.data);
    return result;
  };
  const valid = (file, data) => {
    const v = schemas.validator(file);
    return v(data) ? null : v.errors.slice(0, 3).map((e) => `${e.instancePath || "/"} ${e.message}`).join("; ");
  };

  // ── 4. The always-on operations ─────────────────────────────────────────
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  const missing = ALWAYS_ON.filter((n) => !names.includes(n));
  record("list.always-on", missing.length === 0, missing.length ? { missing } : `${names.length} tools`);

  // ── 5. Preflight and discovery ──────────────────────────────────────────
  const cap = await native("getCapabilities");
  const capErr = cap.isError ? "isError" : valid("operations/getCapabilities.output.schema.json", cap.data);
  record("cap.schema", !capErr, capErr ?? undefined);
  const capTools = Array.isArray(cap.data?.tools) ? cap.data.tools : [];
  record("cap.count", cap.data?.count === capTools.length, { count: cap.data?.count, tools: capTools.length });
  const pv = String(cap.data?.protocolVersion ?? "");
  record("cap.protocol-version", /^\d+\.\d+\.\d+$/.test(pv), pv);
  record("conn.server-version", client.getServerVersion()?.version === pv, { serverInfo: client.getServerVersion()?.version, protocolVersion: pv });
  record("cap.spec", typeof cap.data?.spec?.version === "string" && typeof cap.data?.spec?.path === "string", cap.data?.spec);
  record("cap.hash-format", /^[0-9a-f]{8}$/.test(String(cap.data?.capabilityHash ?? "")), cap.data?.capabilityHash);
  const cap2 = await native("getCapabilities");
  record("cap.hash-stable", cap2.data?.capabilityHash === cap.data?.capabilityHash, [cap.data?.capabilityHash, cap2.data?.capabilityHash]);
  const business = capTools.map((t) => t.name).filter((n) => !ALWAYS_ON.includes(n));
  const firstOp = business[0];
  // A reused token may have tools loaded from before (they persist per token): those may be listed.
  const preloaded = (await native("unload_tools", { names: ["zz-navwebmcp-conformance-none"] })).data?.loaded ?? [];
  const leaked = names.filter((n) => business.includes(n) && !preloaded.includes(n));
  record("list.no-business-ops", leaked.length === 0, leaked.length ? { leaked } : undefined);

  const ctx = await native("getContext");
  const ctxErr = ctx.isError ? "isError" : valid("operations/getContext.output.schema.json", ctx.data);
  record("ctx.schema", !ctxErr, ctxErr ?? undefined);
  record("ctx.clock", /^\d{4}-\d{2}-\d{2}$/.test(ctx.data?.today ?? "") && !Number.isNaN(Date.parse(ctx.data?.now ?? "")) && typeof ctx.data?.timezone === "string",
    { now: ctx.data?.now, today: ctx.data?.today, timezone: ctx.data?.timezone });

  const ex = await native("explore");
  const exErr = ex.isError ? "isError" : valid("operations/explore.output.schema.json", ex.data);
  record("explore.schema", !exErr, exErr ?? undefined);
  const firstModule = ex.data?.modules?.[0]?.path;
  if (firstModule) {
    const sub = await native("explore", { path: firstModule });
    const subErr = sub.isError ? "isError" : valid("operations/explore.output.schema.json", sub.data);
    record("explore.module", !subErr, subErr ?? firstModule);
  } else record("explore.module", false, "explore() listed no modules", !capTools.length);

  const word = firstOp ? firstOp.replace(/([a-z])([A-Z])/g, "$1 $2").split(/[\s_]/)[0] : "get";
  const s = await native("search", { query: word });
  const sErr = s.isError ? "isError" : valid("operations/search.output.schema.json", s.data);
  record("search.schema", !sErr, sErr ?? undefined);
  const both = await invoke({ name: "search", args: { query: word, pattern: "*" } });
  record("search.exactly-one", both?.success === false && both.error?.code === "INVALID_INPUT", both?.error?.code);

  const dname = firstOp ?? "getContext";
  const d = await native("describe_tool", { name: [dname] });
  const dErr = d.isError ? "isError" : valid("operations/describe_tool.output.schema.json", d.data);
  const dTool = d.data?.tools?.[0];
  record("describe.schema", !dErr && typeof dTool?.inputSchema === "object" && typeof dTool?.outputSchema === "object", dErr ?? dname);
  const du = await native("describe_tool", { name: ["zzNoSuchOperation"] });
  record("describe.unknown", du.data?.tools?.[0]?.error === "UNKNOWN_TOOL", du.data?.tools?.[0]);

  // ── 6–8. Invocation, the Result envelope, errors ────────────────────────
  const single = await invoke({ name: "getContext", args: {} });
  const singleErr = valid("result.schema.json", single);
  // Exactly the operation's own data: no second envelope inside it.
  record("invoke.single", !singleErr && single?.success === true && single.data?.today !== undefined && !("success" in (single.data ?? {})), singleErr ?? single);
  const batchRes = await invoke({ calls: [{ name: "getContext", args: {} }, { name: "getCapabilities", args: {} }] });
  const batch = batchRes.data;
  const batchErr = batchRes.success ? valid("batch-result.schema.json", batch) : "the batch failed";
  record("invoke.batch", !batchErr && batch.results?.length === 2 && batch.results[0].data?.today !== undefined && batch.results[1].data?.capabilityHash !== undefined, batchErr ?? undefined);
  const ref = (await invoke({ calls: [{ name: "getContext", args: {} }, { name: "describe_tool", args: { name: { $ref: "0.data.role" } } }] })).data;
  // getContext's role is a string; describe_tool answers per name (an UNKNOWN_TOOL entry for a role name is fine): what matters is that the value arrived.
  record("invoke.ref", ref?.results?.[1]?.success === true && ref.results[1].data?.name === ref.results[0].data?.role, ref?.results?.[1]);
  const refMissing = (await invoke({ calls: [{ name: "getContext", args: {} }, { name: "describe_tool", args: { name: { $ref: "0.data.noSuchField.deeper" } } }] })).data;
  record("invoke.ref-missing", refMissing?.results?.[1]?.success === false && refMissing.results[1].error?.code === "DEPENDENCY_FAILED", refMissing?.results?.[1]?.error?.code);
  const refFwd = await invoke({ calls: [{ name: "describe_tool", args: { name: { $ref: "1.data.tools[0].name" } } }, { name: "getCapabilities", args: {} }] });
  const fwdCode = refFwd?.success === false ? refFwd.error?.code : refFwd?.data?.results?.map((x) => x.error?.code);
  record("invoke.ref-forward", refFwd?.success === false && refFwd.error?.code === "INVALID_INPUT", fwdCode);
  const typo = firstOp ? firstOp.slice(0, -1) : "getContxt";
  const unk = await invoke({ name: typo, args: {} });
  record("invoke.unknown", unk?.success === false && unk.error?.code === "UNKNOWN_TOOL" && (!firstOp || unk.error.suggestions?.includes(firstOp)),
    unk?.error && { code: unk.error.code, suggestions: unk.error.suggestions });
  const bad = await invoke({ name: "getContext", args: { notAField: 1 } });
  record("invoke.invalid-input", bad?.success === false && bad.error?.code === "INVALID_INPUT" && Array.isArray(bad.error.details) && bad.error.details.length > 0, bad?.error);

  if (firstOp) {
    const l = await native("load_tools", { names: [firstOp] });
    const listed = (await client.listTools()).tools.map((t) => t.name);
    const u = await native("unload_tools", { names: [firstOp] });
    const after = (await client.listTools()).tools.map((t) => t.name);
    record("load.roundtrip", l.data?.loaded?.includes(firstOp) && listed.includes(firstOp) && !u.data?.loaded?.includes(firstOp) && !after.includes(firstOp),
      { loaded: l.data?.loaded, stillLoaded: u.data?.loaded });
  } else record("load.roundtrip", true, "no business operation to load", true);

  const ui = await native("ui_list");
  if (ui.isError) {
    // No browser tab attached: a structured error is the right answer.
    const e = ui.data?.error ?? ui.data;
    const eErr = valid("error.schema.json", e);
    record("ui.list-schema", !eErr, eErr ?? `error ${e?.code} (no tab attached)`);
    if (e && typeof e === "object") errorsSeen.push(e);
  } else {
    const uErr = valid("operations/ui_list.output.schema.json", ui.data);
    record("ui.list-schema", !uErr, uErr ?? undefined);
  }

  // ── 9. Writes (opt-in) ──────────────────────────────────────────────────
  if (o.writeOp) {
    const dry = await invoke({ name: o.writeOp, args: { ...(o.writeArgs ?? {}), dryRun: true } });
    record("write.dry-run", dry?.success === true && dry.data?.dryRun === true && typeof dry.data?.preview?.summary === "string", dry?.success ? dry.data : dry?.error);
    const desc = (await native("describe_tool", { name: [o.writeOp] })).data?.tools?.[0];
    if (desc?.idempotent && o.allowWrite) {
      const key = `conformance-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const a = await invoke({ name: o.writeOp, args: { ...(o.writeArgs ?? {}), idempotencyKey: key } });
      const b = await invoke({ name: o.writeOp, args: { ...(o.writeArgs ?? {}), idempotencyKey: key } });
      record("write.idempotent", a?.success === true && b?.success === true && b.idempotency?.replayed === true && JSON.stringify(a.data) === JSON.stringify(b.data),
        { first: a?.success ? "ok" : a?.error?.code, replay: b?.idempotency });
    } else record("write.idempotent", true, desc?.idempotent ? "needs --allow-write (it really writes, once)" : `${o.writeOp} isn't marked idempotent`, true);
  } else {
    record("write.dry-run", true, "needs --write-op", true);
    record("write.idempotent", true, "needs --write-op", true);
  }

  // ── 10. Paging (opt-in) ─────────────────────────────────────────────────
  if (o.listOp) {
    const p1 = await invoke({ name: o.listOp, args: { ...(o.listArgs ?? {}), limit: 1 } });
    const items = (d) => Object.values(d ?? {}).find(Array.isArray) ?? [];
    if (p1?.success && p1.data?.nextCursor) {
      const p2 = await invoke({ name: o.listOp, args: { ...(o.listArgs ?? {}), cursor: p1.data.nextCursor } });
      const tampered = await invoke({ name: o.listOp, args: { ...(o.listArgs ?? {}), cursor: p1.data.nextCursor.slice(0, -2) + "xx" } });
      record("list.paging", items(p1.data).length === 1 && p2?.success === true && JSON.stringify(items(p2.data)[0]) !== JSON.stringify(items(p1.data)[0])
        && tampered?.success === false && tampered.error?.code === "INVALID_INPUT" && tampered.error.details?.[0]?.path === "cursor",
        { p2: p2?.success, tampered: tampered?.error?.code });
    } else record("list.paging", p1?.success === true && items(p1.data).length <= 1, p1?.success ? "one page only: nothing to continue" : p1?.error);
  } else record("list.paging", true, "needs --list-op", true);

  // ── 9.4 Asking for missing input (opt-in, >= 3.3.0) ───────────────────
  if (o.gatherOp) {
    const d = await native("describe_tool", { name: [o.gatherOp] });
    const desc = d.data?.tools?.[0];
    const asks = desc?.asks;
    if (!Array.isArray(asks) || asks.length === 0) {
      record("input.gather", false, `describe_tool lists no asks for ${o.gatherOp}`);
    } else {
      const required = desc.inputSchema?.required ?? [];
      const args = { ...(o.gatherArgs ?? {}) };
      delete args[asks[0]];
      const r = await invoke({ name: o.gatherOp, args });
      const input = r?.error?.input;
      const fields = [...(input?.ask ?? []).map((a) => a.field), ...(input?.later ?? [])];
      const ok = r?.success === false && r.error.code === "INPUT_REQUIRED" && input && typeof input.known === "object"
        && Array.isArray(input.ask) && Array.isArray(input.later) && fields.includes(asks[0])
        && input.ask.every((a) => typeof a.prompt === "string" && a.schema && typeof a.schema === "object")
        && !required.some((f) => asks.includes(f));
      record("input.gather", ok, ok ? `asked for ${fields.join(", ")}` : { result: r?.error ?? r, required });
    }
  } else record("input.gather", true, "needs --gather-op", true);

  // ── 9.4.8 Offering optional fields (opt-in, >= 3.7.0) ──────────────────
  if (o.offerOp) {
    const d = await native("describe_tool", { name: [o.offerOp] });
    const desc = d.data?.tools?.[0];
    const offers = desc?.offers;
    if (!Array.isArray(offers) || offers.length === 0) {
      record("input.offer", false, `describe_tool lists no offers for ${o.offerOp}`);
    } else {
      const required = desc.inputSchema?.required ?? [];
      const props = desc.inputSchema?.properties ?? {};
      const args = { ...(o.offerArgs ?? {}) };
      for (const f of offers) delete args[f];
      const r = await invoke({ name: o.offerOp, args });
      const input = r?.error?.input;
      const offered = (input?.offer ?? []).map((a) => a.field);
      const ok = r?.success === false && r.error.code === "INPUT_REQUIRED" && input?.known?.offersShown === true
        && offers.every((f) => offered.includes(f))
        && input.offer.every((a) => typeof a.prompt === "string" && a.schema && typeof a.schema === "object")
        && !required.some((f) => offers.includes(f)) && props.offersShown?.type === "boolean";
      record("input.offer", ok, ok ? `offered ${offered.join(", ")}` : { result: r?.error ?? r, required });
    }
  } else record("input.offer", true, "needs --offer-op", true);

  // ── 9.4.11 Secure input (opt-in, >= 3.8.0) ─────────────────────────────
  if (o.secureOp) {
    record("input.secure", ...(await secureCheck(o, native, invoke)));
  } else record("input.secure", true, "needs --secure-op", true);

  // ── 5.1.4, 5.6.4, 6.9 Internal operations (opt-in, >= 3.9.0) ──────────
  if (o.internalOp) {
    record("internal.hidden", ...(await internalCheck(o.internalOp, client, native, invoke)));
  } else record("internal.hidden", true, "needs --internal-op", true);

  // ── 13.4 Events by webhook (opt-in, >= 3.4.0) ───────────────────────────
  if (o.webhookEvent) {
    record("events.webhook", ...(await webhookCheck(o, client, invoke)));
  } else record("events.webhook", true, "needs --webhook-event", true);

  // ── 13.5 Events by push (>= 3.5.0) ──────────────────────────────────────
  {
    const [ok, detail, skip] = await pushCheck(o, client, invoke);
    record("events.push", ok, detail, skip);
  }

  // ── 9.2.4–9.2.5 Who approves, and elicitation modes (>= 3.6.0) ─────────
  record("confirm.modes", ...(await confirmModesCheck(o, invoke, capTools)));

  // ── 11.6, 3.8 OAuth client credentials for services (>= 3.11.0) ─────────
  {
    const [ok, detail, skip] = await clientCredentialsCheck(o);
    record("oauth.client-credentials", ok, detail, skip);
  }

  // ── 8. Every error seen during the run ──────────────────────────────────
  const shapeBad = errorsSeen.map((e) => [e?.code, valid("error.schema.json", e)]).filter(([, err]) => err);
  record("errors.shape", shapeBad.length === 0, shapeBad.length ? shapeBad.slice(0, 3) : `${errorsSeen.length} errors checked`);
  const codes = schemas.errorCodes;
  const wrongRetry = errorsSeen.filter((e) => codes[e?.code] && e.code !== "HANDLER_TIMEOUT" && e.retryable !== codes[e.code].retryable).map((e) => e.code);
  record("errors.retryable", wrongRetry.length === 0, wrongRetry.length ? { wrongRetry } : undefined);

  await client.close?.().catch?.(() => {});
  return CHECK_IDS.map((id) => results.get(id)).filter(Boolean);
}

/** confirm.modes: every confirmed tool says who approves it. With --site-op: its
 *  CONFIRMATION_REQUIRED carries an absolute approvalUrl; its token alone doesn't
 *  run it (the same link comes back); and on 2026-07-28 a client that declares only
 *  URL elicitation is sent the page, never a form. The kit declines, so it never runs. */
async function confirmModesCheck(o, invoke, capTools) {
  const confirmed = capTools.filter((t) => t.requiresConfirmation);
  const unlabelled = confirmed.filter((t) => t.approval !== "client" && t.approval !== "site").map((t) => t.name);
  if (unlabelled.length) return [false, { noApproval: unlabelled }];
  if (!o.siteOp) return [true, `${confirmed.length} confirmed tools say who approves (--site-op checks a site approval)`];
  const tool = confirmed.find((t) => t.name === o.siteOp);
  if (tool?.approval !== "site") return [false, `${o.siteOp} isn't listed with approval: "site"`];
  const args = { ...(o.siteArgs ?? {}) };
  const first = await invoke({ name: o.siteOp, args });
  const c = first?.error?.confirmation;
  if (first?.success !== false || first.error.code !== "CONFIRMATION_REQUIRED" || !c?.token) return [false, { first: first?.error?.code ?? "ran" }];
  if (!/^https?:\/\/[^/]+\/./.test(String(c.approvalUrl ?? ""))) return [false, { approvalUrl: c.approvalUrl ?? "missing" }];
  const early = await invoke({ name: o.siteOp, args: { ...args, confirmationToken: c.token } });
  if (early?.success !== false || early.error.code !== "CONFIRMATION_REQUIRED" || early.error.confirmation?.approvalUrl !== c.approvalUrl) {
    return [false, { tokenBeforeApproval: early?.error?.code ?? "ran" }];
  }
  if (o.era === "legacy") return [true, "approvalUrl, and the token waits for the site (no elicitation on the 2025 era)"];
  const asked = [];
  const t = new StreamableHTTPClientTransport(new URL(o.url), { requestInit: { headers: { Authorization: `Bearer ${o.token}` } } });
  const urlOnly = new Client({ name: "navwebmcp-conformance-url", version: "3.0.0" }, { capabilities: { elicitation: { url: {} } }, versionNegotiation: { mode: { pin: MODERN } } });
  urlOnly.setRequestHandler("elicitation/create", async (req) => { asked.push(req.params); return { action: "decline" }; });
  try {
    await urlOnly.connect(t);
    const r = await urlOnly.callTool({ name: "invoke", arguments: { name: o.siteOp, args } });
    let body = null;
    try { body = JSON.parse(r.content?.[0]?.text ?? "null"); } catch { /* reported below */ }
    const ok = asked.length === 1 && asked[0].mode === "url" && !asked[0].requestedSchema && /^https?:\/\//.test(asked[0].url ?? "")
      && r.isError && body?.code === "CONFIRMATION_DENIED";
    return [ok, ok ? "approvalUrl; the token waits for the site; a URL-only client is sent the page, never a form" : { asked: asked.map((a) => a.mode ?? "form"), result: body?.code }];
  } finally {
    await urlOnly.close?.().catch?.(() => {});
  }
}

/** events.push: open an events/stream with a 5 s heartbeat; `active` comes first;
 *  with --push-op, an event it emits arrives on the stream; a heartbeat with a
 *  cursor arrives in the quiet; then the kit closes the stream. */
async function pushCheck(o, client, invoke) {
  const { z } = await import("zod");
  const Any = z.object({}).passthrough();
  const SUB = "io.modelcontextprotocol/subscriptionId";
  const notes = [];
  const previous = client.fallbackNotificationHandler;
  client.fallbackNotificationHandler = async (n) => {
    if (String(n.method).startsWith("notifications/events/")) notes.push(n);
    else await previous?.(n);
  };
  const wait = async (cond, ms) => {
    const until = Date.now() + ms;
    while (!cond() && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    return cond();
  };
  const kind = (k) => notes.filter((n) => n.method === `notifications/events/${k}`);
  const ac = new AbortController();
  try {
    const list = await client.request({ method: "events/list", params: {} }, Any);
    const offered = (list.events ?? []).filter((e) => e.delivery?.includes("push"));
    const type = o.pushEvent ? offered.find((e) => e.name === o.pushEvent) : offered[0];
    if (!type) return o.pushEvent ? [false, `events/list doesn't offer push delivery for ${o.pushEvent}`] : [true, "no event type offers push", true];
    let settled = null;
    const done = client.request({ method: "events/stream", params: { name: type.name, arguments: o.pushArgs ?? {}, cursor: null, heartbeatMs: 5000 } }, Any, { signal: ac.signal, timeout: 70_000 })
      .then((r) => { settled = { r }; }, (e) => { settled = { e }; });
    if (!(await wait(() => notes.length > 0 || settled, 10_000))) return [false, "no notification within 10 s of opening"];
    if (settled?.e && notes.length === 0) return [false, { stream: settled.e?.code ?? String(settled.e) }];
    const active = notes[0];
    const id = active.params?._meta?.[SUB];
    const activeOk = active.method === "notifications/events/active" && "cursor" in active.params && typeof active.params.truncated === "boolean"
      && Number.isInteger(active.params.heartbeatMs) && id !== undefined;
    if (!activeOk) return [false, { first: active }];
    const hb = active.params.heartbeatMs;
    if (o.pushOp) {
      const ran = await invoke({ name: o.pushOp, args: o.pushOpArgs ?? {} });
      if (!ran?.success) return [false, { trigger: ran?.error?.code }];
      if (!(await wait(() => kind("event").length > 0 || settled, 10_000))) return [false, "no event on the stream within 10 s"];
      const e = kind("event")[0];
      if (!e) return [false, "the stream ended before the event arrived"];
      const p = e.params;
      const shapeOk = typeof p.eventId === "string" && p.name === type.name && typeof p.timestamp === "string" && p.data && typeof p.data === "object" && "cursor" in p && p._meta?.[SUB] === id;
      if (!shapeOk) return [false, { event: p }];
    }
    // A heartbeat once heartbeatMs passes quietly (unless the server closed the stream first).
    await wait(() => kind("heartbeat").length > 0 || settled, hb + 5_000);
    const beat = kind("heartbeat")[0];
    if (!beat && !settled) return [false, `no heartbeat within ${hb + 5000} ms (granted ${hb} ms)`];
    if (beat && !("cursor" in beat.params && beat.params._meta?.[SUB] === id)) return [false, { heartbeat: beat.params }];
    const bad = notes.find((n) => n.params?._meta?.[SUB] !== id);
    if (bad) return [false, { untagged: bad.method }];
    ac.abort();
    await done;
    return [true, `${type.name}: active${o.pushOp ? ", event" : ""}${beat ? ", heartbeat" : ", closed by the server"} (heartbeat ${hb} ms)`];
  } finally {
    ac.abort();
    client.fallbackNotificationHandler = previous;
  }
}

/** events.webhook: subscribe with a receiver the kit runs, check the verification
 *  challenge, trigger one event, check its signed delivery, then unsubscribe. */
async function webhookCheck(o, client, invoke) {
  const http = await import("node:http");
  const crypto = await import("node:crypto");
  const { z } = await import("zod");
  const Any = z.object({}).passthrough();
  const rpc = (method, params) => client.request({ method, params }, Any);
  const secret = "whsec_" + crypto.randomBytes(32).toString("base64");
  const key = Buffer.from(secret.slice(6), "base64");
  const got = [];
  const signedOk = (h, raw) => {
    const want = "v1," + crypto.createHmac("sha256", key).update(`${h["webhook-id"]}.${h["webhook-timestamp"]}.${raw}`).digest("base64");
    return String(h["webhook-signature"] ?? "").split(" ").includes(want);
  };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { /* recorded as is */ }
      got.push({ headers: req.headers, raw, body, signed: signedOk(req.headers, raw) });
      if (body?.type === "verification") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ challenge: body.challenge }));
      } else { res.writeHead(200); res.end(); }
    });
  });
  await new Promise((r) => server.listen(o.webhookPort ?? 0, "127.0.0.1", r));
  // A fresh path each run: servers cache verification per (principal, url), and this check wants to see it.
  const url = o.webhookUrl ?? `http://127.0.0.1:${server.address().port}/hook/${crypto.randomBytes(6).toString("hex")}`;
  const args = o.webhookArgs ?? {};
  try {
    const list = await rpc("events/list", {});
    const type = (list.events ?? []).find((e) => e.name === o.webhookEvent);
    if (!type?.delivery?.includes("webhook")) return [false, `events/list doesn't offer webhook delivery for ${o.webhookEvent}`];
    let sub;
    try {
      sub = await rpc("events/subscribe", { name: o.webhookEvent, arguments: args, delivery: { mode: "webhook", url, secret }, cursor: null });
    } catch (e) {
      return [false, { subscribe: e?.code ?? String(e), data: e?.data, hint: "the server must be allowed to reach the kit's receiver" }];
    }
    const v = got.find((g) => g.body?.type === "verification");
    const subOk = typeof sub.id === "string" && typeof sub.refreshBefore === "string" && "cursor" in sub && typeof sub.truncated === "boolean";
    if (!v?.signed || !subOk) return [false, { verification: v ? v.signed : "none", sub }];
    if (o.webhookOp) {
      const ran = await invoke({ name: o.webhookOp, args: o.webhookOpArgs ?? {} });
      if (!ran?.success) return [false, { trigger: ran?.error?.code }];
      const until = Date.now() + 15_000;
      while (!got.some((g) => g.body && !g.body.type) && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
      const e = got.find((g) => g.body && !g.body.type);
      if (!e) return [false, "no delivery within 15 s"];
      const h = e.headers;
      const shapeOk = typeof e.body.eventId === "string" && e.body.name === o.webhookEvent && typeof e.body.timestamp === "string" && e.body.data && typeof e.body.data === "object" && "cursor" in e.body;
      const headersOk = /^[A-Za-z0-9_-]+$/.test(String(h["webhook-id"])) && /^\d+$/.test(String(h["webhook-timestamp"])) && h["x-mcp-subscription-id"] === sub.id;
      if (!e.signed || !shapeOk || !headersOk) return [false, { signed: e.signed, shapeOk, headersOk }];
    }
    await rpc("events/unsubscribe", { name: o.webhookEvent, arguments: args, delivery: { url } });
    return [true, o.webhookOp ? "verified, delivered, signed" : "verified (no --webhook-op: delivery not checked)"];
  } finally {
    server.close();
  }
}

/** 9.4.11: a secure field is published as a ref, asked by URL with a ref, a
 *  secret in its place is refused without being echoed, and an unfinished
 *  page answers SECURE_INPUT_PENDING. Nothing runs: no one fills in the page. */
async function secureCheck(o, native, invoke) {
  const PATTERN = "^sec_[0-9a-f]{32}$";
  const d = await native("describe_tool", { name: [o.secureOp] });
  const desc = d.data?.tools?.[0];
  const props = desc?.inputSchema?.properties ?? {};
  const field = (desc?.asks ?? []).find((f) => props[f]?.pattern === PATTERN);
  if (!field) return [false, `describe_tool shows no secure asked field (pattern ${PATTERN}) for ${o.secureOp}`];
  if ((desc.inputSchema.required ?? []).includes(field)) return [false, `${field} is required in the published schema`];
  const args = { ...(o.secureArgs ?? {}) };
  delete args[field];
  const r = await invoke({ name: o.secureOp, args });
  const ask = r?.error?.input?.ask?.find((a) => a.field === field);
  if (!(r?.success === false && r.error.code === "INPUT_REQUIRED" && ask)) return [false, { step: "ask", result: r?.error ?? r }];
  if (ask.mode !== "url" || typeof ask.url !== "string" || !new RegExp(PATTERN).test(ask.ref ?? "") || typeof ask.expiresAt !== "string" || ask.options || ask.default !== undefined) {
    return [false, { step: "ask shape", ask }];
  }
  const secret = "4242424242424242";
  const bad = await invoke({ name: o.secureOp, args: { ...args, [field]: secret } });
  if (!(bad?.success === false && bad.error.code === "SECURE_INPUT_INVALID") || JSON.stringify(bad).includes(secret)) return [false, { step: "secret refused", result: bad?.error ?? bad }];
  const pending = await invoke({ name: o.secureOp, args: { ...args, [field]: ask.ref } });
  if (!(pending?.success === false && pending.error.code === "SECURE_INPUT_PENDING" && pending.error.retryable === true)) return [false, { step: "pending", result: pending?.error ?? pending }];
  return [true, `${field}: asked by URL (${ask.url}), a secret refused unechoed, pending until the user pays`];
}

/** An internal operation is, to this public caller, a name that doesn't
 *  exist (5.1.4, 5.6.4, 6.9): never listed, found or hashed, and described,
 *  loaded and called as UNKNOWN_TOOL, with the same message as a made-up name. */
async function internalCheck(name, client, native, invoke) {
  const listed = (await client.listTools()).tools.map((t) => t.name);
  if (listed.includes(name)) return [false, `tools/list lists ${name}`];
  const caps = await native("getCapabilities", {});
  if ((caps.data?.tools ?? []).some((t) => t.name === name)) return [false, `getCapabilities lists ${name}`];
  const found = await native("search", { pattern: name });
  if (JSON.stringify(found.data ?? null).includes(`"${name}"`)) return [false, `search finds ${name}`];
  const made = `${name}Zz9`;
  const [d, dMade] = [await native("describe_tool", { name: [name] }), await native("describe_tool", { name: [made] })];
  const desc = d.data?.tools?.[0];
  const sameAsMissing = (a, b) => a?.message?.replace(name, "") === b?.message?.replace(made, "");
  if (desc?.error !== "UNKNOWN_TOOL" || !sameAsMissing(desc, dMade.data?.tools?.[0])) return [false, { describe_tool: desc }];
  const loaded = await native("load_tools", { names: [name] });
  if (loaded.data?.results?.[0]?.status !== "UNKNOWN_TOOL") return [false, { load_tools: loaded.data?.results?.[0] }];
  const [one, oneMade] = [await invoke({ name, args: {} }), await invoke({ name: made, args: {} })];
  if (one.success || one.error?.code !== "UNKNOWN_TOOL" || !sameAsMissing(one.error, oneMade.error)) return [false, { invoke: one.error ?? one }];
  const batch = await invoke({ calls: [{ name, args: {} }] });
  const item = batch.data?.results?.[0];
  if (!batch.success || item?.success !== false || item.error?.code !== "UNKNOWN_TOOL") return [false, { batch: item ?? batch }];
  if ((one.error.suggestions ?? []).includes(name)) return [false, `UNKNOWN_TOOL suggests ${name}`];
  return [true, `${name}: hidden from tools/list, getCapabilities and search; UNKNOWN_TOOL from describe_tool, load_tools and invoke`];
}

/** oauth.client-credentials: a server whose authorization server metadata
 *  advertises client_credentials also advertises the extension and
 *  private_key_jwt with asymmetric algorithms only. With --service-client: a
 *  token comes back, has no refresh token, connects to MCP and lists the
 *  always-on tools, and the client is refused any other grant. */
async function clientCredentialsCheck(o) {
  let meta;
  try {
    const r = await fetch(`${new URL(o.url).origin}/.well-known/oauth-authorization-server`);
    if (!r.ok) return [true, `no authorization server metadata (${r.status})`, true];
    meta = await r.json();
  } catch (e) {
    return [true, `no authorization server metadata (${e})`, true];
  }
  if (!meta.grant_types_supported?.includes("client_credentials")) return [true, "client_credentials not advertised", true];
  const ext = "io.modelcontextprotocol/oauth-client-credentials";
  if (!meta.extensions?.[ext]) return [false, `metadata advertises client_credentials but not extensions["${ext}"]`];
  if (!meta.token_endpoint_auth_methods_supported?.includes("private_key_jwt")) return [false, "private_key_jwt is not in token_endpoint_auth_methods_supported"];
  const algs = meta.token_endpoint_auth_signing_alg_values_supported ?? [];
  if (!algs.length || algs.some((a) => /^HS|^none$/i.test(a))) return [false, { token_endpoint_auth_signing_alg_values_supported: algs }];
  if (!o.serviceClient) return [true, "metadata ok; needs --service-client to get a token", false];
  const i = o.serviceClient.indexOf(":");
  const id = o.serviceClient.slice(0, i), secret = o.serviceClient.slice(i + 1);
  const basic = `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}`;
  const post = (form) => fetch(meta.token_endpoint, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: basic }, body: new URLSearchParams(form),
  });
  const res = await post({ grant_type: "client_credentials", resource: o.url });
  const body = await res.json().catch(() => ({}));
  if (res.status !== 200 || typeof body.access_token !== "string") return [false, { status: res.status, body }];
  if (body.refresh_token !== undefined) return [false, "a refresh token was issued for client_credentials"];
  const other = await (await post({ grant_type: "authorization_code", code: "x", redirect_uri: "http://127.0.0.1/cb", code_verifier: "x" })).json().catch(() => ({}));
  if (other.error !== "unauthorized_client") return [false, { otherGrant: other }];
  let client;
  try {
    const t = new StreamableHTTPClientTransport(new URL(o.url), { requestInit: { headers: { Authorization: `Bearer ${body.access_token}` } } });
    client = new Client({ name: "navwebmcp-conformance-service", version: "3.0.0" }, o.era === "legacy" ? {} : { versionNegotiation: { mode: { pin: MODERN } } });
    await client.connect(t);
    const names = (await client.listTools()).tools.map((x) => x.name);
    const missing = ALWAYS_ON.filter((n) => !names.includes(n));
    if (missing.length) return [false, { missing }];
    return [true, `token for ${id}, ${names.length} tools on MCP`];
  } catch (e) {
    return [false, `the service token didn't connect to MCP: ${e}`];
  } finally {
    await client?.close?.().catch?.(() => {});
  }
}
