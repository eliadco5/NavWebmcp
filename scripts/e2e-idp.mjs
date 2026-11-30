// End-to-end organisation sign-in against a real IdP (NavWebMcp 2.11.0).
//
//   npm run test:idp                 start Keycloak (docker compose --profile idp),
//                                    build nothing (run `npm run build` first), start
//                                    the app on :3000 in AUTH_MODE=idp, run the checks
//                                    in a real browser, stop everything
//   npm run test:idp -- --keep       leave Keycloak running afterwards
//   npm run test:idp -- --no-docker  use a Keycloak already on :8180
//
// Keycloak's realm (scripts/keycloak/navwebmcp-realm.json) has five people:
// frontdesk (support), manager (admin), reader (support + listPayments),
// contractor (support, cancelReservation and listAllReservations denied) and
// stranger (no mapped group). Every check signs in through Keycloak's own login
// page, by OIDC and by SAML, then calls the app as that person and as their agent.
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const keep = args.includes("--keep");
const noDocker = args.includes("--no-docker");
const KC = "http://localhost:8180";
const REALM = `${KC}/realms/navwebmcp`;
const APP = "http://localhost:3000";
const req = createRequire(pathToFileURL(process.cwd() + "/package.json"));
const pw = await import(pathToFileURL(req.resolve("playwright")));
const chromium = pw.chromium ?? pw.default.chromium;
const { Client, StreamableHTTPClientTransport } = await import(pathToFileURL(req.resolve("@modelcontextprotocol/client")));

let pass = 0;
let failCount = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { failCount++; console.log(`  FAIL ${name}`, extra !== undefined ? JSON.stringify(extra).slice(0, 400) : ""); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(url, tries = 120) {
  for (let i = 0; i < tries; i++) {
    try { if ((await fetch(url)).ok) return true; } catch { /* not yet */ }
    await sleep(1000);
  }
  throw new Error(`${url} did not come up`);
}
const sh = (cmd, a) => spawnSync(cmd, a, { stdio: "inherit", shell: process.platform === "win32" });

if (!noDocker) {
  if (sh("docker", ["compose", "--profile", "idp", "up", "-d", "keycloak"]).status !== 0) process.exit(1);
}
await waitFor(`${REALM}/.well-known/openid-configuration`);
const descriptor = await (await fetch(`${REALM}/protocol/saml/descriptor`)).text();
const samlCert = descriptor.match(/<ds:X509Certificate>([^<]+)<\/ds:X509Certificate>/)?.[1];
if (!samlCert) throw new Error("No signing certificate in Keycloak's SAML descriptor");

const env = {
  ...process.env,
  REDIS_URL: "",
  DEMO_MODE: "",
  AUTH_MODE: "idp",
  APP_BASE_URL: APP,
  IDP_ISSUER: REALM,
  IDP_CLIENT_ID: "navwebmcp-app",
  IDP_CLIENT_SECRET: "navwebmcp-secret",
  IDP_ROLE_MAP: JSON.stringify({ "hotel-guests": "customer", "hotel-front-desk": "support", "hotel-managers": "admin" }),
  IDP_PERMISSION_MAP: JSON.stringify({
    "finance-readers": { grant: ["listPayments", "getPaymentRecord"] },
    contractors: { deny: ["cancelReservation", "listAllReservations"] },
  }),
  SAML_ENTRY_POINT: `${REALM}/protocol/saml`,
  SAML_IDP_CERT: samlCert,
  SAML_IDP_ISSUER: REALM,
};
const server = spawn("npx", ["next", "start", "-p", "3000"], { env, shell: process.platform === "win32", stdio: ["ignore", "ignore", "inherit"] });
const stop = () => {
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(server.pid), "/T", "/F"], { stdio: "ignore" });
  else server.kill();
};
let browser;
try {
  await waitFor(`${APP}/login`);
  browser = await chromium.launch();

  /** Sign in through Keycloak's login page; returns the page, its cookies and /api/me. */
  async function signIn(username, protocol = "oidc") {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${APP}/login`);
    await page.click(`[data-sso="${protocol}"]`);
    await page.waitForURL(/localhost:8180/);
    await page.fill("#username", username);
    await page.fill("#password", "password");
    await page.click("#kc-login");
    await page.waitForURL((u) => u.href.startsWith(APP), { timeout: 20000 });
    const me = await page.evaluate(async () => {
      const r = await fetch("/api/me");
      return { status: r.status, body: await r.json().catch(() => null) };
    });
    const call = (name, params = {}) => page.evaluate(async ([n, p]) => (await fetch("/api/call", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: n, params: p }),
    })).json(), [name, params]);
    return { context, page, me, url: page.url(), call };
  }
  async function mcp(token) {
    const t = new StreamableHTTPClientTransport(new URL(`${APP}/api/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
    const c = new Client({ name: "e2e-idp", version: "1.0.0" });
    await c.connect(t);
    return c;
  }
  const json = (r) => JSON.parse(r.content[0].text);

  console.log("OIDC sign-in (Keycloak)");
  const fran = await signIn("frontdesk");
  check("frontdesk signs in by OIDC as support, without a role switcher", fran.me.status === 200 && fran.me.body.user.role === "support" && fran.me.body.user.signIn === "idp", fran.me);
  check("display name and email come from the IdP", fran.me.body.user.displayName === "Fran Desk" && fran.me.body.user.username === "frontdesk@hotel.test", fran.me.body.user);
  check("the role switcher is not shown", (await fran.page.locator("text=demo mode").count()) === 0);
  const mona = await signIn("manager");
  check("manager signs in as admin", mona.me.body?.user.role === "admin", mona.me);
  const sam = await signIn("stranger").catch((e) => ({ url: String(e) }));
  check("a person with no mapped group is turned away", /\/login\?error=no_access/.test(sam.url), sam.url);

  console.log("per-operation grants and denies");
  const rita = await signIn("reader");
  const pay = await rita.call("listPayments", { date: new Date().toISOString().slice(0, 10) });
  check("reader (support + finance-readers) may call listPayments, an admin operation", pay.success === true, pay);
  const franPay = await fran.call("listPayments", { date: new Date().toISOString().slice(0, 10) });
  check("frontdesk (support) may not", franPay.error?.code === "FORBIDDEN", franPay);
  const cody = await signIn("contractor");
  const all = await cody.call("listAllReservations", {});
  check("contractor's listAllReservations is denied by policy", all.error?.code === "FORBIDDEN" && /access policy/.test(all.error.message), all);
  check("frontdesk's listAllReservations is allowed", (await fran.call("listAllReservations", {})).success === true);

  console.log("the agent of an SSO user");
  const agent = await mcp(rita.me.body.agentToken);
  const caps = (await agent.callTool({ name: "getCapabilities", arguments: {} })).structuredContent;
  check("reader's agent sees listPayments in getCapabilities", caps.tools.some((t) => t.name === "listPayments"), caps.count);
  const ctx = (await agent.callTool({ name: "getContext", arguments: {} })).structuredContent;
  check("getContext says signed in by OIDC, with the groups and grants", ctx.signIn?.mode === "idp" && ctx.signIn.protocol === "oidc" && ctx.signIn.groups.includes("finance-readers") && ctx.signIn.grants?.includes("listPayments"), ctx.signIn);
  const agentPay = json(await agent.callTool({ name: "invoke", arguments: { name: "listPayments", args: { date: new Date().toISOString().slice(0, 10) } } }));
  check("reader's agent can call the granted operation", Array.isArray(agentPay.payments), agentPay);
  const franAgent = await mcp(fran.me.body.agentToken);
  const franCaps = (await franAgent.callTool({ name: "getCapabilities", arguments: {} })).structuredContent;
  check("two support users get different capabilityHash", franCaps.capabilityHash !== caps.capabilityHash, { a: franCaps.capabilityHash, b: caps.capabilityHash });

  console.log("SAML sign-in (Keycloak)");
  const omar = await signIn("manager", "saml");
  check("manager signs in by SAML as admin", omar.me.status === 200 && omar.me.body.user.role === "admin" && omar.me.body.user.signIn === "idp", omar.me);
  const samlAgent = await mcp(omar.me.body.agentToken);
  const samlCtx = (await samlAgent.callTool({ name: "getContext", arguments: {} })).structuredContent;
  check("getContext says SAML, issuer the realm", samlCtx.signIn?.protocol === "saml" && samlCtx.signIn.issuer === REALM, samlCtx.signIn);
  const codySaml = await signIn("contractor", "saml");
  check("contractor by SAML is support with the deny", codySaml.me.body?.user?.role === "support" && (await codySaml.call("listAllReservations", {})).error?.code === "FORBIDDEN", { url: codySaml.url, me: codySaml.me });

  console.log("access removed at the IdP");
  const admin = await (await fetch(`${KC}/realms/master/protocol/openid-connect/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "password", client_id: "admin-cli", username: "admin", password: "admin" }),
  })).json();
  const kc = (path, init = {}) => fetch(`${KC}/admin/realms/navwebmcp${path}`, { ...init, headers: { Authorization: `Bearer ${admin.access_token}`, "Content-Type": "application/json", ...(init.headers ?? {}) } });
  const [readerUser] = await (await kc("/users?username=reader&exact=true")).json();
  const groups = await (await kc("/groups")).json();
  const fin = groups.find((g) => g.name === "finance-readers");
  const desk = groups.find((g) => g.name === "hotel-front-desk");
  await kc(`/users/${readerUser.id}/groups/${fin.id}`, { method: "DELETE" });
  await rita.context.close();
  const rita2 = await signIn("reader");
  check("after leaving finance-readers and signing in again, reader loses listPayments", (await rita2.call("listPayments", { date: new Date().toISOString().slice(0, 10) })).error?.code === "FORBIDDEN");
  const oldAgentPay = json(await (await mcp(rita.me.body.agentToken)).callTool({ name: "invoke", arguments: { name: "listPayments", args: { date: new Date().toISOString().slice(0, 10) } } }));
  check("and the agent token minted before loses it too, without a new token", oldAgentPay.code === "FORBIDDEN", oldAgentPay);
  await kc(`/users/${readerUser.id}/groups/${desk.id}`, { method: "DELETE" });
  const rita3 = await signIn("reader").catch((e) => ({ url: String(e) }));
  check("with no mapped group left, reader is turned away", /\/login\?error=no_access/.test(rita3.url), rita3.url);
  const gone = await fetch(`${APP}/api/mcp`, { method: "POST", headers: { Authorization: `Bearer ${rita.me.body.agentToken}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
  check("and their agent token is refused (401)", gone.status === 401, gone.status);
  // Put reader back for the next run.
  await kc(`/users/${readerUser.id}/groups/${desk.id}`, { method: "PUT" });
  await kc(`/users/${readerUser.id}/groups/${fin.id}`, { method: "PUT" });

  console.log("password sign-in is off");
  const pwd = await fetch(`${APP}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "bob", password: "password" }) });
  check("POST /api/login → 403 SSO_REQUIRED", pwd.status === 403 && (await pwd.json()).error.code === "SSO_REQUIRED");
} catch (err) {
  failCount++;
  console.error("  FAIL", err);
} finally {
  await browser?.close();
  stop();
  if (!noDocker && !keep) sh("docker", ["compose", "--profile", "idp", "down"]);
}
console.log(`\n${pass} passed, ${failCount} failed`);
process.exit(failCount ? 1 : 0);
