// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { sendBugReport } from "../src/send";
import type { BugReportInput } from "../src/types";

const report = {
  category: "other", description: "x",
  page: { url: "http://t/", viewport: { width: 1, height: 1 }, userAgent: "t" },
  console: [], network: [], recentAudit: [],
} as BugReportInput;

afterEach(() => vi.unstubAllGlobals());

describe("sendBugReport", () => {
  it("posts the JSON, uploads each file with the token, then finalizes", async () => {
    const calls: { url: string; method: string; token?: string }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const headers = (init.headers ?? {}) as Record<string, string>;
      calls.push({ url, method: init.method ?? "GET", token: headers["x-upload-token"] });
      if (url === "/bugs") return Response.json({ success: true, data: { id: "bug_1", sinks: [{ sink: "store", ok: true }], uploadToken: "tok" } });
      if (url.endsWith("/attachments/video")) return new Response("no", { status: 413 });
      if (url.endsWith("/finalize")) return Response.json({ success: true, data: { sinks: [{ sink: "store", ok: true }, { sink: "jira", ok: true, ref: "W-1" }] } });
      return Response.json({ success: true });
    }));
    const states: string[] = [];
    const out = await sendBugReport(report, [
      { kind: "after", blob: new Blob(["a"], { type: "image/png" }) },
      { kind: "video", blob: new Blob(["v"], { type: "video/webm" }) },
    ], { endpoint: "/bugs/", onUpload: (k, s) => states.push(`${k}:${s}`) });

    expect(out).toEqual({ id: "bug_1", sinks: [{ sink: "store", ok: true }, { sink: "jira", ok: true, ref: "W-1" }], failedUploads: ["video"] });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      "POST /bugs", "PUT /bugs/bug_1/attachments/after", "PUT /bugs/bug_1/attachments/video", "POST /bugs/bug_1/finalize",
    ]);
    expect(calls.slice(1).every((c) => c.token === "tok")).toBe(true);
    expect(states).toEqual(expect.arrayContaining(["after:done", "video:failed"]));
  });

  it("throws the server's message when the submit fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ success: false, error: { message: "Login required." } }, { status: 401 })));
    await expect(sendBugReport(report, [])).rejects.toThrow("Login required.");
  });
});
