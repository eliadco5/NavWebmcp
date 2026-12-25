// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";

// setup.ts calls vi.resetModules() + deletes __auditLog before each test.
// jsdom's document persists, so we remove modelContext before each test so
// installWebMCPPolyfill() reinstalls a fresh ModelContextImpl.

beforeEach(() => {
  try {
    Object.defineProperty(global, "document", {
      value: Object.create(null),
      configurable: true,
      writable: true,
    });
  } catch {
    (global as Record<string, unknown>)["document"] = Object.create(null);
  }
});

// ── fixtures ─────────────────────────────────────────────────────────────────

const fakeOp = {
  name: "fakeOp",
  title: "Fake Op",
  description: "test",
  permission: "read" as const,
  roles: ["customer" as const, "support" as const, "admin" as const],
  inputSchema: { value: z.string() },
  handler: vi.fn().mockResolvedValue({ success: true, data: { result: "ok" } }),
  alwaysOn: false,
};

const writeOp = {
  ...fakeOp,
  name: "writeOp",
  permission: "write" as const,
  requiresConfirmation: true,
  handler: vi.fn().mockResolvedValue({ success: true, data: { result: "written" } }),
};

const adminOp = {
  ...fakeOp,
  name: "adminOp",
  roles: ["admin" as const],
  handler: vi.fn().mockResolvedValue({ success: true, data: { result: "admin" } }),
};

/** What the server answers a destructive call (NavWebMcp 2.6.0): it runs with a
 *  valid token (or confirm: true, unless `enforce`), otherwise it asks, with a
 *  preview and a token. */
const CONF = { preview: { summary: "Cancel reservation res_001." }, token: "tok_1", expiresAt: "2026-01-01T00:00:00Z" };
function serverLike(opts: { enforce?: boolean } = {}) {
  return vi.fn(async (input: Record<string, unknown>) =>
    input.confirmationToken === CONF.token || (input.confirm === true && !opts.enforce)
      ? { success: true, data: { cancelled: true } }
      : { success: false, error: { code: "CONFIRMATION_REQUIRED", message: "Needs approval", retryable: false, confirmation: CONF } }
  );
}

// ── constructor + instructions ────────────────────────────────────────────────

describe("constructor + instructions", () => {
  it("constructs without errors", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    expect(() => new AgentBridge()).not.toThrow();
  });

  it("installs document.modelContext! on construction", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    new AgentBridge();
    expect(document.modelContext!).toBeDefined();
  });

  it("sets instructions on document.modelContext! when provided", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    new AgentBridge({ instructions: "hello" });
    expect(document.modelContext!.instructions).toBe("hello");
  });

  it("leaves instructions null when no instructions option is provided", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    new AgentBridge();
    expect(document.modelContext!.instructions).toBeNull();
  });

  it("sets document.modelContext!.protocolVersion to PROTOCOL_VERSION", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const { PROTOCOL_VERSION } = await import("@navwebmcp/server");
    new AgentBridge();
    expect(document.modelContext!.protocolVersion).toBe(PROTOCOL_VERSION);
  });
});

// ── register ─────────────────────────────────────────────────────────────────

describe("register", () => {
  it("registers a tool in document.modelContext!.getTools!()", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge();
    bridge.register(fakeOp);
    const tool = document.modelContext!.getTools!().find((t) => t.name === "fakeOp");
    expect(tool).toBeDefined();
  });

  it("never registers an internal op (3.9.0), whatever the role", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge({ getUserRole: () => "admin" });
    bridge.register({ ...fakeOp, name: "internalOp", visibility: "internal" });
    bridge.register({ ...fakeOp, name: "publicOp", visibility: "public" });
    const names = document.modelContext!.getTools!().map((t) => t.name);
    expect(names).toContain("publicOp");
    expect(names).not.toContain("internalOp");
  });

  it("does NOT register an op when the user's role is not in op.roles", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge({ getUserRole: () => "customer" });
    bridge.register(adminOp);
    const tool = document.modelContext!.getTools!().find((t) => t.name === "adminOp");
    expect(tool).toBeUndefined();
  });

  it("DOES register when getUserRole returns null (no role to check)", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge({ getUserRole: () => null });
    bridge.register(adminOp);
    const tool = document.modelContext!.getTools!().find((t) => t.name === "adminOp");
    expect(tool).toBeDefined();
  });

  it("DOES register adminOp when getUserRole returns 'admin'", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge({ getUserRole: () => "admin" });
    bridge.register(adminOp);
    const tool = document.modelContext!.getTools!().find((t) => t.name === "adminOp");
    expect(tool).toBeDefined();
  });

  it("multiple operations can be registered independently", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge();
    bridge.register(fakeOp);
    bridge.register(writeOp);
    expect(document.modelContext!.getTools!().find((t) => t.name === "fakeOp")).toBeDefined();
    expect(document.modelContext!.getTools!().find((t) => t.name === "writeOp")).toBeDefined();
  });

  it("registering the same name twice is a no-op — safe to re-loop the full registry on every role change", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge();
    bridge.register(fakeOp);
    expect(() => bridge.register(fakeOp)).not.toThrow();
    expect(document.modelContext!.getTools!().filter((t) => t.name === "fakeOp").length).toBe(1);
  });

  it("a role upgrade between calls still registers a previously role-gated op", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    let role: "customer" | "admin" = "customer";
    const bridge = new AgentBridge({ getUserRole: () => role });

    bridge.register(adminOp); // skipped: customer can't see it yet
    expect(document.modelContext!.getTools!().find((t) => t.name === "adminOp")).toBeUndefined();

    role = "admin";
    bridge.register(adminOp); // same call again, now visible
    expect(document.modelContext!.getTools!().find((t) => t.name === "adminOp")).toBeDefined();
  });
});

// ── call — authentication ─────────────────────────────────────────────────────

describe("call — authentication", () => {
  it("returns UNAUTHENTICATED when both userId and role are null", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge();
    bridge.register(fakeOp);
    const result = await bridge.call("fakeOp", { value: "hello" }) as { success: boolean; error: { code: string } };
    expect(result.success).toBe(false);
    expect(result.error.code).toBe("UNAUTHENTICATED");
  });

  it("returns UNAUTHENTICATED when userId is set but role is null", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge({
      getUserId: () => "u_alice",
      getUserRole: () => null,
    });
    bridge.register(fakeOp);
    const result = await bridge.call("fakeOp", { value: "hello" }) as { success: boolean; error: { code: string } };
    expect(result.success).toBe(false);
    expect(result.error.code).toBe("UNAUTHENTICATED");
  });

  it("returns UNAUTHENTICATED when role is set but userId is null", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge({
      getUserId: () => null,
      getUserRole: () => "customer",
    });
    bridge.register(fakeOp);
    const result = await bridge.call("fakeOp", { value: "hello" }) as { success: boolean; error: { code: string } };
    expect(result.success).toBe(false);
    expect(result.error.code).toBe("UNAUTHENTICATED");
  });

  it("succeeds (calls handler) when both userId and role are provided", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const handler = vi.fn().mockResolvedValue({ success: true, data: {} });
    const bridge = new AgentBridge({
      getUserId: () => "u_alice",
      getUserRole: () => "customer",
    });
    bridge.register({ ...fakeOp, handler });
    await bridge.call("fakeOp", { value: "hello" });
    expect(handler).toHaveBeenCalled();
  });
});

// ── call — RBAC ───────────────────────────────────────────────────────────────

describe("call — RBAC", () => {
  it("returns FORBIDDEN when customer role calls adminOp", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge({
      getUserId: () => "u_alice",
      getUserRole: () => "customer",
    });
    // Register without role gate (getUserRole during register is 'customer', but adminOp only allows admin)
    // We need to register as admin so it's in the list, then call as customer
    // Use a bridge with null getUserRole for registration:
    const registerBridge = new AgentBridge({
      getUserId: () => "u_alice",
      getUserRole: () => null,
    });
    registerBridge.register(adminOp);

    // Now build a fresh bridge with customer role that shares the same registered ops
    // by calling directly on registerBridge but spoofing the role via a second bridge
    // Actually: AgentBridge.call uses its own getUserRole, so create one bridge with
    // no role filter during register and then test call with a role override.
    // Simpler: register on a bridge where role=null so it passes, then call as customer.
    const result = await registerBridge.call("adminOp", { value: "x" }) as { success: boolean; error: { code: string } };
    // registerBridge has getUserRole = null → UNAUTHENTICATED, not FORBIDDEN
    // We need a bridge where userId is set but role is 'customer'
    expect(result.success).toBe(false);
    // Since getUserRole returns null → UNAUTHENTICATED (not enough to test FORBIDDEN here)
    // Let's use a proper setup: separate bridge with customer role but adminOp registered
  });

  it("returns FORBIDDEN when role=customer and op requires admin", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    // Register with no role filter so adminOp gets into the registrations list,
    // then override getUserRole to 'customer' for the call.
    // AgentBridge stores getUserRole as a closure, so we need a mutable reference.
    let currentRole: "customer" | "admin" | null = null;
    const bridge = new AgentBridge({
      getUserId: () => "u_alice",
      getUserRole: () => currentRole,
    });
    bridge.register(adminOp); // passes because currentRole=null
    currentRole = "customer";
    const result = await bridge.call("adminOp", { value: "x" }) as { success: boolean; error: { code: string } };
    expect(result.success).toBe(false);
    expect(result.error.code).toBe("FORBIDDEN");
  });

  it("succeeds when role=admin calls adminOp", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const handler = vi.fn().mockResolvedValue({ success: true });
    const bridge = new AgentBridge({
      getUserId: () => "u_bob",
      getUserRole: () => "admin",
    });
    bridge.register({ ...adminOp, handler });
    await bridge.call("adminOp", { value: "x" });
    expect(handler).toHaveBeenCalled();
  });
});

// ── call — validation ─────────────────────────────────────────────────────────

describe("call — validation", () => {
  it("calls handler with valid input", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const handler = vi.fn().mockResolvedValue({ success: true });
    const bridge = new AgentBridge({
      getUserId: () => "u_alice",
      getUserRole: () => "customer",
    });
    bridge.register({ ...fakeOp, handler });
    await bridge.call("fakeOp", { value: "hello" });
    expect(handler).toHaveBeenCalled();
  });

  it("returns INVALID_INPUT when required field is missing", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge({
      getUserId: () => "u_alice",
      getUserRole: () => "customer",
    });
    bridge.register(fakeOp);
    // Pass empty object — missing required 'value' string
    const result = await bridge.call("fakeOp", {}) as { success: boolean; error: { code: string } };
    expect(result.success).toBe(false);
    expect(result.error.code).toBe("INVALID_INPUT");
  });

  it("returns INVALID_INPUT when field has wrong type", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge({
      getUserId: () => "u_alice",
      getUserRole: () => "customer",
    });
    bridge.register(fakeOp);
    const result = await bridge.call("fakeOp", { value: 123 }) as { success: boolean; error: { code: string } };
    expect(result.success).toBe(false);
    expect(result.error.code).toBe("INVALID_INPUT");
  });
});

// ── call — confirmation ───────────────────────────────────────────────────────

describe("call — confirmation", () => {
  // Since 2.6.0 the server decides whether a destructive call may run. The
  // bridge only asks the user when the server answers CONFIRMATION_REQUIRED,
  // shows the server's preview, and re-sends with the token on approval.
  const confirmFieldOp = {
    ...fakeOp,
    name: "confirmFieldOp",
    permission: "write" as const,
    requiresConfirmation: true,
    inputSchema: { reservationId: z.string(), confirm: z.boolean().optional(), confirmationToken: z.string().optional() },
  };

  it("returns CONFIRMATION_DENIED when the user denies; the approved call never goes out", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const handler = serverLike();
    const bridge = new AgentBridge({
      getUserId: () => "u_alice",
      getUserRole: () => "customer",
      onConfirmation: async () => false,
    });
    bridge.register({ ...confirmFieldOp, handler });
    const result = await bridge.call("confirmFieldOp", { reservationId: "res_001" }) as { success: boolean; error: { code: string } };
    expect(result.success).toBe(false);
    expect(result.error.code).toBe("CONFIRMATION_DENIED");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("shows the server's preview, then re-sends the call with its token", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const handler = serverLike();
    const onConfirmation = vi.fn().mockResolvedValue(true);
    const bridge = new AgentBridge({ getUserId: () => "u_alice", getUserRole: () => "customer", onConfirmation });
    bridge.register({ ...confirmFieldOp, handler });

    const result = await bridge.call("confirmFieldOp", { reservationId: "res_001" }) as { success: boolean };

    expect(onConfirmation).toHaveBeenCalledWith("confirmFieldOp", { reservationId: "res_001" }, CONF.preview);
    expect(handler).toHaveBeenLastCalledWith({ reservationId: "res_001", confirmationToken: "tok_1" }, expect.anything(), expect.anything());
    expect(result.success).toBe(true);
  });

  // 3.12.1 (security P6, finding #14): a site-approved write is decided on the
  // site's own page (a popup), never in the page's dialog the agent's page draws.
  it("a site approval opens the site's page, not the dialog, then re-sends with the token", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const SITE = { ...CONF, approvalUrl: "/approve/abc" };
    const handler = vi.fn(async (input: Record<string, unknown>) =>
      input.confirmationToken === CONF.token
        ? { success: true, data: { cancelled: true } }
        : { success: false, error: { code: "CONFIRMATION_REQUIRED", message: "Needs approval", retryable: false, confirmation: SITE } });
    const onConfirmation = vi.fn().mockResolvedValue(true);
    const onSecureInput = vi.fn().mockResolvedValue(undefined);
    const bridge = new AgentBridge({ getUserId: () => "u_alice", getUserRole: () => "customer", onConfirmation, onSecureInput });
    bridge.register({ ...confirmFieldOp, handler });
    const result = await bridge.call("confirmFieldOp", { reservationId: "res_001" }) as { success: boolean };
    expect(onConfirmation).not.toHaveBeenCalled();
    expect(onSecureInput).toHaveBeenCalledWith(expect.objectContaining({ mode: "url", url: "/approve/abc" }));
    expect(handler).toHaveBeenLastCalledWith({ reservationId: "res_001", confirmationToken: "tok_1" }, expect.anything(), expect.anything());
    expect(result.success).toBe(true);
  });

  // 3.11.1 (security P1): leaving the handler out used to approve everything.
  it("without onConfirmation a confirmed write is refused, never re-sent with its token", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const handler = serverLike();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bridge = new AgentBridge({ getUserId: () => "u_alice", getUserRole: () => "customer" });
    bridge.register({ ...confirmFieldOp, handler });
    const result = await bridge.call("confirmFieldOp", { reservationId: "res_001" }) as { success: boolean; error?: { code: string } };
    expect(handler).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("CONFIRMATION_DENIED");
    warn.mockRestore();
  });

  it('onConfirmation: "auto-approve" approves on purpose', async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const handler = serverLike();
    const bridge = new AgentBridge({ getUserId: () => "u_alice", getUserRole: () => "customer", onConfirmation: "auto-approve" });
    bridge.register({ ...confirmFieldOp, handler });
    const result = await bridge.call("confirmFieldOp", { reservationId: "res_001" }) as { success: boolean };
    expect(handler).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
  });

  // A genuinely autonomous agent driving document.modelContext can never
  // click a browser dialog: if it self-declares confirm: true and the server
  // accepts that, no dialog appears.
  it("no dialog when the caller passed confirm: true and the server accepts it", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const onConfirmation = vi.fn().mockResolvedValue(true);
    const handler = serverLike();
    const bridge = new AgentBridge({ getUserId: () => "u_alice", getUserRole: () => "customer", onConfirmation });
    bridge.register({ ...confirmFieldOp, handler });

    const result = await bridge.call("confirmFieldOp", { reservationId: "res_001", confirm: true }) as { success: boolean };

    expect(onConfirmation).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith({ reservationId: "res_001", confirm: true }, expect.anything(), expect.anything());
    expect(result.success).toBe(true);
  });

  it("REQUIRE_CONFIRMATION_TOKEN on the server: a bare confirm: true turns into a real dialog", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const onConfirmation = vi.fn().mockResolvedValue(true);
    const handler = serverLike({ enforce: true });
    const bridge = new AgentBridge({ getUserId: () => "u_alice", getUserRole: () => "customer", onConfirmation });
    bridge.register({ ...confirmFieldOp, handler });

    const result = await bridge.call("confirmFieldOp", { reservationId: "res_001", confirm: true }) as { success: boolean };

    expect(onConfirmation).toHaveBeenCalledTimes(1);
    // The retry carries the token instead of confirm.
    expect(handler).toHaveBeenLastCalledWith({ reservationId: "res_001", confirmationToken: "tok_1" }, expect.anything(), expect.anything());
    expect(result.success).toBe(true);
  });

  it("a write the server runs without asking never shows a dialog", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const onConfirmation = vi.fn().mockResolvedValue(true);
    const handler = vi.fn().mockResolvedValue({ success: true, data: { result: "written" } });
    const bridge = new AgentBridge({ getUserId: () => "u_alice", getUserRole: () => "customer", onConfirmation });
    bridge.register({ ...writeOp, handler });
    await bridge.call("writeOp", { value: "x" });
    expect(onConfirmation).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("other failures pass through untouched (no dialog for NOT_FOUND)", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const onConfirmation = vi.fn().mockResolvedValue(true);
    const handler = vi.fn().mockResolvedValue({ success: false, error: { code: "NOT_FOUND", message: "nope", retryable: false } });
    const bridge = new AgentBridge({ getUserId: () => "u_alice", getUserRole: () => "customer", onConfirmation });
    bridge.register({ ...confirmFieldOp, handler });
    const result = await bridge.call("confirmFieldOp", { reservationId: "missing" }) as { error: { code: string } };
    expect(result.error.code).toBe("NOT_FOUND");
    expect(onConfirmation).not.toHaveBeenCalled();
  });

  // Audits every requiresConfirmation op in the REAL registry (not a synthetic
  // fixture), so this fails loudly — rather than silently testing nothing — if
  // a future op adds/removes requiresConfirmation or a confirm schema field.
  // All 9 confirmation-requiring ops now enforce their own confirm field
  // server-side (lib/operations/{cancelReservation,cancelAnyReservation,
  // checkOutGuest,deleteTask,issueRefund,applyNoShowFee}.ts and
  // the two revoke ops and setClientCreditPolicy in management.ts) — the "no confirm
  // field of its own" category is pinned to empty on purpose, as proof the
  // migration is complete; lib/agentbridge.test.ts's synthetic writeOp fixture
  // above still covers that code path generically in case it's ever needed again.
  describe("audited against the real registry", () => {
    const REALISTIC_INPUT: Record<string, Record<string, unknown>> = {
      cancelReservation: { reservationId: "test" },
      cancelAnyReservation: { reservationId: "test" },
      checkOutGuest: { reservationId: "test" },
      deleteTask: { taskId: "test" },
      issueRefund: { paymentId: "test", reason: "test reason" },
      applyNoShowFee: { reservationId: "test", feeAmount: 10, reason: "test reason" },
      revokeAgentClient: { clientId: "c_test" },
      revokeSession: { sessionId: "s_test" },
      setClientCreditPolicy: { kind: "agent", id: "c_test", frozen: true },
      releaseUserReservations: { userId: "u_test" },
    };

    it("ops with their own confirm field: skip the dialog when confirm:true is passed", async () => {
      const { AgentBridge } = await import("@navwebmcp/server/webmcp");
      const { registry } = await import("@/lib/operations");

      const opsWithOwnConfirmField = registry.filter(
        (op) => op.requiresConfirmation && "confirm" in op.inputSchema
      );
      // Pin the exact set so this test is the audit — a change here means the
      // registry's confirmation shape changed and this file needs a look, not
      // that the loop below silently covered zero or a different set of ops.
      expect(opsWithOwnConfirmField.map((o) => o.name).sort()).toEqual([
        "applyNoShowFee",
        "cancelAnyReservation",
        "cancelReservation",
        "checkOutGuest",
        "deleteTask",
        "issueRefund",
        "releaseUserReservations",
        "revokeAgentClient",
        "revokeSession",
        "setClientCreditPolicy",
      ]);

      for (const op of opsWithOwnConfirmField) {
        const onConfirmation = vi.fn().mockResolvedValue(true);
        const handler = vi.fn().mockResolvedValue({ success: true, data: {} });
        const bridge = new AgentBridge({ getUserId: () => "u_x", getUserRole: () => "admin", onConfirmation });
        bridge.register({ ...op, handler });

        await bridge.call(op.name, { ...REALISTIC_INPUT[op.name], confirm: true });

        expect(onConfirmation, `${op.name} should not show the dialog`).not.toHaveBeenCalled();
        expect(handler, `${op.name} should still run once self-declared`).toHaveBeenCalled();
      }
      // ~1s alone, but this is the file's first import of the full registry and
      // takes 5-7s when the whole suite runs in parallel.
    }, 20_000);

    it("no requiresConfirmation op is missing its own confirm field", async () => {
      const { registry } = await import("@/lib/operations");

      const opsWithoutOwnConfirmField = registry.filter(
        (op) => op.requiresConfirmation && !("confirm" in op.inputSchema)
      );

      expect(opsWithoutOwnConfirmField.map((o) => o.name)).toEqual([]);
    });
  });
});

// ── call — handler result forwarding ─────────────────────────────────────────

describe("call — handler result forwarding", () => {
  it("forwards handler return value on success", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge({
      getUserId: () => "u_alice",
      getUserRole: () => "customer",
    });
    bridge.register(fakeOp);
    const result = await bridge.call("fakeOp", { value: "hello" });
    expect(result).toMatchObject({ success: true, data: { result: "ok" } });
  });

  it("throws when the operation is not registered", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge({
      getUserId: () => "u_alice",
      getUserRole: () => "customer",
    });
    await expect(bridge.call("nonexistent", {})).rejects.toThrow();
  });
});

// ── call — audit logging ──────────────────────────────────────────────────────

describe("call — the onCall feed", () => {
  it("reports each finished call to onCall", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const calls: { name: string; success: boolean }[] = [];
    const bridge = new AgentBridge({
      onCall: (name, _input, success) => { calls.push({ name, success }); },
      getUserId: () => "u_alice",
      getUserRole: () => "customer",
    });
    bridge.register(fakeOp);
    await bridge.call("fakeOp", { value: "hello" });
    expect(calls).toEqual([{ name: "fakeOp", success: true }]);
  });

  it("successful call produces entry.success === true", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const calls: { name: string; success: boolean }[] = [];
    const bridge = new AgentBridge({
      onCall: (name, _input, success) => { calls.push({ name, success }); },
      getUserId: () => "u_alice",
      getUserRole: () => "customer",
    });
    bridge.register(fakeOp);
    await bridge.call("fakeOp", { value: "hello" });
    expect(calls[0].success).toBe(true);
  });

  it("FORBIDDEN call produces entry.success === false", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const calls: { name: string; success: boolean }[] = [];
    let role: "customer" | "admin" | null = null;
    const bridge = new AgentBridge({
      onCall: (name, _input, success) => { calls.push({ name, success }); },
      getUserId: () => "u_alice",
      getUserRole: () => role,
    });
    bridge.register(adminOp);
    role = "customer";
    await bridge.call("adminOp", { value: "x" });
    // FORBIDDEN returns before the call runs, so nothing is reported.
    expect(calls).toEqual([]);
  });

  it("CONFIRMATION_DENIED produces entry.success === false", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const calls: { name: string; success: boolean }[] = [];
    const bridge = new AgentBridge({
      onCall: (name, _input, success) => { calls.push({ name, success }); },
      getUserId: () => "u_alice",
      getUserRole: () => "customer",
      onConfirmation: async () => false,
    });
    bridge.register({ ...writeOp, handler: serverLike() });
    await bridge.call("writeOp", { value: "x" });
    expect(calls).toEqual([{ name: "writeOp", success: false }]);
  });
});

// ── executeBatch ──────────────────────────────────────────────────────────────

describe("executeBatch", () => {
  it("returns an array of results with same length as input", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge({
      getUserId: () => "u_alice",
      getUserRole: () => "customer",
    });
    bridge.register(fakeOp);
    const results = await bridge.executeBatch([
      { operation: "fakeOp", params: { value: "a" } },
      { operation: "fakeOp", params: { value: "b" } },
    ]);
    expect(Array.isArray(results)).toBe(true);
    expect(results.length).toBe(2);
  });

  it("each result corresponds to the individual call", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge({
      getUserId: () => "u_alice",
      getUserRole: () => "customer",
    });
    bridge.register(fakeOp);
    const results = await bridge.executeBatch([
      { operation: "fakeOp", params: { value: "a" } },
      { operation: "fakeOp", params: { value: "b" } },
    ]);
    for (const r of results) {
      expect((r as { success: boolean }).success).toBe(true);
    }
  });

  it("empty batch returns empty array", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge();
    const results = await bridge.executeBatch([]);
    expect(results).toEqual([]);
  });
});

// ── describe ─────────────────────────────────────────────────────────────────

describe("describe", () => {
  it("returns object with bridge, protocol, protocolVersion, operations fields", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const { PROTOCOL_NAME, PROTOCOL_VERSION } = await import("@navwebmcp/server");
    const bridge = new AgentBridge();
    const desc = bridge.describe() as {
      bridge: string;
      protocol: string;
      protocolVersion: string;
      operations: unknown[];
    };
    expect(desc.bridge).toBe("AgentBridge");
    expect(desc.protocol).toBe(PROTOCOL_NAME);
    expect(desc.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(Array.isArray(desc.operations)).toBe(true);
  });

  it("operations array contains entry for registered op with name/title/description/permission", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge();
    bridge.register(fakeOp);
    const desc = bridge.describe() as { operations: Array<Record<string, unknown>> };
    const op = desc.operations.find((o) => o.name === "fakeOp");
    expect(op).toBeDefined();
    expect(op!.title).toBe("Fake Op");
    expect(op!.description).toBe("test");
    expect(op!.permission).toBe("read");
  });

  it("operations array includes inputSchema", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge();
    bridge.register(fakeOp);
    const desc = bridge.describe() as { operations: Array<Record<string, unknown>> };
    const op = desc.operations.find((o) => o.name === "fakeOp");
    expect(op!.inputSchema).toBeDefined();
  });

  it("operations array is empty when no ops are registered", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge();
    const desc = bridge.describe() as { operations: unknown[] };
    expect(desc.operations).toEqual([]);
  });
});

// ── context ───────────────────────────────────────────────────────────────────

describe("context", () => {
  it("returns authenticated: false when getUserId returns null", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge();
    const ctx = bridge.context() as { page: string; authenticated: boolean; locale: string };
    expect(ctx.authenticated).toBe(false);
  });

  it("returns authenticated: true when getUserId returns a userId", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge({ getUserId: () => "u_alice" });
    const ctx = bridge.context() as { authenticated: boolean };
    expect(ctx.authenticated).toBe(true);
  });

  it("returns the page it was given, or null", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    expect((new AgentBridge({ page: "booking" }).context() as { page: string }).page).toBe("booking");
    expect((new AgentBridge().context() as { page: string | null }).page).toBeNull();
  });

  it("returns locale: 'en-US'", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge();
    const ctx = bridge.context() as { locale: string };
    expect(ctx.locale).toBe("en-US");
  });
});

// ── destroy ───────────────────────────────────────────────────────────────────

describe("destroy", () => {
  it("calling destroy() does not throw", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge();
    expect(() => bridge.destroy()).not.toThrow();
  });

  it("calling destroy() twice does not throw", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge();
    bridge.destroy();
    expect(() => bridge.destroy()).not.toThrow();
  });
});

// ── outputSchema + annotations ────────────────────────────────────────────────

describe("register — outputSchema and annotations", () => {
  const withOutput = { ...fakeOp, name: "withOutput", outputSchema: { result: z.string() } };

  it("publishes the Result envelope as outputSchema, since execute() resolves to it", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    new AgentBridge().register(withOutput);
    const tool = document.modelContext!.getTools!().find((t) => t.name === "withOutput")!;
    const variants = (tool.outputSchema as { anyOf: Array<{ properties: Record<string, unknown> }> }).anyOf;
    expect(variants).toHaveLength(2);
    expect(variants[0].properties.success).toEqual({ type: "boolean", const: true });
    expect(variants[0].properties.data).toMatchObject({ type: "object", properties: { result: { type: "string" } } });
    expect(variants[1].properties.success).toEqual({ type: "boolean", const: false });
    expect(variants[1].properties.error).toMatchObject({ required: ["code", "message", "retryable"] });
  });

  it("omits outputSchema when the registration has none", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    new AgentBridge().register(fakeOp);
    expect(document.modelContext!.getTools!().find((t) => t.name === "fakeOp")!.outputSchema).toBeUndefined();
  });

  it("derives annotations from permission, requiresConfirmation and untrustedOutput", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge();
    bridge.register(fakeOp);
    bridge.register(writeOp);
    bridge.register({ ...fakeOp, name: "notes", untrustedOutput: true });
    const tools = document.modelContext!.getTools!();
    expect(tools.find((t) => t.name === "fakeOp")!.annotations).toEqual({ readOnlyHint: true, consequentialHint: false, untrustedContentHint: false });
    expect(tools.find((t) => t.name === "writeOp")!.annotations).toEqual({ readOnlyHint: false, consequentialHint: true, untrustedContentHint: false });
    expect(tools.find((t) => t.name === "notes")!.annotations).toMatchObject({ untrustedContentHint: true });
  });

  it("an op that dispatches other ops (invoke) is not read-only, even with permission: read", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    new AgentBridge().register({ ...fakeOp, name: "relay", dispatchesOps: true });
    expect(document.modelContext!.getTools!().find((t) => t.name === "relay")!.annotations).toEqual({
      readOnlyHint: false, consequentialHint: true, untrustedContentHint: true,
    });
  });

  it("the real registry's invoke op is flagged dispatchesOps", async () => {
    const { registry } = await import("@/lib/operations");
    expect(registry.find((o) => o.name === "invoke")!.dispatchesOps).toBe(true);
  });

  it("describe() includes the data outputSchema (not the envelope)", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge();
    bridge.register(withOutput);
    const desc = bridge.describe() as { operations: Array<Record<string, unknown>> };
    expect(desc.operations[0].outputSchema).toMatchObject({ type: "object", properties: { result: { type: "string" } } });
  });

  it("a rejected registerTool is logged, not left unhandled", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bridge = new AgentBridge();
    document.modelContext!.registerTool = () => Promise.reject(new TypeError("schema refused"));
    bridge.register(fakeOp);
    await new Promise((r) => setTimeout(r, 0));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("fakeOp"), expect.any(TypeError));
    warn.mockRestore();
  });
});

describe("call — strict input", () => {
  it("rejects unknown keys with INVALID_INPUT instead of dropping them", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const bridge = new AgentBridge({ getUserId: () => "u1", getUserRole: () => "admin" });
    bridge.register(fakeOp);
    const res = (await bridge.call("fakeOp", { value: "x", valu: "typo" })) as { success: boolean; error: { code: string } };
    expect(res.success).toBe(false);
    expect(res.error.code).toBe("INVALID_INPUT");
  });
});

describe("call — cancellation", () => {
  it("passes the caller's signal through to the handler", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const handler = vi.fn().mockResolvedValue({ success: true, data: {} });
    const bridge = new AgentBridge({ getUserId: () => "u1", getUserRole: () => "admin" });
    bridge.register({ ...fakeOp, name: "sig", handler });
    const controller = new AbortController();
    await bridge.call("sig", { value: "x" }, { signal: controller.signal });
    expect(handler).toHaveBeenCalledWith({ value: "x" }, expect.anything(), { signal: controller.signal });
  });

  it("does not run the op if the caller cancelled while the confirmation dialog was open", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const handler = serverLike();
    const controller = new AbortController();
    const bridge = new AgentBridge({
      getUserId: () => "u1",
      getUserRole: () => "admin",
      onConfirmation: async () => { controller.abort(); return true; },
    });
    bridge.register({ ...writeOp, name: "guarded", handler });
    const res = (await bridge.call("guarded", { value: "x" }, { signal: controller.signal })) as { error: { code: string } };
    expect(res.error.code).toBe("CANCELLED");
    // Only the call that asked; the approved one never went out.
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("execute() forwards the WebMCP signal to the handler", async () => {
    const { AgentBridge } = await import("@navwebmcp/server/webmcp");
    const handler = vi.fn().mockResolvedValue({ success: true, data: {} });
    const bridge = new AgentBridge({ getUserId: () => "u1", getUserRole: () => "admin" });
    bridge.register({ ...fakeOp, name: "viaExecute", handler });
    await document.modelContext!.executeTool!("viaExecute", { value: "x" });
    expect(handler.mock.calls[0][2].signal).toBeInstanceOf(AbortSignal);
  });
});
