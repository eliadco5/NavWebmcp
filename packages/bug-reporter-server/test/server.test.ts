import { describe, it, expect, vi } from "vitest";
import {
  createBugReportHandler, hmacUploadTokens, memoryAttachmentStore, memoryReportStore, redisAttachmentStore,
  jiraConfigFromEnv, jiraSink, type BugReportSink, type RedisLike,
} from "../src/index";

const REPORT = {
  category: "wrong-value",
  description: "Party size should be 2",
  page: { url: "https://app.test/#reservations", viewport: { width: 1280, height: 800 }, userAgent: "test" },
  network: [{
    method: "POST", url: "/api/call", status: 200, durationMs: 12, ts: "2026-11-30T10:00:00.000Z",
    op: { name: "listReservations", params: {}, success: true },
  }],
};

const ann = { id: "u_ann", role: "staff", displayName: "Ann" };
const BASE = "https://app.test/api/bug-report";

function setup(opts: { sinks?: BugReportSink[]; admin?: boolean } = {}) {
  const store = memoryReportStore({ max: 3 });
  const attachments = memoryAttachmentStore({ capBytes: 1_000 });
  const h = createBugReportHandler({
    authorize: {
      submit: (req) => (req.headers.get("x-user") === "ann" ? ann : null),
      read: () => opts.admin ?? false,
    },
    store, attachments, secret: "test-secret-test-secret-test-secret", sinks: opts.sinks,
  });
  return { h, store, attachments };
}

const post = (body: unknown, user = "ann") =>
  new Request(BASE, { method: "POST", headers: { "x-user": user, "content-type": "application/json" }, body: JSON.stringify(body) });

async function submitted(h: ReturnType<typeof setup>["h"]) {
  const res = await h.handle(post(REPORT), "/api/bug-report");
  const body = await res.json() as { data: { id: string; uploadToken: string; sinks: unknown[] } };
  return body.data;
}

describe("createBugReportHandler", () => {
  it("submits, uploads, finalizes and serves an attachment through one catch-all", async () => {
    let seen: number[] = [];
    const send = vi.fn(async (_r: unknown, ctx: { getAttachment(k: "after"): Promise<{ data: Buffer } | null> }) => {
      seen = [...((await ctx.getAttachment("after"))?.data ?? [])];
      return { ref: "T-1", url: "https://tracker.test/T-1" };
    });
    const { h, store } = setup({ admin: true, sinks: [{ name: "tracker", phase: "finalize", enabled: () => true, send }] });

    const { id, uploadToken, sinks } = await submitted(h);
    expect(id).toMatch(/^bug_/);
    expect(sinks).toEqual([{ sink: "store", ok: true, ref: id }]);
    expect(store.get(id)?.reporter).toEqual({ userId: "u_ann", role: "staff", displayName: "Ann" });
    expect(store.get(id)?.calls).toEqual([{ name: "listReservations", params: {}, success: true }]);

    const put = await h.handle(new Request(`${BASE}/${id}/attachments/after`, {
      method: "PUT", headers: { "content-type": "image/png", "x-upload-token": uploadToken }, body: new Uint8Array([1, 2, 3]),
    }));
    expect(await put.json()).toEqual({ success: true, data: { kind: "after", bytes: 3 } });

    const fin = await h.handle(new Request(`${BASE}/${id}/finalize`, { method: "POST", headers: { "x-upload-token": uploadToken } }));
    expect((await fin.json() as { data: { sinks: { sink: string }[] } }).data.sinks.map((s) => s.sink)).toEqual(["store", "tracker"]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([1, 2, 3]); // the finalize sink gets the uploaded attachment

    const get = await h.handle(new Request(`${BASE}/${id}/attachments/after`));
    expect(get.headers.get("content-type")).toBe("image/png");
    expect([...new Uint8Array(await get.arrayBuffer())]).toEqual([1, 2, 3]);
  });

  it("answers 401 without a reporter, 403 to readers who may not, and 404 for other routes", async () => {
    const { h } = setup();
    expect((await h.handle(post(REPORT, "nobody"))).status).toBe(401);
    const { id } = await submitted(h);
    expect((await h.handle(new Request(`${BASE}/${id}/attachments/after`))).status).toBe(403);
    expect((await h.handle(new Request(`${BASE}/${id}/nope`, { method: "POST" }))).status).toBe(404);
  });

  it("refuses uploads with another report's token, bad types, and over-size bodies", async () => {
    const { h } = setup();
    const a = await submitted(h);
    const b = await submitted(h);
    const up = (token: string, type: string, bytes: number) => h.upload(new Request(`${BASE}/${a.id}/attachments/before`, {
      method: "PUT", headers: { "content-type": type, "x-upload-token": token }, body: new Uint8Array(bytes),
    }), a.id, "before");
    expect((await up(b.uploadToken, "image/png", 5)).status).toBe(403);
    expect((await up(a.uploadToken, "text/html", 5)).status).toBe(415);
    expect((await up(a.uploadToken, "image/png", 1_000_001)).status).toBe(413);
    const big = await h.submit(new Request(BASE, { method: "POST", headers: { "x-user": "ann" }, body: "x".repeat(1_600_000) }));
    expect(big.status).toBe(413);
  });

  it("drops the attachments of reports the store evicts", async () => {
    const { h, attachments } = setup();
    const first = await submitted(h);
    await h.upload(new Request(`${BASE}/${first.id}/attachments/after`, {
      method: "PUT", headers: { "content-type": "image/png", "x-upload-token": first.uploadToken }, body: new Uint8Array(10),
    }), first.id, "after");
    expect(attachments.get(first.id, "after")).not.toBeNull();
    for (let i = 0; i < 3; i++) await submitted(h);
    expect(attachments.get(first.id, "after")).toBeNull();
  });

  it("needs a secret or upload tokens", () => {
    expect(() => createBugReportHandler({ authorize: { submit: () => null, read: () => false } })).toThrow(/secret/);
  });
});

describe("hmacUploadTokens", () => {
  it("binds a token to one report and expires it", () => {
    let t = 1_000;
    const tokens = hmacUploadTokens("s3cret", { ttlMs: 100, now: () => t });
    const tok = tokens.sign("bug_1");
    expect(tokens.verify(tok, "bug_1")).toBe(true);
    expect(tokens.verify(tok, "bug_2")).toBe(false);
    expect(tokens.verify(tok + "x", "bug_1")).toBe(false);
    expect(hmacUploadTokens("other", { now: () => t }).verify(tok, "bug_1")).toBe(false);
    t = 1_101;
    expect(tokens.verify(tok, "bug_1")).toBe(false);
  });
});

describe("attachment stores", () => {
  it("memory store refuses past its cap and never evicts another report's (3.13.2)", () => {
    const s = memoryAttachmentStore({ capBytes: 10 });
    s.put("a", "video", { mime: "video/webm", data: Buffer.alloc(6) });
    expect(() => s.put("b", "video", { mime: "video/webm", data: Buffer.alloc(6) })).toThrow(/full/);
    expect(s.get("a", "video")).not.toBeNull();
    expect(s.get("b", "video")).toBeNull();
    // Replacing a report's own attachment of the same kind is fine.
    s.put("a", "video", { mime: "video/webm", data: Buffer.alloc(8) });
    expect(s.bytes()).toBe(8);
  });

  it("redis store keeps mime and bytes in one key with a TTL, and falls back without a client", async () => {
    const kv = new Map<string, { v: string; ex: number }>();
    const client: RedisLike = {
      set: async (k, v, o) => { kv.set(k, { v, ex: o.EX }); return "OK"; },
      get: async (k) => kv.get(k)?.v ?? null,
      del: async (keys) => { keys.forEach((k) => kv.delete(k)); return keys.length; },
    };
    let up = true;
    const fallback = memoryAttachmentStore();
    const s = redisAttachmentStore({ client: () => (up ? client : null), key: (id, k) => `t:${id}:${k}`, ttlSeconds: 60, fallback });
    await s.put("r1", "after", { mime: "image/png", data: Buffer.from([7, 8]) });
    expect(kv.get("t:r1:after")?.ex).toBe(60);
    expect(await s.get("r1", "after")).toEqual({ mime: "image/png", data: Buffer.from([7, 8]) });
    await s.delete("r1", ["after"]);
    expect(kv.size).toBe(0);
    up = false;
    await s.put("r2", "after", { mime: "image/png", data: Buffer.from([1]) });
    expect(fallback.get("r2", "after")).not.toBeNull();
  });
});

describe("jira", () => {
  it("is configured only when all four settings are there", () => {
    expect(jiraConfigFromEnv({ JIRA_BASE_URL: "https://x.atlassian.net" })).toBeNull();
    expect(jiraConfigFromEnv({ JIRA_BASE_URL: "u", JIRA_EMAIL: "e", JIRA_API_TOKEN: "t", JIRA_PROJECT_KEY: "P" })).toEqual({ baseUrl: "u", email: "e", apiToken: "t", projectKey: "P" });
    expect(jiraSink(() => null).enabled()).toBe(false);
    expect(jiraSink({ baseUrl: "u", email: "e", apiToken: "t", projectKey: "P" }).enabled()).toBe(true);
  });
});

// 3.11.3 (security P3): an upload is authorised before its body is read, and
// read incrementally up to the limit, whatever length it declares.
describe("attachment upload bounds", () => {
  /** A body that counts how much of it the server pulled, and never ends on its own. */
  function endless(chunk = 1024) {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({ pull(c) { pulled += chunk; c.enqueue(new Uint8Array(chunk)); } });
    return { body, pulled: () => pulled };
  }

  it("refuses a missing or wrong upload token, or an unknown kind, before reading any of the body", async () => {
    const { h } = setup();
    const { id, uploadToken } = await submitted(h);
    for (const [token, kind] of [[null, "after"], ["nope", "after"], [uploadToken, "nonsense"]] as const) {
      const b = endless();
      const res = await h.upload(new Request(`${BASE}/${id}/attachments/${kind}`, {
        method: "PUT", body: b.body, duplex: "half", headers: { "content-type": "image/png", ...(token && { "x-upload-token": token }) },
      } as RequestInit), id, kind);
      expect([400, 403]).toContain(res.status);
      expect(b.pulled()).toBeLessThanOrEqual(64 * 1024); // at most what the runtime prefetches
    }
  });

  it("a chunked body with no length, over the limit, is 413 after reading about the limit", async () => {
    const store = memoryReportStore({ max: 3 });
    const h = createBugReportHandler({
      authorize: { submit: () => ann, read: () => false },
      store, attachments: memoryAttachmentStore({ capBytes: 1_000_000 }), secret: "test-secret-test-secret-test-secret", maxUploadBytes: 100_000,
    });
    const { id, uploadToken } = await submitted(h);
    const b = endless(4096);
    const res = await h.upload(new Request(`${BASE}/${id}/attachments/after`, {
      method: "PUT", body: b.body, duplex: "half", headers: { "content-type": "image/png", "x-upload-token": uploadToken },
    } as RequestInit), id, "after");
    expect(res.status).toBe(413);
    expect(b.pulled()).toBeLessThan(100_000 + 128 * 1024);
  });
});
