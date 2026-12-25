#!/usr/bin/env node
// Measure (NavWebMcp 2.9.0): an agent waiting for a new reservation, by polling
// events/poll versus by re-reading listAllReservations, over real MCP HTTP.
// Counts calls, response tokens (JSON characters / 4) and credits per detected
// change. Run against a server (npm run build && npm run start:demo), REDIS_URL unset:
//
//   node scripts/events-measure.mjs [--base=http://localhost:3000] [--quiet=10] [--changes=3]
//
// Each change: `quiet` polls with nothing new, then another user books, then
// polls until the new reservation is seen. Both loops see the same changes.
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
const req = createRequire(pathToFileURL(process.cwd() + "/package.json"));
const { Client, StreamableHTTPClientTransport } = await import(pathToFileURL(req.resolve("@modelcontextprotocol/client")));

const argv = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, "").split("="); return [k, v ?? true]; }));
const BASE = argv.base ?? "http://localhost:3000";
const QUIET = Number(argv.quiet ?? 10);
const CHANGES = Number(argv.changes ?? 3);

async function login(username) {
  const res = await fetch(`${BASE}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password: "password" }) });
  return (await res.json()).agentToken;
}
async function mcp(token) {
  const c = new Client({ name: "events-measure", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/api/mcp?format=compact`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return c;
}
const Any = { "~standard": { version: 1, vendor: "measure", validate: (value) => ({ value }) } };
const tokensOf = (s) => Math.ceil(s.length / 4);
let refusals = 0;

const agent = await mcp(await login("bob"));
const guest = await mcp(await login("alice"));
let day = 4;
async function bookOne() {
  for (let tries = 0; tries < 20; tries++, day++) {
    const date = new Date(Date.now() + day * 86400000).toISOString().slice(0, 10);
    const slots = (await guest.callTool({ name: "invoke", arguments: { name: "searchAvailability", args: { date, partySize: 2 } } })).structuredContent?.slots ?? [];
    if (slots.length === 0) continue;
    const r = await guest.callTool({ name: "invoke", arguments: { name: "createReservation", args: { slotId: slots[0].id, name: "Measure", partySize: 2 } } });
    const id = r.structuredContent?.reservation?.id;
    if (id) return id;
  }
  throw new Error("no slot to book");
}

/** One loop: `poll()` returns { seen: Set<id> | id | null, tokens, credits }. */
async function run(label, start, poll) {
  const totals = { calls: 0, tokens: 0, credits: 0 };
  let state = await start();
  for (let i = 0; i < CHANGES; i++) {
    for (let q = 0; q < QUIET; q++) {
      const r = await poll(state);
      state = r.state;
      Object.assign(totals, { calls: totals.calls + 1, tokens: totals.tokens + r.tokens, credits: totals.credits + r.credits });
    }
    const id = await bookOne();
    for (let tries = 0; ; tries++) {
      const r = await poll(state);
      state = r.state;
      Object.assign(totals, { calls: totals.calls + 1, tokens: totals.tokens + r.tokens, credits: totals.credits + r.credits });
      if (r.found.includes(id)) break;
      if (tries > 50) throw new Error(`${label}: change not detected`);
    }
  }
  return { label, perChange: { calls: Math.round((totals.calls / CHANGES) * 10) / 10, tokens: Math.round(totals.tokens / CHANGES), credits: Math.round((totals.credits / CHANGES) * 10) / 10 } };
}

const events = await run(
  "events/poll",
  async () => (await agent.request({ method: "events/poll", params: { name: "reservation.created", arguments: {}, cursor: null } }, Any)).cursor,
  async (cursor) => {
    const r = await agent.request({ method: "events/poll", params: { name: "reservation.created", arguments: {}, cursor } }, Any);
    // What the model reads: the events, not the cursor bookkeeping a client SDK keeps.
    return { state: r.cursor, found: r.events.map((e) => e.data.reservationId), tokens: tokensOf(JSON.stringify(r.events)), credits: r._meta?.["navwebmcp/credits"]?.charged ?? 0 };
  }
);

const list = await run(
  "listAllReservations",
  async () => new Set(((await agent.callTool({ name: "invoke", arguments: { name: "listAllReservations", args: {} } })).structuredContent?.reservations ?? []).map((x) => x.id)),
  async (known) => {
    const r = await agent.callTool({ name: "invoke", arguments: { name: "listAllReservations", args: {} } });
    if (r.isError) {
      // Out of credits: an agent waits as told, then polls again. The refusal still counts.
      const wait = r._meta?.["navwebmcp/credits"]?.retryAfterMs ?? 1000;
      refusals++;
      await new Promise((ok) => setTimeout(ok, wait));
      return { state: known, found: [], tokens: tokensOf(r.content[0].text), credits: 0 };
    }
    const ids = (r.structuredContent?.reservations ?? []).map((x) => x.id);
    return { state: new Set(ids), found: ids.filter((id) => !known.has(id)), tokens: tokensOf(r.content[0].text), credits: r._meta?.["navwebmcp/credits"]?.charged ?? 0 };
  }
);

console.log(`Waiting for a new reservation: ${QUIET} quiet polls before each change, ${CHANGES} changes. Per detected change:`);
console.log("| Loop | Calls | Tokens read | Credits |");
console.log("|---|---|---|---|");
for (const r of [events, list]) console.log(`| ${r.label} | ${r.perChange.calls} | ${r.perChange.tokens} | ${r.perChange.credits} |`);
console.log(`listAllReservations polls refused for credits (and retried after retryAfterMs): ${refusals}`);
await Promise.all([agent.close(), guest.close()]);
