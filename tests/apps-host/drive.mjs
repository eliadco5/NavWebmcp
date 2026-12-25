#!/usr/bin/env node
// npm run test:apps [-- --base=http://localhost:3000] — the MCP Apps views in a
// real browser, inside the test host (tests/apps-host, the official AppBridge),
// against a running server. Like scripts/e2e.mjs, it needs the server up (with
// REDIS_URL unset for a clean store) and Playwright's Chromium. Prints results,
// never tokens; screenshots go to $APPS_SHOTS when it's set.
import path from "node:path";
// 3.11.4: bookable dates run from today on (no past slots).
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
import { chromium } from "playwright";
import { createServer } from "vite";

const argv = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, "").split("="); return [k, v ?? true]; }));
const BASE = argv.base ?? "http://localhost:3000";
const SHOTS = process.env.APPS_SHOTS;
const PORT = 5199;

async function login(username) {
  const res = await fetch(`${BASE}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password: "password" }) });
  return (await res.json()).agentToken;
}

const host = await createServer({
  root: path.join(import.meta.dirname),
  configFile: false,
  logLevel: "warn",
  server: { port: PORT, strictPort: true, proxy: { "/api": { target: BASE, changeOrigin: true } } },
});
await host.listen();
const HOST = `http://localhost:${PORT}`;

const alice = await login("alice");
const bob = await login("bob");
const browser = await chromium.launch();
const results = [];
const check = (name, ok, detail) => { results.push(ok); console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || detail === undefined ? "" : ` ${JSON.stringify(detail).slice(0, 300)}`}`); };
const section = (s) => console.log(s);

async function open(token, tool, args, { era = "modern", theme = "light", shot, partialMs } = {}) {
  const page = await browser.newPage({ viewport: { width: 720, height: 900 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !/405|Failed to load resource/.test(m.text())) errors.push(m.text()); });
  const q = new URLSearchParams({ token, tool, args: JSON.stringify(args), era, theme, ...(partialMs && { partialMs: String(partialMs) }) });
  await page.goto(`${HOST}/?${q}`);
  if (partialMs) {
    await page.waitForFunction(() => window.__status === "partial", null, { timeout: 30000 });
  } else {
    await page.waitForFunction(() => window.__status === "ready" || String(window.__status).startsWith("error"), null, { timeout: 30000 });
  }
  const status = await page.evaluate(() => window.__status);
  const frame = page.frameLocator("#view");
  await page.waitForTimeout(400);
  if (shot && SHOTS) await page.screenshot({ path: `${SHOTS}/apps-${shot}.png`, fullPage: true });
  const events = () => page.evaluate(() => window.__events);
  return { page, frame, status, errors, events };
}
const noErrors = (errors) => check("no page errors", errors.length === 0, errors);

try {
  section("availability (searchAvailability)");
  {
    const { page, frame, status, errors, events } = await open(alice, "searchAvailability", { date: inDays(3), partySize: 2 }, { shot: "availability" });
    check("the view initialised and got the result (2026-07-28 client)", status === "ready", status);
    const tools = await page.evaluate(() => window.__tools);
    check("tools/list: book is app-only; show_dashboard and review_action listed", tools.find((t) => t.name === "book")?.ui?.visibility?.[0] === "app" && tools.some((t) => t.name === "show_dashboard") && tools.some((t) => t.name === "review_action"));
    check("the site's slot list (one .row per open slot)", (await frame.locator(".row").count()) > 0);
    await frame.getByRole("button", { name: "Book", exact: true }).first().click();
    const name = await frame.locator("#guest-name").inputValue();
    check("the name is prefilled from getContext", name.length > 0, name);
    await frame.getByRole("button", { name: "Confirm booking" }).click();
    await frame.getByRole("heading", { name: "Booked" }).waitFor({ timeout: 10000 });
    const ctx = (await events()).filter((e) => e[0] === "context");
    check("booking shows the confirmation and updates the model context", ctx.length === 1 && /booked reservation/.test(ctx[0][1].content[0].text), ctx);
    await frame.getByRole("button", { name: "Ask Claude about it" }).click();
    await page.waitForTimeout(200);
    const msgs = (await events()).filter((e) => e[0] === "message");
    check("Ask Claude about it posts a message to the chat", msgs.some((e) => /^I booked \S+:/.test(e[1].content[0].text)), msgs);
    await frame.getByRole("button", { name: /Open in NavWebMcp/ }).click();
    await page.waitForTimeout(200);
    const link = (await events()).find((e) => e[0] === "link");
    check("Open in NavWebMcp asks the host to open the site", !!link && link[1].startsWith(BASE), link);
    await frame.getByRole("button", { name: "Full screen" }).click();
    await frame.getByRole("button", { name: "Exit full screen" }).waitFor({ timeout: 5000 });
    check("Full screen asks the host for the fullscreen display mode", (await events()).some((e) => e[0] === "mode" && e[1] === "fullscreen"));
    noErrors(errors);
    await page.close();
  }
  {
    const { status, errors, page } = await open(alice, "searchAvailability", { date: inDays(4), partySize: 4 }, { era: "legacy" });
    check("2025 initialize client: the view is listed and renders", status === "ready", status);
    noErrors(errors);
    await page.close();
  }

  section("reservations (listReservations)");
  {
    const { page, frame, status, errors, events } = await open(alice, "listReservations", {}, { shot: "reservations" });
    check("ready", status === "ready", status);
    check("the site's reservation list (one .row each)", (await frame.locator(".row").count()) > 0);
    await frame.getByRole("button", { name: "Cancel…" }).first().click();
    await frame.getByText(/Cancel reservation .* for /).first().waitFor({ timeout: 10000 });
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/apps-reservations-preview.png`, fullPage: true });
    check("Cancel… shows the server's preview first", true);
    await frame.getByRole("button", { name: "Cancel reservation" }).click();
    await frame.locator(".badge", { hasText: "cancelled" }).first().waitFor({ timeout: 10000 });
    const ctx = (await events()).filter((e) => e[0] === "context");
    check("approving cancels it (with the token) and tells the model", ctx.length === 1 && /cancelled reservation/.test(ctx[0][1].content[0].text), ctx);
    noErrors(errors);
    await page.close();
  }

  section("confirm (review_action)");
  {
    // A reservation to cancel, booked through the server first.
    const setup = await open(alice, "searchAvailability", { date: inDays(5), partySize: 2 });
    await setup.frame.getByRole("button", { name: "Book", exact: true }).first().click();
    await setup.frame.getByRole("button", { name: "Confirm booking" }).click();
    await setup.frame.getByRole("heading", { name: "Booked" }).waitFor({ timeout: 10000 });
    const id = await setup.frame.locator("code").first().textContent();
    await setup.page.close();

    const { page, frame, status, errors, events } = await open(alice, "review_action", { name: "cancelReservation", args: { reservationId: id } }, { shot: "confirm" });
    check("ready", status === "ready", status);
    const result = await page.evaluate(() => window.__result);
    check("the model's copy of the result has no token", !JSON.stringify(result.content).includes(String(result._meta?.["io.navwebmcp/confirmationToken"])) && typeof result._meta?.["io.navwebmcp/confirmationToken"] === "string");
    await frame.getByText(/Cancel reservation/).first().waitFor({ timeout: 10000 });
    await frame.getByRole("button", { name: "Approve" }).click();
    await frame.getByRole("status").filter({ hasText: "Done" }).waitFor({ timeout: 10000 });
    const ctx = (await events()).filter((e) => e[0] === "context");
    check("Approve runs it and tells the model", ctx.length === 1 && /approved cancelReservation/.test(ctx[0][1].content[0].text), ctx);
    noErrors(errors);
    await page.close();
  }

  section("report and dashboard");
  {
    const { page, frame, status, errors } = await open(bob, "getWeeklyRevenueSummary", { weekStartDate: "2026-11-23" }, { shot: "report-weekly" });
    check("ready (getWeeklyRevenueSummary)", status === "ready", status);
    check("figures and a bar chart with one bar per day", (await frame.locator(".stat").count()) >= 4 && (await frame.locator("path.bar").count()) === 7, { stats: await frame.locator(".stat").count(), bars: await frame.locator("path.bar").count() });
    noErrors(errors);
    await page.close();
    const dark = await open(bob, "getDailyRevenueSummary", { date: "2026-11-27" }, { theme: "dark", shot: "report-daily-dark" });
    check("dark theme: the view follows the host", dark.status === "ready" && (await dark.frame.locator("html").getAttribute("data-theme")) === "dark");
    noErrors(dark.errors);
    await dark.page.close();
  }
  {
    const args = { title: "Tonight at a glance", panels: [{ name: "getOccupancy", title: "Tables" }, { name: "getDailyRevenueSummary", args: { date: "2026-11-27" }, title: "Revenue, 27 Nov" }, { name: "listAllReservations", title: "All reservations" }] };
    const streaming = await open(bob, "show_dashboard", args, { partialMs: 1500 });
    await streaming.frame.getByRole("heading", { name: "Tonight at a glance" }).waitFor({ timeout: 5000 });
    check("while the model writes the call: the title and a placeholder", (await streaming.frame.locator(".skeleton").count()) > 0);
    await streaming.page.close();
    const { page, frame, status, errors } = await open(bob, "show_dashboard", args, { shot: "dashboard" });
    check("dashboard ready", status === "ready", status);
    check("one section per panel", (await frame.locator("section.panel").count()) === 3, await frame.locator("section.panel").count());
    await frame.getByRole("button", { name: "Refresh" }).click();
    await frame.getByRole("button", { name: "Refresh" }).waitFor();
    check("Refresh re-runs show_dashboard through the host", (await frame.locator("section.panel").count()) === 3);
    noErrors(errors);
    await page.close();
  }
} finally {
  await browser.close();
  await host.close();
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
