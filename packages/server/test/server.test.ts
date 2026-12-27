// @navwebmcp/server on its own: a registry of two made-up operations, the
// always-on operations configured for a made-up platform, execute() and the
// MCP surface through the real SDK (in-memory transport).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { z } from "zod";
import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import {
  alwaysOnOperations, configure, defineOperation, execute, invalidateOpCache, ok, fail,
  registerOperations, registry, roleSatisfies, roles, installCallLog, type CallRecord,
  type OperationContext,
} from "../src/index.js";
import { registerMcpTools, withMcpAuthRole } from "../src/mcp.js";

const notes: { id: string; text: string }[] = [];

const listNotes = defineOperation({
  name: "listNotes",
  title: "List notes",
  description: "Every note.",
  permission: "read",
  roles: ["viewer"],
  module: "notes",
  inputSchema: {},
  outputSchema: { notes: z.array(z.object({ id: z.string(), text: z.string() })) },
  async handler() {
    return ok({ notes: [...notes] });
  },
});

const deleteNote = defineOperation({
  name: "deleteNote",
  title: "Delete a note",
  description: "Deletes one note.",
  permission: "write",
  roles: ["owner"],
  module: "notes",
  requiresConfirmation: true,
  inputSchema: { id: z.string(), confirm: z.boolean().optional() },
  outputSchema: { deleted: z.string() },
  async handler({ id }) {
    const i = notes.findIndex((n) => n.id === id);
    if (i < 0) return fail("NOT_FOUND", `No note ${id}.`);
    notes.splice(i, 1);
    return ok({ deleted: id });
  },
});

const viewer: OperationContext = { userId: "u_v", role: "viewer", token: "" };
const owner: OperationContext = { userId: "u_o", role: "owner", token: "tok_owner" };

beforeEach(() => {
  for (const k of Object.keys(globalThis).filter((k) => k.startsWith("__"))) delete (globalThis as Record<string, unknown>)[k];
  notes.splice(0, notes.length, { id: "n1", text: "first" }, { id: "n2", text: "second" });
  configure({
    roles: ["viewer", "editor", "owner"],
    platform: { name: "Notes", description: "A note-taking app." },
    modules: [{ path: "notes", title: "Notes", description: "Read and delete notes." }],
    guides: { deleteNote: { sideEffects: "Deletes the note." } },
    timezone: "Asia/Tokyo",
    user: (ctx) => ({ id: ctx.userId, displayName: `User ${ctx.userId}` }),
  });
  if (registry.length === 0) registerOperations(...alwaysOnOperations(), listNotes, deleteNote);
  invalidateOpCache();
});

describe("roles", () => {
  it("ranks the configured ladder, lowest first", () => {
    expect(roles()).toEqual(["viewer", "editor", "owner"]);
    expect(roleSatisfies("owner", ["viewer"])).toBe(true);
    expect(roleSatisfies("viewer", ["owner"])).toBe(false);
    expect(roleSatisfies("stranger", ["viewer"])).toBe(false);
  });

  it("refuses registering a name twice", () => {
    expect(() => registerOperations(listNotes)).toThrow(/already registered/);
  });

  it("registers nothing when a batch fails halfway", () => {
    const before = registry.length;
    const fresh = defineOperation({ name: "freshNote", title: "Fresh", description: "x", permission: "read", roles: ["viewer"], module: "notes", inputSchema: {}, outputSchema: {}, async handler() { return ok({}); } });
    expect(() => registerOperations(fresh, listNotes)).toThrow(/already registered/);
    expect(registry.length).toBe(before);
    expect(() => registerOperations(fresh)).not.toThrow();
    registry.pop();
    invalidateOpCache();
  });
});

describe("execute()", () => {
  it("runs an operation and logs the call", async () => {
    const calls: CallRecord[] = [];
    installCallLog((c) => calls.push(c));
    const r = await execute("listNotes", {}, viewer);
    expect(r).toEqual({ success: true, data: { notes: [{ id: "n1", text: "first" }, { id: "n2", text: "second" }] } });
    expect(calls.map((c) => [c.operation, c.success, c.actor.type])).toEqual([["listNotes", true, "system"]]);
  });

  it("refuses a role below the operation's", async () => {
    const r = await execute("deleteNote", { id: "n1", confirm: true }, viewer);
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.code).toBe("FORBIDDEN");
  });

  it("validates input strictly", async () => {
    const r = await execute("listNotes", { extra: 1 }, viewer);
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.code).toBe("INVALID_INPUT");
  });

  it("suggests names it can see for an unknown one", async () => {
    const r = await execute("listNote", {}, viewer);
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(r.error.code).toBe("UNKNOWN_TOOL");
      expect(r.error.suggestions).toContain("listNotes");
    }
  });

  it("asks for confirmation, then accepts the token it minted", async () => {
    const first = await execute("deleteNote", { id: "n2" }, owner);
    expect(first.success).toBe(false);
    if (first.success) return;
    expect(first.error.code).toBe("CONFIRMATION_REQUIRED");
    const token = first.error.confirmation!.token;
    const second = await execute("deleteNote", { id: "n2", confirmationToken: token }, owner);
    expect(second).toMatchObject({ success: true, data: { deleted: "n2" } });
    expect(notes.map((n) => n.id)).toEqual(["n1"]);
  });

  it("replays a keyed write instead of running it twice", async () => {
    // A bare confirm: true is no approval since 3.0.0: get the token first.
    const ask = await execute("deleteNote", { id: "n1", idempotencyKey: "k-1" }, owner);
    expect(!ask.success && ask.error.code).toBe("CONFIRMATION_REQUIRED");
    const token = !ask.success ? ask.error.confirmation!.token : "";
    const args = { id: "n1", confirmationToken: token, idempotencyKey: "k-1" };
    const a = await execute("deleteNote", args, owner);
    const b = await execute("deleteNote", args, owner);
    expect(a.success).toBe(true);
    expect(b).toMatchObject({ success: true, data: { deleted: "n1" }, idempotency: { key: "k-1", replayed: true } });
  });
});

describe("the always-on operations", () => {
  it("explore() describes the configured platform and module tree", async () => {
    const overview = await execute("explore", {}, viewer);
    expect(overview).toMatchObject({ success: true, data: { app: "Notes", modules: [{ path: "notes" }] } });
    const node = await execute("explore", { path: "notes" }, viewer);
    expect(node.success && (node.data as { functions: { name: string }[] }).functions.map((f) => f.name)).toEqual(["listNotes"]);
  });

  it("search() ranks by intent", async () => {
    const r = await execute("search", { query: "delete a note" }, owner);
    expect(r.success && (r.data as { functions: { name: string }[] }).functions[0].name).toBe("deleteNote");
  });

  it("describe_tool() carries the configured guide", async () => {
    const r = await execute("describe_tool", { name: "deleteNote" }, owner);
    expect(r).toMatchObject({ success: true, data: { name: "deleteNote", sideEffects: "Deletes the note.", roles: ["owner"] } });
  });

  it("getContext() uses the configured user and timezone", async () => {
    const r = await execute("getContext", {}, viewer);
    expect(r).toMatchObject({ success: true, data: { role: "viewer", timezone: "Asia/Tokyo", user: { id: "u_v", displayName: "User u_v" } } });
    if (r.success) expect((r.data as { today: string }).today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("getCapabilities() lists what the role may call, with the configured roles", async () => {
    const r = await execute("getCapabilities", {}, viewer);
    if (!r.success) throw new Error(r.error.message);
    const tools = (r.data as { tools: { name: string; roles: string[] }[] }).tools;
    expect(tools.map((t) => t.name)).toContain("listNotes");
    expect(tools.map((t) => t.name)).not.toContain("deleteNote");
    expect(tools.find((t) => t.name === "explore")?.roles).toEqual(["viewer", "editor", "owner"]);
  });

  it("invoke() runs a batch with $ref between calls", async () => {
    const r = await execute("invoke", { calls: [{ name: "listNotes", args: {} }, { name: "describe_tool", args: { name: { $ref: "0.data.notes[0].id" } } }] }, viewer);
    expect(r.success).toBe(true);
  });
});

describe("the MCP surface", () => {
  let client: Client;
  afterEach(async () => { await client?.close(); });

  async function connect(ctx: OperationContext) {
    const server = new McpServer({ name: "notes", version: "0.0.0" });
    await withMcpAuthRole(async () => { registerMcpTools(server); return new Response(); }, () => ctx.role, () => ctx.token)(
      new Request("http://localhost/mcp"),
    );
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const send = clientT.send.bind(clientT);
    clientT.send = (msg, opts) =>
      send(msg, { ...opts, authInfo: { token: ctx.token, clientId: "agent-1", scopes: [], extra: { userId: ctx.userId, role: ctx.role } } });
    await server.connect(serverT);
    client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientT);
  }

  it("lists the always-on tools, and a business tool once loaded", async () => {
    await connect(owner);
    const before = (await client.listTools()).tools.map((t) => t.name);
    expect(before).toEqual(expect.arrayContaining(["explore", "invoke", "getCapabilities", "ui_list"]));
    expect(before).not.toContain("listNotes");
    await client.callTool({ name: "load_tools", arguments: { names: ["listNotes"] } });
    await connect(owner);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("listNotes");
  });

  it("answers a call with the operation's data as structuredContent", async () => {
    await connect(viewer);
    const r = await client.callTool({ name: "invoke", arguments: { name: "listNotes", args: {} } });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ notes: [{ id: "n1" }, { id: "n2" }] });
  });
});
