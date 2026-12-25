// @vitest-environment jsdom
// Security remediation P9 (NavWebMcp 3.13.0), the browser half: elements that
// show credentials give nothing away in a report (#21), and what was captured
// is dropped when the signed-in user changes (#84).
import { describe, it, expect, beforeEach } from "vitest";

beforeEach(() => {
  document.body.innerHTML = "";
});

const TOKEN = "ab1.dV9hbGljZS5jdXN0b21lci4xNzAw.c2lnbmF0dXJlc2lnbmF0dXJlc2ln";

describe("#21 the picked element and its parent", () => {
  it("an element marked data-bug-reporter-secret: no text, no HTML, no value", async () => {
    const { describeElement, setSecretPatterns } = await import("@navwebmcp/bug-reporter");
    const { APP_SECRET_PATTERNS } = await import("@/lib/bugreport/secret-patterns");
    setSecretPatterns(APP_SECRET_PATTERNS);
    document.body.innerHTML = `<div id="card"><p>Your agent token:</p><code data-bug-reporter-secret="">${TOKEN}</code><input type="password" value="hunter2"></div>`;
    const code = document.querySelector("code")!;
    const own = describeElement(code);
    expect(JSON.stringify(own)).not.toContain(TOKEN.slice(4, 20));
    // Picking the parent masks the secret child and the nested password.
    const parent = describeElement(document.getElementById("card")!);
    const all = JSON.stringify(parent);
    expect(all).not.toContain(TOKEN.slice(4, 20));
    expect(all).not.toContain("hunter2");
    expect(parent.text).toContain("Your agent token:");
  });

  it("a token-shaped string anywhere in the text is removed, marked or not", async () => {
    const { describeElement, setSecretPatterns } = await import("@navwebmcp/bug-reporter");
    const { APP_SECRET_PATTERNS } = await import("@/lib/bugreport/secret-patterns");
    setSecretPatterns(APP_SECRET_PATTERNS);
    document.body.innerHTML = `<pre id="cmd">claude mcp add --header "Authorization: Bearer ${TOKEN}"</pre>`;
    const info = describeElement(document.getElementById("cmd")!);
    expect(JSON.stringify(info)).not.toContain(TOKEN.slice(4, 20));
  });
});

describe("#84 captured data belongs to whoever was signed in", () => {
  it("resetDiagnostics drops the console, network and last responses", async () => {
    const { recordConsole, noteResponse, getConsoleLog, getNetworkLog, lastDataFor, resetDiagnostics } = await import("@navwebmcp/bug-reporter");
    recordConsole("log", ["guest g_001 card 4242"]);
    noteResponse("getPaymentRecord", { payment: { amount: 10 } });
    expect(getConsoleLog().length).toBeGreaterThan(0);
    await resetDiagnostics();
    expect(getConsoleLog()).toHaveLength(0);
    expect(getNetworkLog()).toHaveLength(0);
    expect(lastDataFor("getPaymentRecord").found).toBe(false);
  });

  it("the app drops them when the signed-in user or role changes, and on sign-out", async () => {
    const fs = await import("node:fs");
    const src = fs.readFileSync("app/providers.tsx", "utf8");
    expect(src).toMatch(/if \(lastWho\.current !== null && lastWho\.current !== who\) void resetDiagnostics\(\)/);
    expect(src).toMatch(/const logout = useCallback\(async \(\) => \{\s*await resetDiagnostics\(\);/);
  });
});
