"use client";

import { ConfirmQueue, type PendingConfirmation } from "@/lib/confirm-queue";
import { useEffect, useRef, createContext, useContext, useState, useCallback } from "react";
import { useRouter } from "next/navigation";
import type { AuditEntry } from "@/lib/auditlog";
import { fail, type ActionPreview } from "@navwebmcp/server";
import { getModelContext } from "@navwebmcp/webmcp-polyfill";
import { initAgentBridge } from "@/lib/adapters/webmcp";
import { book } from "@/lib/ui-tools/book";
import { seatGuest } from "@/lib/ui-tools/seatGuest";
import { hostVipGuest } from "@/lib/ui-tools/hostVipGuest";
import { AGENT_INSTRUCTIONS } from "@/lib/agent-instructions";
import { registry } from "@/lib/operations";
import type { Role } from "@/lib/auth";
import { CHANNEL_HEADER } from "@/lib/constants";
import { installCapture, resetDiagnostics, setSecretPatterns } from "@navwebmcp/bug-reporter";
import { APP_SECRET_PATTERNS } from "@/lib/bugreport/secret-patterns";
import { startUiRelay } from "@/lib/ui-relay/client";

// Start recording console + network for "Report a bug" as early as client code
// runs — before any panel's first fetch — so a report has the full history.
// The 4s audit poll is left out: it's noise, and recentAudit covers it.
installCapture({ ignoreUrls: [/\/api\/audit(\?|$)/] });
// 3.13.0 (security P9): this app's tokens never leave the browser in a report.
setSecretPatterns(APP_SECRET_PATTERNS);

interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  role: string;
  /** "idp" when signed in through the organisation's SSO (2.11.0). */
  signIn?: "idp";
}

export async function serverCall(
  name: string,
  params: Record<string, unknown> = {},
  signal?: AbortSignal,
  channel: "ui" | "webmcp" = "ui"
): Promise<unknown> {
  const res = await fetch("/api/call", {
    method: "POST",
    headers: { "Content-Type": "application/json", [CHANNEL_HEADER]: channel },
    body: JSON.stringify({ name, params }),
    signal,
  });
  // A 401 means the session is gone (expired, or signed out in another tab):
  // send the user to sign in again. Never happens in demo mode, where /api/call
  // provisions a session instead (see getOrProvisionUser).
  if (res.status === 401) goToLogin();
  return res.json();
}

function goToLogin() {
  if (typeof window !== "undefined" && window.location.pathname !== "/login") {
    window.location.replace("/login");
  }
}

interface BridgeContextValue {
  call: (name: string, params?: Record<string, unknown>) => Promise<unknown>;
  storeVersion: number;
  auditEntries: AuditEntry[];
  confirmPending: PendingConfirmation | null;
  user: AuthUser | null;
  agentToken: string | null;
  logout: () => Promise<void>;
  switchRole: (role: "customer" | "support" | "admin") => Promise<void>;
}

const BridgeContext = createContext<BridgeContextValue>({
  call: serverCall,
  storeVersion: 0,
  auditEntries: [],
  confirmPending: null,
  user: null,
  agentToken: null,
  logout: async () => {},
  switchRole: async () => {},
});

export function useBridge() {
  return useContext(BridgeContext);
}

export function Providers({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const [user, setUser] = useState<AuthUser | null>(null);
  const [agentToken, setAgentToken] = useState<string | null>(null);
  const [storeVersion, setStoreVersion] = useState(0);
  const [auditEntries, setAuditEntries] = useState<AuditEntry[]>([]);
  const [confirmPending, setConfirmPending] = useState<BridgeContextValue["confirmPending"]>(null);
  // 3.12.1: one entry per request; the dialog shows the first and an approval
  // settles exactly that one (lib/confirm-queue.ts).
  const queueRef = useRef<ConfirmQueue | null>(null);
  queueRef.current ??= new ConfirmQueue((head) => setConfirmPending(head));
  const lastAuditIdRef = useRef<string | null>(null);
  // Read by initAgentBridge's getUserId/getUserRole closures (see the WebMCP
  // registration effect below) so a role switch is reflected without needing
  // to reconstruct the bridge — it's a page-lifetime singleton, only
  // constructed once, but those closures are called fresh on every
  // register()/call() and so always see the current value here.
  const userRef = useRef<AuthUser | null>(null);
  useEffect(() => {
    userRef.current = user;
  }, [user]);

  // Moved above the WebMCP registration effect (was originally declared much
  // later, alongside resolveConfirm/call) because that effect now needs to
  // pass it to initAgentBridge as onConfirmation.
  const handleConfirmation = useCallback(
    (name: string, input: Record<string, unknown>, preview?: ActionPreview, fromAgent = true): Promise<boolean> =>
      queueRef.current!.ask(name, input, preview, fromAgent),
    []
  );

  // Auth check on mount. app/page.tsx already redirected a visitor with no valid
  // session to /login, so a 401 here means the session lapsed in between; in demo
  // mode /api/me provisions an alice/customer session instead and never 401s.
  useEffect(() => {
    fetch("/api/me")
      .then(async (r) => {
        if (r.status === 401) return goToLogin();
        const data = await r.json();
        if (data.success) {
          setUser(data.user);
          setAgentToken(data.agentToken);
        }
      })
      .catch(() => {});
  }, []);

  // Register the FULL operation registry into the live ModelContext once the
  // user is known — every op, not just the 3 composites, via the same
  // AgentBridge machinery lib/adapters/mcp.ts and the MCP-over-HTTP surface
  // conceptually mirror. initAgentBridge builds each handler around
  // serverCall (POST /api/call), never op.handler directly — op handlers read/
  // write lib/store.ts's and lib/auditlog.ts's globalThis singletons, which in
  // a browser resolve to the browser's OWN globalThis, a throwaway store the
  // server (and Front Desk, and other tabs) never sees.
  //
  // Everything in this effect is wrapped in try/catch and guarded by feature
  // detection: `document.modelContext` may be a NATIVE WebMCP implementation
  // (Chrome with the flag on, or eventually shipped by default) rather than the
  // polyfill, and a native object doesn't have `getTools()`/`executeTool()` (see
  // packages/webmcp-polyfill) and may reject the non-spec `instructions`/
  // `protocolVersion` extensions outright (AgentBridge's own constructor
  // already try/catches that specific assignment, but registerTool() itself
  // could still throw on a spec-drifted native implementation).
  useEffect(() => {
    if (!user) return;
    try {
      getModelContext(); // ensure the polyfill is installed before AgentBridge reaches for it
      initAgentBridge(
        {
          instructions: AGENT_INSTRUCTIONS,
          onConfirmation: handleConfirmation,
          getUserId: () => userRef.current?.id ?? null,
          getUserRole: () => (userRef.current?.role as Role | undefined) ?? null,
        },
        // Tagged so the server can tell the in-page agent's calls from the
        // user's own clicks (recorded as an "asserted" agent actor).
        (name, params, signal) => serverCall(name, params, signal, "webmcp")
      );
    } catch (err) {
      // A spec-drifted or unexpectedly strict native implementation should degrade
      // tool registration, not blank the page.
      console.warn("WebMCP tool registration failed:", err);
    }

    // Expose on window for console inspection (mirrors README pattern)
    if (typeof window !== "undefined") {
      (window as unknown as Record<string, unknown>)["bookTool"] = (input: Parameters<typeof book>[0]) => book(input);
      (window as unknown as Record<string, unknown>)["seatGuestTool"] = (input: Parameters<typeof seatGuest>[0]) => seatGuest(input);
      (window as unknown as Record<string, unknown>)["hostVipGuestTool"] = (input: Parameters<typeof hostVipGuest>[0]) => hostVipGuest(input);
    }
  }, [user, handleConfirmation]);

  // Poll the audit log rather than subscribing to SSE — see the comment in
  // call() above for why SSE doesn't work on Vercel for this app. Polling every
  // 4s while the tab is visible is the honest fix, not a downgrade: it's
  // reliable across serverless instances, which the old stream never was.
  //
  // This is ALSO the only way data panels learn about agent-initiated writes.
  // The bump inside call() below only fires for calls that went through this
  // browser tab's own UI — an agent hitting /api/mcp directly (a different
  // process, possibly a different serverless instance) never touches that
  // code path. Diffing the audit log against the last-seen entry id and
  // bumping storeVersion when a new *write* shows up is what makes "an agent
  // just booked a table" show up in My Reservations without a manual refresh.
  useEffect(() => {
    if (!user) return;
    let cancelled = false;

    const fetchAudit = async () => {
      if (document.hidden) return; // don't burn invocations on a backgrounded tab
      try {
        const res = await fetch("/api/audit");
        if (!res.ok) return;
        const data: AuditEntry[] = await res.json();
        if (cancelled) return;
        setAuditEntries(data);

        const latest = data[0];
        if (latest && latest.id !== lastAuditIdRef.current) {
          if (lastAuditIdRef.current !== null) {
            // Entries newer than the last-seen id, oldest first, so a burst of
            // several calls between polls is still evaluated one by one.
            const previousId = lastAuditIdRef.current;
            const newEntries = [];
            for (const entry of data) {
              if (entry.id === previousId) break;
              newEntries.push(entry);
            }
            // ui_* writes change only what a page shows, never stored data,
            // so they must not make every panel refetch.
            const hasWrite = newEntries.some((e) => {
              const op = registry.find((o) => o.name === e.operation);
              // 3.9.0: an internal op isn't in this (browser) registry; its entry says whether it wrote.
              if (!op) return e.write === true;
              return op.permission === "write" && !op.runsInPage;
            });
            if (hasWrite) setStoreVersion((v) => v + 1);
          }
          lastAuditIdRef.current = latest.id;
        }
      } catch {
        // transient network error — the next poll will retry
      }
    };

    fetchAudit();
    const interval = setInterval(fetchAudit, 4000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [user]);

  // UI relay: publishes this tab's agent-operable components and applies
  // ui_set_state / ui_action calls that external MCP clients send to this user
  // (lib/ui-relay/client.ts, docs/ui-components.md). Signed-in only, like the
  // audit poll above.
  useEffect(() => {
    if (!user) return;
    return startUiRelay();
  }, [user]);

  function resolveConfirm(id: number, approved: boolean) {
    queueRef.current!.settle(id, approved);
  }

  const call = useCallback(async (name: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    const op = registry.find((o) => o.name === name);
    if (op?.requiresConfirmation) {
      const approved = await handleConfirmation(name, params, undefined, false);
      if (!approved) {
        return fail("CONFIRMATION_DENIED", "User denied the action.");
      }
    }
    const result = await serverCall(name, params);
    // Bump storeVersion after a successful write so every panel watching it
    // refetches — this is what used to be the SSE "store" event stream. SSE
    // never worked on Vercel for this: no `maxDuration` on the route meant the
    // connection was killed by the default function timeout every ~10-15s
    // (EventSource just reconnects in a loop, each reconnect a billable
    // invocation), and even a live connection only saw mutations from calls
    // that happened to land on the SAME serverless instance as the stream.
    // Bumping this on the instance that just handled the write is strictly
    // more reliable than that server-push ever was.
    const success = (result as { success?: boolean } | null)?.success !== false;
    if (success && op?.permission === "write") {
      setStoreVersion((v) => v + 1);
    }
    return result;
  }, [handleConfirmation]);

  // 3.13.0 (security P9): what was captured belongs to whoever was signed in:
  // dropped whenever the signed-in user or role changes, sign-out included.
  const who = user ? `${user.id}|${user.role}` : "";
  const lastWho = useRef<string | null>(null);
  useEffect(() => {
    if (lastWho.current !== null && lastWho.current !== who) void resetDiagnostics();
    lastWho.current = who;
  }, [who]);

  const logout = useCallback(async () => {
    await resetDiagnostics();
    await fetch("/api/logout", { method: "POST" });
    setUser(null);
    setAgentToken(null);
    router.replace("/login");
  }, [router]);

  // Demo-mode role switcher — re-mints the session cookie with the SAME userId and
  // a new role (see app/api/switch-role/route.ts). Deliberately unauthenticated;
  // exists so a judge can reach every role in one tap with no credentials.
  const switchRole = useCallback(async (role: "customer" | "support" | "admin") => {
    const res = await fetch("/api/switch-role", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role }),
    });
    const data = await res.json();
    if (data.success) {
      setUser(data.user);
      setAgentToken(data.agentToken);
    }
  }, []);

  return (
    <BridgeContext.Provider value={{ call, storeVersion, auditEntries, confirmPending, user, agentToken, logout, switchRole }}>
      {children}
      {confirmPending && (
        <ConfirmationDialog
          key={confirmPending.id}
          name={confirmPending.name}
          input={confirmPending.input}
          preview={confirmPending.preview}
          fromAgent={confirmPending.fromAgent}
          onApprove={() => resolveConfirm(confirmPending.id, true)}
          onDeny={() => resolveConfirm(confirmPending.id, false)}
        />
      )}
    </BridgeContext.Provider>
  );
}

function ConfirmationDialog({
  name, input, preview, fromAgent, onApprove, onDeny,
}: {
  name: string;
  input: Record<string, unknown>;
  /** The server's own account of what the action would do (NavWebMcp 2.6.0). */
  preview?: ActionPreview;
  /** 3.12.1: an agent asked, not the user's own click: said so on the dialog. */
  fromAgent: boolean;
  onApprove: () => void;
  onDeny: () => void;
}) {
  // 3.12.1: the buttons wake up a moment after a request is shown, so a click
  // meant for the previous dialog can't approve this one.
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setArmed(true), 400);
    return () => clearTimeout(t);
  }, []);
  return (
    <div style={{
      position: "fixed", inset: 0, background: "rgba(0,0,0,.45)",
      display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000,
    }}>
      <div className="card" style={{ maxWidth: 420, width: "90%", padding: 28 }}>
        <h3 style={{ marginBottom: 12, fontSize: 18 }}>Confirm Action</h3>
        <p style={{ marginBottom: 8, color: "#555" }}>
          {fromAgent ? <>An agent wants to perform: <strong>{name}</strong></> : <>You are about to: <strong>{name}</strong></>}
        </p>
        {preview && (
          <p data-testid="confirmation-preview" style={{ marginBottom: 8, fontWeight: 500 }}>
            {preview.summary}
          </p>
        )}
        <pre style={{
          background: "#f4f6f8", borderRadius: 6, padding: 12,
          fontSize: 12, marginBottom: 20, overflow: "auto", maxHeight: 160,
        }}>
          {JSON.stringify(input, null, 2)}
        </pre>
        <div style={{ display: "flex", gap: 12, justifyContent: "flex-end" }}>
          <button onClick={onDeny} disabled={!armed} style={{ background: "#e5e7eb", color: "#374151" }}>
            Deny
          </button>
          <button onClick={onApprove} disabled={!armed} style={{ background: "#ef4444", color: "#fff" }}>
            Confirm
          </button>
        </div>
      </div>
    </div>
  );
}
