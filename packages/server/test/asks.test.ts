// Gathering missing input (NavWebMcp 3.3.0) on its own: a made-up "send a
// gift" operation whose recipient and item the server asks for, the item's
// choices depending on the recipient.
import { describe, it, expect, beforeEach } from "vitest";
import { z } from "zod";
import {
  alwaysOnOperations, configure, defineOperation, execute, fail, invalidateOpCache, makeDispatch, missingAsks, ok,
  registerOperations, registry, installAuditRecorder, type OperationContext,
} from "../src/index.js";

let sent: { to: string; item: string; note?: string }[] = [];
let handlerRuns = 0;
let audited: { operation: string; errorCode?: string }[] = [];

const listWishes = defineOperation({
  name: "listWishes", title: "List wishes", description: "What a person wishes for.", module: "gifts",
  permission: "read", roles: ["member"],
  inputSchema: { person: z.string() },
  outputSchema: { wishes: z.array(z.string()) },
  async handler({ person }) {
    if (person === "nobody") return fail("NOT_FOUND", "No such person.");
    return ok({ wishes: person === "ana" ? ["book", "plant"] : [] });
  },
});

const sendGift = defineOperation({
  name: "sendGift", title: "Send a gift", description: "Sends one gift.", module: "gifts",
  permission: "write", roles: ["member"],
  inputSchema: {
    to: z.string().min(1).describe("Who gets it"),
    item: z.string().describe("What to send"),
    wrap: z.boolean().describe("Gift-wrap it"),
    note: z.string().max(200).optional(),
  },
  outputSchema: { sent: z.string() },
  asks: {
    to: { prompt: "Who is the gift for?" },
    item: {
      prompt: "Which gift?",
      dependsOn: ["to"],
      async options(known, ctx) {
        const r = (await makeDispatch(ctx)("listWishes", { person: known.to })) as { success: boolean; data?: { wishes: string[] }; error?: { code: string; message: string } };
        if (!r.success) return fail(r.error!.code, r.error!.message);
        if (r.data!.wishes.length === 0) return fail("NO_WISHES", `${String(known.to)} has no wishes listed.`);
        return ok(r.data!.wishes.map((w) => ({ value: w, label: w.toUpperCase() })));
      },
    },
  },
  async handler({ to, item, note }) {
    handlerRuns++;
    sent.push({ to, item, ...(note && { note }) });
    return ok({ sent: `${item} to ${to}` });
  },
});

const member: OperationContext = { userId: "u_m", role: "member", token: "tok_m" };
const guest: OperationContext = { userId: "u_g", role: "guest", token: "" };

beforeEach(() => {
  for (const k of Object.keys(globalThis).filter((k) => k.startsWith("__"))) delete (globalThis as Record<string, unknown>)[k];
  configure({ roles: ["guest", "member"], platform: { name: "Gifts", description: "Send gifts." }, modules: [{ path: "gifts", title: "Gifts", description: "Gifts." }], guides: {} });
  if (registry.length === 0) registerOperations(...alwaysOnOperations(), listWishes, sendGift);
  invalidateOpCache();
  sent = []; handlerRuns = 0; audited = [];
  installAuditRecorder(async (c) => { audited.push({ operation: c.operation, errorCode: c.errorCode }); });
});

describe("asks (3.3.0)", () => {
  it("publishes asked fields as optional; the others stay required", () => {
    expect(sendGift.inputSchema.to.isOptional()).toBe(true);
    expect(sendGift.inputSchema.item.isOptional()).toBe(true);
    expect(sendGift.inputSchema.wrap.isOptional()).toBe(false);
    expect(sendGift.inputSchema.to.description).toBe("Who gets it Optional: if left out, the server asks for it.");
  });

  it("asks what it can now, and puts a field whose choices depend on another one later", async () => {
    const r = await execute("sendGift", { wrap: true }, member);
    expect(r.success).toBe(false);
    if (r.success) return;
    expect(r.error.code).toBe("INPUT_REQUIRED");
    expect(r.error.input).toEqual({
      known: { wrap: true },
      ask: [{ field: "to", prompt: "Who is the gift for?", schema: { type: "string", minLength: 1, description: "Who gets it" } }],
      later: ["item"],
    });
    expect(handlerRuns).toBe(0);
  });

  it("once the field it depends on is known, offers the choices from its own read", async () => {
    const r = await execute("sendGift", { wrap: false, to: "ana" }, member);
    if (r.success) throw new Error("expected INPUT_REQUIRED");
    expect(r.error.input!.ask).toEqual([
      { field: "item", prompt: "Which gift?", schema: { type: "string", description: "What to send" }, options: [{ value: "book", label: "BOOK" }, { value: "plant", label: "PLANT" }] },
    ]);
    expect(r.error.input!.later).toEqual([]);
  });

  it("with every field, the handler runs", async () => {
    const r = await execute("sendGift", { wrap: false, to: "ana", item: "plant", note: "hi" }, member);
    expect(r).toMatchObject({ success: true, data: { sent: "plant to ana" } });
    expect(sent).toEqual([{ to: "ana", item: "plant", note: "hi" }]);
  });

  it("a failure in the options is returned as is", async () => {
    const none = await execute("sendGift", { wrap: false, to: "bo" }, member);
    expect(!none.success && none.error.code).toBe("NO_WISHES");
    const missing = await execute("sendGift", { wrap: false, to: "nobody" }, member);
    expect(!missing.success && missing.error.code).toBe("NOT_FOUND");
    expect(handlerRuns).toBe(0);
  });

  it("a missing field it doesn't ask for is still INVALID_INPUT, and nothing is asked", async () => {
    const r = await execute("sendGift", { to: "ana" }, member);
    expect(!r.success && r.error.code).toBe("INVALID_INPUT");
    expect(!r.success && r.error.details?.map((d) => d.path)).toEqual(["wrap"]);
  });

  it("an asked field that is there but wrong is INVALID_INPUT", async () => {
    const r = await execute("sendGift", { wrap: true, to: "" }, member);
    expect(!r.success && r.error.code).toBe("INVALID_INPUT");
  });

  it("the role is checked before anything is asked", async () => {
    const r = await execute("sendGift", { wrap: true }, guest);
    expect(!r.success && r.error.code).toBe("FORBIDDEN");
  });

  it("an asking round is audited as INPUT_REQUIRED, with the reads it ran", async () => {
    await execute("sendGift", { wrap: true, to: "ana" }, member);
    expect(audited).toEqual([
      { operation: "listWishes", errorCode: undefined },
      { operation: "sendGift", errorCode: "INPUT_REQUIRED" },
    ]);
  });

  it("missingAsks lists the asked fields a call leaves out, in asking order", () => {
    expect(missingAsks(sendGift, {})).toEqual(["to", "item"]);
    expect(missingAsks(sendGift, { item: "x" })).toEqual(["to"]);
    expect(missingAsks(listWishes, {})).toEqual([]);
  });

  it("describe_tool lists the asked fields", async () => {
    const r = await execute("describe_tool", { name: "sendGift" }, member);
    expect(r.success && (r.data as { asks?: string[] }).asks).toEqual(["to", "item"]);
  });

  it("refuses an asks entry for a field the input doesn't have", () => {
    expect(() => defineOperation({
      name: "bad", title: "Bad", description: "x", permission: "read", roles: ["member"],
      inputSchema: { a: z.string() }, outputSchema: {}, asks: { b: { prompt: "?" } },
      async handler() { return ok({}); },
    })).toThrow(/asks names "b"/);
  });
});
