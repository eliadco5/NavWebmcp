// Offering optional fields (NavWebMcp 3.7.0) on its own: a made-up "send a
// gift" operation whose recipient the server asks for, and whose gift note it
// offers. An agent's call that leaves the note out gets one round with it in
// `input.offer`; people's calls, composites and dry runs don't.
import { describe, it, expect, beforeEach } from "vitest";
import { z } from "zod";
import {
  alwaysOnOperations, configure, defineOperation, execute, invalidateOpCache, makeDispatch, missingOffers, ok,
  registerOperations, registry, installAuditRecorder, type Actor, type OperationContext,
} from "../src/index.js";

let sent: { to: string; note?: string }[] = [];
let audited: { operation: string; errorCode?: string }[] = [];

const sendGift = defineOperation({
  name: "sendGift", title: "Send a gift", description: "Sends one gift.", module: "gifts",
  permission: "write", roles: ["member"],
  inputSchema: {
    to: z.string().min(1).describe("Who gets it"),
    note: z.string().max(200).optional().describe("A card"),
  },
  outputSchema: { sent: z.string() },
  asks: { to: { prompt: "Who is the gift for?" } },
  offers: { note: { prompt: "Add a card?", suggest: () => "With love" } },
  async handler({ to, note }) {
    sent.push({ to, ...(note && { note }) });
    return ok({ sent: to });
  },
});

// A composite that sends a gift for itself: its nested call is never offered.
const sendTwo = defineOperation({
  name: "sendTwo", title: "Send two gifts", description: "Sends two.", module: "gifts",
  permission: "write", roles: ["member"],
  inputSchema: { a: z.string(), b: z.string() },
  outputSchema: { results: z.array(z.unknown()) },
  async handler({ a, b }, ctx) {
    const call = makeDispatch(ctx);
    return ok({ results: [await call("sendGift", { to: a }), await call("sendGift", { to: b })] });
  },
});

const agentActor: Actor = { type: "agent", userId: "u_m", role: "member", assurance: "verified", agent: { clientId: "c_1" } };
const agent: OperationContext = { userId: "u_m", role: "member", token: "tok_m", actor: agentActor };
const person: OperationContext = { userId: "u_m", role: "member", token: "tok_m", actor: { type: "human", userId: "u_m", role: "member", assurance: "asserted" } };

beforeEach(() => {
  for (const k of Object.keys(globalThis).filter((k) => k.startsWith("__"))) delete (globalThis as Record<string, unknown>)[k];
  configure({ roles: ["guest", "member"], platform: { name: "Gifts", description: "Send gifts." }, modules: [{ path: "gifts", title: "Gifts", description: "Gifts." }], guides: {} });
  if (registry.length === 0) registerOperations(...alwaysOnOperations(), sendGift, sendTwo);
  invalidateOpCache();
  sent = []; audited = [];
  installAuditRecorder(async (c) => { audited.push({ operation: c.operation, errorCode: c.errorCode }); });
});

describe("offers (3.7.0)", () => {
  it("publishes the offered field as optional, with a note, and the offersShown control field", () => {
    expect(sendGift.inputSchema.note.isOptional()).toBe(true);
    expect(sendGift.inputSchema.note.description).toBe("A card Omit: offered to the user once.");
    expect("offersShown" in sendGift.inputSchema).toBe(true);
    expect("offersShown" in sendTwo.inputSchema).toBe(false);
  });

  it("a complete agent call gets one round with only the offer; re-calling with known runs it", async () => {
    const r = await execute("sendGift", { to: "ana" }, agent);
    if (r.success) throw new Error("expected INPUT_REQUIRED");
    expect(r.error.code).toBe("INPUT_REQUIRED");
    expect(r.error.input).toEqual({
      known: { to: "ana", offersShown: true },
      ask: [],
      later: [],
      offer: [{ field: "note", prompt: "Add a card?", schema: { type: "string", maxLength: 200, description: "A card" }, default: "With love" }],
    });
    expect(sent).toEqual([]);
    const again = await execute("sendGift", { ...r.error.input!.known, note: "Hi" }, agent);
    expect(again).toMatchObject({ success: true });
    expect(sent).toEqual([{ to: "ana", note: "Hi" }]);
  });

  it("skipping the offer (known alone) runs it without the field, and offersShown never reaches the handler", async () => {
    const seen: Record<string, unknown>[] = [];
    const probe = defineOperation({
      name: "probe", title: "Probe", description: "x", module: "gifts", permission: "write", roles: ["member"],
      inputSchema: { x: z.string().optional().describe("x") }, outputSchema: {},
      offers: { x: { prompt: "x?" } },
      async handler(input) { seen.push(input); return ok({}); },
    });
    registerOperations(probe); invalidateOpCache();
    expect(await execute("probe", { offersShown: true }, agent)).toMatchObject({ success: true });
    expect(seen).toEqual([{}]);
  });

  it("with an asked field missing too, the offer comes in the same round", async () => {
    const r = await execute("sendGift", {}, agent);
    if (r.success) throw new Error("expected INPUT_REQUIRED");
    expect(r.error.input!.ask.map((a) => a.field)).toEqual(["to"]);
    expect(r.error.input!.offer!.map((a) => a.field)).toEqual(["note"]);
    expect(r.error.input!.known).toEqual({ offersShown: true });
    expect(r.error.message).toMatch(/Optional, if the user wants: Add a card\?/);
    // The next round only asks; the offer isn't repeated.
    const next = await execute("sendGift", { ...r.error.input!.known, to: "bo" }, agent);
    expect(next).toMatchObject({ success: true });
  });

  it("a person's call isn't offered: the site's own form shows the field", async () => {
    expect(await execute("sendGift", { to: "ana" }, person)).toMatchObject({ success: true });
    // A person still gets asked for what's missing, without offers.
    const r = await execute("sendGift", {}, person);
    expect(!r.success && r.error.input?.offer).toBeUndefined();
  });

  it("a dry run isn't offered", async () => {
    const r = await execute("sendGift", { to: "ana", dryRun: true }, agent);
    expect(r).toMatchObject({ success: true, data: { dryRun: true } });
  });

  it("a composite's own nested calls aren't offered", async () => {
    const r = await execute("sendTwo", { a: "ana", b: "bo" }, agent);
    expect(r).toMatchObject({ success: true });
    expect(sent.map((s) => s.to)).toEqual(["ana", "bo"]);
  });

  it("through invoke the call is still the agent's own, so it is offered", async () => {
    const r = await execute("invoke", { name: "sendGift", args: { to: "ana" } }, agent);
    expect(!r.success && r.error.code).toBe("INPUT_REQUIRED");
    expect(!r.success && r.error.input?.offer?.[0].field).toBe("note");
  });

  it("claims no idempotency key: the same key runs once the user has seen the offer", async () => {
    const first = await execute("sendGift", { to: "ana", idempotencyKey: "k1" }, agent);
    expect(!first.success && first.error.code).toBe("INPUT_REQUIRED");
    const run = await execute("sendGift", { to: "ana", idempotencyKey: "k1", offersShown: true }, agent);
    expect(run).toMatchObject({ success: true });
  });

  it("an offer round is audited as INPUT_REQUIRED", async () => {
    await execute("sendGift", { to: "ana" }, agent);
    expect(audited).toEqual([{ operation: "sendGift", errorCode: "INPUT_REQUIRED" }]);
  });

  it("missingOffers: only for agents, and not once shown or on a dry run", () => {
    expect(missingOffers(sendGift, { to: "a" }, agentActor)).toEqual(["note"]);
    expect(missingOffers(sendGift, { to: "a", note: "n" }, agentActor)).toEqual([]);
    expect(missingOffers(sendGift, { to: "a", offersShown: true }, agentActor)).toEqual([]);
    expect(missingOffers(sendGift, { to: "a", dryRun: true }, agentActor)).toEqual([]);
    expect(missingOffers(sendGift, { to: "a" }, { type: "human" })).toEqual([]);
    expect(missingOffers(sendTwo, {}, agentActor)).toEqual([]);
  });

  it("describe_tool lists the offers", async () => {
    const r = await execute("describe_tool", { name: "sendGift" }, agent);
    expect(r.success && (r.data as { offers?: string[] }).offers).toEqual(["note"]);
  });

  it("refuses an offer for a missing, required or asked field", () => {
    const base = { title: "Bad", description: "x", permission: "read" as const, roles: ["member"], outputSchema: {}, async handler() { return ok({}); } };
    expect(() => defineOperation({ ...base, name: "bad1", inputSchema: { a: z.string().optional() }, offers: { b: { prompt: "?" } } })).toThrow(/offers names "b"/);
    expect(() => defineOperation({ ...base, name: "bad2", inputSchema: { a: z.string() }, offers: { a: { prompt: "?" } } })).toThrow(/isn't optional/);
    expect(() => defineOperation({ ...base, name: "bad3", inputSchema: { a: z.string() }, asks: { a: { prompt: "?" } }, offers: { a: { prompt: "?" } } })).toThrow(/both asks and offers/);
  });
});
