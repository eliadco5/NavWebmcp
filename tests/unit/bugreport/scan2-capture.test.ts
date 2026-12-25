// @vitest-environment jsdom
// The 2026-12-25 scan and the Copilot review of PR 6
// (docs/plans/security-remediation-2.md), the bug reporter: what a report
// captures, and what the server strips again before storing one.
import { describe, it, expect, beforeEach } from "vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("C4 resetDiagnostics also drops captures still in flight", () => {
  it("a response that finishes after the reset is not recorded for the next user", async () => {
    (globalThis as Any).__bugCapture = undefined;
    let finish!: (s: string) => void;
    const body = new Promise<string>((r) => { finish = r; });
    window.fetch = (async () => new Response(new ReadableStream({
      async start(c) { c.enqueue(new TextEncoder().encode(await body)); c.close(); },
    }), { status: 200, headers: { "content-type": "application/json" } })) as Any;
    const cap = await import("@navwebmcp/bug-reporter");
    cap.installCapture();
    await window.fetch("/api/call", { method: "POST", body: JSON.stringify({ name: "getPaymentRecord", params: {} }) });
    await cap.resetDiagnostics();
    finish(JSON.stringify({ success: true, data: { payment: { guest: "previous user's" } } }));
    await new Promise((r) => setTimeout(r, 30));
    expect(cap.getNetworkLog()).toHaveLength(0);
    expect(cap.lastDataFor("getPaymentRecord").found).toBe(false);
  });

  it("a response after the reset that started after it is still recorded", async () => {
    const cap = await import("@navwebmcp/bug-reporter");
    await cap.resetDiagnostics();
    window.fetch = (async () => new Response(JSON.stringify({ success: true, data: { ok: 1 } }), { status: 200 })) as Any;
    (globalThis as Any).__bugCapture = undefined;
    cap.installCapture();
    await window.fetch("/api/call", { method: "POST", body: JSON.stringify({ name: "getWaitTime", params: {} }) });
    await new Promise((r) => setTimeout(r, 30));
    expect(cap.lastDataFor("getWaitTime").found).toBe(true);
  });
});

describe("C5 a scenario step masks marked descendants and labels", () => {
  it("clicking a button that holds a marked secret: the step's text has no secret", async () => {
    const { startScenario, stopScenario } = await import("@navwebmcp/bug-reporter");
    document.body.innerHTML = `<button id="b">Copy <span data-bug-reporter-secret="">zq-secret-value-0123456789</span></button>`;
    startScenario();
    (document.getElementById("b") as HTMLButtonElement).click();
    const sc = stopScenario() as Any;
    expect(JSON.stringify(sc)).not.toContain("zq-secret-value");
    expect(sc.steps[0].target.text).toContain("Copy");
  });

  it("an input whose label holds a marked secret: the label is masked", async () => {
    const { startScenario, stopScenario } = await import("@navwebmcp/bug-reporter");
    document.body.innerHTML = `<label for="i">Key <span data-bug-reporter-secret="">zq-label-secret-9876543210</span></label><input id="i" value="x">`;
    startScenario();
    const i = document.getElementById("i") as HTMLInputElement;
    i.value = "typed"; i.dispatchEvent(new Event("change", { bubbles: true }));
    const sc = stopScenario() as Any;
    expect(sc.steps.length).toBeGreaterThan(0);
    expect(JSON.stringify(sc)).not.toContain("zq-label-secret");
  });

  it("a label inside a marked element: masked entirely", async () => {
    const { startScenario, stopScenario } = await import("@navwebmcp/bug-reporter");
    document.body.innerHTML = `<div data-bug-reporter-secret=""><label>zq-wrapped-secret-1111 <input id="j"></label></div>`;
    startScenario();
    const j = document.getElementById("j") as HTMLInputElement;
    j.value = "typed"; j.dispatchEvent(new Event("change", { bubbles: true }));
    const sc = stopScenario() as Any;
    expect(sc.steps.length).toBeGreaterThan(0);
    expect(JSON.stringify(sc)).not.toContain("zq-wrapped-secret");
  });
});

describe("C6 over-depth values are replaced, not passed through", () => {
  it("a password 60 levels down is not kept", async () => {
    const { scrubSecretValue } = await import("@navwebmcp/bug-reporter/schema");
    let deep: Any = { password: "hunter2-deep", note: "Bearer abcdefghijklmnopqrstuv" };
    for (let i = 0; i < 60; i++) deep = { next: deep };
    const out = JSON.stringify(scrubSecretValue(deep));
    expect(out).not.toContain("hunter2-deep");
    expect(out).not.toContain("abcdefghijklmnop");
  });
});

describe("C7 secret keys match whatever their case or separator", () => {
  it("Authorization, Cookie, Set-Cookie, X-Api-Key, Client_Secret are redacted", async () => {
    const { scrubSecretValue } = await import("@navwebmcp/bug-reporter/schema");
    const out = JSON.stringify(scrubSecretValue({
      headers: { Authorization: "Basic dXNlcjpwYXNz", Cookie: "sid=abc123", "Set-Cookie": "sid=def456", "X-Api-Key": "k-777", Client_Secret: "cs-888", AccessToken: "at-999" },
    }));
    for (const v of ["dXNlcjpwYXNz", "abc123", "def456", "k-777", "cs-888", "at-999"]) expect(out).not.toContain(v);
  });
});

describe("S8 secret scrubbing is linear on any report that passes the size limits", () => {
  it("512 KB of repeated JWT prefixes with no dot: milliseconds", async () => {
    const { scrubSecretValue } = await import("@navwebmcp/bug-reporter/schema");
    const s = "-eyJ".repeat(130_000);
    const t = performance.now();
    scrubSecretValue({ s });
    expect(performance.now() - t).toBeLessThan(250);
  }, 120_000);

  it("an app pattern with a long tail and no terminator: milliseconds", async () => {
    const { scrubSecretValue } = await import("@navwebmcp/bug-reporter/schema");
    const { APP_SECRET_PATTERNS } = await import("@/lib/bugreport/secret-patterns");
    const s = "ab1.".repeat(120_000);
    const t = performance.now();
    scrubSecretValue({ s }, APP_SECRET_PATTERNS);
    expect(performance.now() - t).toBeLessThan(250);
  }, 120_000);

  it("real JWTs, bearer headers and app tokens are still redacted", async () => {
    const { scrubSecretValue } = await import("@navwebmcp/bug-reporter/schema");
    const { APP_SECRET_PATTERNS } = await import("@/lib/bugreport/secret-patterns");
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1X2FsaWNlIn0.c2lnbmF0dXJlc2lnbmF0dXJl";
    const app = "ab1.dV9hbGljZS5jdXN0b21lci4xNzAw.c2lnbmF0dXJlc2lnbmF0dXJlc2ln";
    const out = JSON.stringify(scrubSecretValue({ a: `token=${jwt}`, b: `Authorization: Bearer ${app}`, c: `see ${app} here` }, APP_SECRET_PATTERNS));
    expect(out).not.toContain("eyJzdWIiOiJ1X2FsaWNlIn0");
    expect(out).not.toContain("dV9hbGljZS5jdXN0b21lci4xNzAw");
  });
});
