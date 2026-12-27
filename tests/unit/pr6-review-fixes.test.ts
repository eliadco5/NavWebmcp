// Regression tests for the Copilot review of PR #6.
import { describe, expect, it, beforeEach } from "vitest";
import { scrubText } from "@/lib/audit/redact";
import { markOnce } from "@/lib/one-use";
import { withSharedLock } from "@/lib/shared-lock";
import { scrubSecretValue } from "../../packages/bug-reporter/src/secrets";
import { resetCapture, getNetworkLog } from "../../packages/bug-reporter/src/capture";

describe("secrets scrubbing", () => {
  it("matches secret keys case-insensitively", () => {
    const out = scrubSecretValue({ Authorization: "Basic dXNlcjpwdw==", Cookie: "a=b", ok: 1 });
    expect(out).toEqual({ Authorization: "[redacted]", Cookie: "[redacted]", ok: 1 });
  });
  it("redacts a subtree past the depth limit instead of returning it", () => {
    let v: unknown = { password: "hunter2" };
    for (let i = 0; i < 50; i++) v = { n: v };
    expect(JSON.stringify(scrubSecretValue(v))).not.toContain("hunter2");
  });
});

describe("audit text redaction", () => {
  it("masks a phone number that follows an ISO date", () => {
    const out = scrubText("2026-12-25 212-555-1234");
    expect(out).not.toContain("555-1234");
    expect(out.startsWith("2026-12-25")).toBe(true);
  });
  it("leaves a lone date", () => {
    expect(scrubText("on 2026-12-25 at noon")).toBe("on 2026-12-25 at noon");
  });
});

describe("markOnce strict", () => {
  beforeEach(() => { globalThis.__oneUse = undefined; });
  it("claims once without Redis configured", async () => {
    delete process.env.REDIS_URL;
    expect(await markOnce("t", "a", 1000, Date.now(), { strict: true })).toBe(true);
    expect(await markOnce("t", "a", 1000, Date.now(), { strict: true })).toBe(false);
  });
});

describe("capture generation", () => {
  it("reset empties the network log", () => {
    resetCapture();
    expect(getNetworkLog()).toEqual([]);
  });
});

describe("shared lock", () => {
  it("runs callers for one key one at a time", async () => {
    let inside = 0, max = 0;
    const job = () => withSharedLock("k", async () => {
      inside++; max = Math.max(max, inside);
      await new Promise((r) => setTimeout(r, 5));
      inside--;
    });
    await Promise.all([job(), job(), job(), job()]);
    expect(max).toBe(1);
  });
});
