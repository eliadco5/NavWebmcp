#!/usr/bin/env node
// Records a video walkthrough of secure payment input (NavWebMcp 3.8.0):
// an agent asks to pay a bill, the user pays on the site's own page, and the
// agent finishes with only a ref and gets back only the last 4 digits.
//
//   node scripts/record-secure-payment-demo.mjs [baseUrl] [outDir]
//
// Needs the dev server running (default http://localhost:3107) and Playwright's
// Chromium. Writes <outDir>/secure-payment-demo.webm (and .mp4 if ffmpeg is on PATH).
import { chromium } from "playwright";
import { mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const BASE = process.argv[2] ?? "http://localhost:3107";
const OUT = resolve(process.argv[3] ?? "demo-output");
const SIZE = { width: 1280, height: 720 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

rmSync(join(OUT, "raw"), { recursive: true, force: true });
mkdirSync(join(OUT, "raw"), { recursive: true });

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: SIZE, recordVideo: { dir: join(OUT, "raw"), size: SIZE } });
const page = await context.newPage();

// ── The "agent" side: real calls to the server, the same session as the user ──
const login = await context.request.post(`${BASE}/api/login`, { data: { username: "bob", password: "password" } });
if (!(await login.json()).success) throw new Error("login failed");
const call = async (name, params) => (await context.request.post(`${BASE}/api/call`, { data: { name, params } })).json();
await call("checkOutGuest", { reservationId: "res_001", confirm: true }); // a closed bill to pay

// ── A chat transcript scene, rendered locally ──────────────────────────────
const CHAT_CSS = `
  * { box-sizing: border-box; } body { margin: 0; font: 16px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; background: #0f1117; color: #e6e8ee; }
  header { padding: 18px 32px; border-bottom: 1px solid #262a36; display: flex; justify-content: space-between; align-items: center; }
  header b { font-size: 18px; } header span { color: #8b91a3; font-size: 14px; }
  #log { padding: 24px 32px; display: flex; flex-direction: column; gap: 14px; height: calc(100vh - 140px); overflow: hidden; }
  .m { max-width: 78%; padding: 12px 16px; border-radius: 14px; animation: in .35s ease-out; white-space: pre-wrap; }
  .user { align-self: flex-end; background: #3b5bdb; color: #fff; }
  .agent { align-self: flex-start; background: #1c2030; border: 1px solid #2c3246; }
  .tool { align-self: flex-start; font: 13px/1.5 ui-monospace, Consolas, monospace; background: #11151f; border: 1px solid #2c3246; color: #a9b4cc; max-width: 92%; }
  .tool .t { color: #ffd43b; font-weight: 600; } .ok { color: #69db7c; } .err { color: #ff8787; }
  a { color: #74c0fc; }
  #cap { position: fixed; left: 0; right: 0; bottom: 0; padding: 16px 32px; background: #ffd43b; color: #111; font-weight: 600; font-size: 18px; }
  @keyframes in { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: none; } }`;

async function chatScene(title) {
  await page.setContent(`<html><head><style>${CHAT_CSS}</style></head><body>
    <header><b>🤖 AI agent chat</b><span>${title}</span></header><div id="log"></div><div id="cap"></div></body></html>`);
}
async function say(cls, html, wait = 1400) {
  await page.evaluate(([c, h]) => {
    const d = document.createElement("div");
    d.className = `m ${c}`;
    d.innerHTML = h;
    const log = document.getElementById("log");
    log.appendChild(d);
    while (log.scrollHeight > log.clientHeight && log.children.length > 1) log.removeChild(log.firstChild);
  }, [cls, html]);
  await sleep(wait);
}
async function typeUser(text, wait = 900) {
  await say("user", "", 0);
  for (let i = 1; i <= text.length; i++) {
    await page.evaluate((t) => { document.querySelector("#log .user:last-child").textContent = t; }, text.slice(0, i));
    await sleep(28);
  }
  await sleep(wait);
}
const caption = (text) => page.evaluate((t) => {
  // The Next.js dev badge sits over the caption's corner.
  document.querySelectorAll("nextjs-portal").forEach((e) => e.remove());
  let c = document.getElementById("cap");
  if (!c) {
    c = document.createElement("div");
    c.id = "cap";
    c.setAttribute("style", "position:fixed;left:0;right:0;bottom:0;padding:16px 32px;background:#ffd43b;color:#111;font:600 18px system-ui,sans-serif;z-index:99999");
    document.body.appendChild(c);
  }
  c.textContent = t;
}, text);
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const json = (o) => esc(JSON.stringify(o, null, 2));

// ── Scene 0: title ──────────────────────────────────────────────────────────
await page.setContent(`<html><body style="margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#0f1117;color:#fff;font-family:system-ui,sans-serif;text-align:center">
  <div style="font-size:20px;color:#ffd43b;letter-spacing:.08em">NAVWEBMCP 3.8.0</div>
  <h1 style="font-size:46px;margin:14px 0">Secure payments the AI never sees</h1>
  <p style="font-size:22px;color:#a9b4cc;max-width:900px">The agent starts the payment. The user enters the card on the site's own page.<br>The card goes straight to the function: never to the model, the chat or the logs.</p></body></html>`);
await sleep(4500);

// ── Scene 1: the agent asks ─────────────────────────────────────────────────
await chatScene("connected to AgentBridge Hospitality");
await caption("1 · The user asks the agent to pay a bill");
await typeUser("Pay my dinner bill for reservation res_001, and add a $5 tip.");
await say("agent", "Sure, I'll start the payment.", 900);
const asked = await call("payBill", { reservationId: "res_001", tip: 5 });
const ask = asked.error.input.ask[0];
await caption("2 · The agent calls payBill WITHOUT any card details");
await say("tool", `<span class="t">→ payBill</span> ${json({ reservationId: "res_001", tip: 5 })}`, 1300);
await say("tool", `<span class="t">← ${asked.error.code}</span>\n${json({ field: ask.field, mode: ask.mode, url: ask.url, ref: ask.ref })}`, 2600);
await caption("3 · The server answers with a secure page link and an opaque ref: no card form in the chat");
await say("agent", `To pay, please open this secure page and enter your card there (or use Google Pay / Apple Pay):\n<a>${BASE}${ask.url}</a>\nI never see your card details. Tell me when you're done.`, 3800);

// ── Scene 2: the user pays on the site ──────────────────────────────────────
await page.goto(`${BASE}${ask.url}`);
await page.waitForSelector("#cc-number");
await sleep(600);
await caption("4 · The user opens the site's own payment page: only they can use it, once, for 10 minutes");
await sleep(3200);
await caption("5 · The card is typed here, on the site, not in the chat");
await page.click("#cc-number");
await page.keyboard.type("4242 4242 4242 4242", { delay: 70 });
await page.click("#cc-exp");
await page.keyboard.type("12/30", { delay: 110 });
await page.click("#cc-csc");
await page.keyboard.type("123", { delay: 140 });
await sleep(900);
await page.click("[data-testid=pay-submit]");
await page.waitForSelector("[data-testid=pay-done]");
await caption("6 · The server tokenizes the card and drops the number: it keeps a token, the brand and the last 4");
await sleep(4200);

// ── Scene 3: the agent finishes with the ref ────────────────────────────────
await chatScene("connected to AgentBridge Hospitality");
await caption("7 · The agent re-calls with only the ref");
await typeUser("Done, I've paid on the page.");
const paid = await call("payBill", { reservationId: "res_001", tip: 5, paymentMethod: ask.ref });
await say("tool", `<span class="t">→ payBill</span> ${json({ reservationId: "res_001", tip: 5, paymentMethod: ask.ref })}`, 1500);
await say("tool", `<span class="t ok">← success</span>\n${json(paid.data)}`, 2400);
await caption("8 · The function charged the real card; the agent got back only the brand and last 4");
await say("agent", `Paid ✅ $${paid.data.amount.toFixed(2)} with ${paid.data.brand} •••• ${paid.data.last4} (payment ${paid.data.paymentId}).`, 3600);

// ── Scene 4: the guard rails ────────────────────────────────────────────────
await chatScene("what if the agent tries to cheat?");
await caption("9 · A card number pasted into the arguments is refused, and never echoed or logged");
const pasted = await call("payBill", { reservationId: "res_001", paymentMethod: "4242424242424242" });
await say("tool", `<span class="t">→ payBill</span> ${json({ reservationId: "res_001", paymentMethod: "4242 •••• (a raw card number)" })}`, 1300);
await say("tool", `<span class="t err">← ${pasted.error.code}</span>\n${json({ message: pasted.error.message })}`, 2800);
await caption("10 · The ref works once: replaying it is refused");
const replay = await call("payBill", { reservationId: "res_001", tip: 5, paymentMethod: ask.ref });
await say("tool", `<span class="t">→ payBill</span> ${json({ paymentMethod: ask.ref })}`, 1100);
await say("tool", `<span class="t err">← ${replay.error.code}</span>\n${json({ message: replay.error.message })}`, 3400);

// ── Outro ───────────────────────────────────────────────────────────────────
await page.setContent(`<html><body style="margin:0;height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#0f1117;color:#fff;font-family:system-ui,sans-serif">
  <h1 style="font-size:38px;margin-bottom:26px">What the AI saw</h1>
  <div style="font-size:22px;line-height:1.9;color:#a9b4cc">
    ✅ a link and an opaque ref (<code style="color:#ffd43b">sec_…</code>)<br>
    ✅ "succeeded", visa •••• 4242<br>
    ❌ the card number, expiry or CVC: never</div>
  <p style="margin-top:30px;color:#8b91a3;font-size:17px">MCP clients with URL elicitation open the page for the user · the in-page agent uses a popup · Stripe adds Apple Pay</p></body></html>`);
await sleep(5000);

await context.close();
await browser.close();

// The video file Playwright wrote, renamed; and an mp4 if ffmpeg is available.
const raw = readdirSync(join(OUT, "raw")).find((f) => f.endsWith(".webm"));
const webm = join(OUT, "secure-payment-demo.webm");
renameSync(join(OUT, "raw", raw), webm);
rmSync(join(OUT, "raw"), { recursive: true, force: true });
const mp4 = join(OUT, "secure-payment-demo.mp4");
const ff = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-i", webm, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", mp4], { stdio: "inherit" });
console.log(ff.status === 0 ? `wrote ${webm}\nwrote ${mp4}` : `wrote ${webm} (no mp4: ffmpeg failed or missing)`);
