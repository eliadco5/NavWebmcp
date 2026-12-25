"use client";

// Connect an agent with less than your role (NavWebMcp 2.10.0): read-only,
// some modules only, a shorter life, and limits. POST /api/agent-clients mints
// a token for a new, separately revocable agent client; the scope is signed
// into the token and enforced on every call and in discovery.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useBridge } from "@/app/providers";
import { registry } from "@/lib/operations";
import { platformManifest } from "@/lib/modules";
import type { Role } from "@/lib/auth";

const EXPIRY = [
  { label: "15 minutes", seconds: 15 * 60 },
  { label: "1 hour", seconds: 60 * 60 },
  { label: "8 hours", seconds: 8 * 60 * 60 },
];

const field: React.CSSProperties = { fontSize: 12, color: "#374151", display: "flex", flexDirection: "column", gap: 4 };
const input: React.CSSProperties = { fontSize: 12, padding: "4px 6px", border: "1px solid #d1d5db", borderRadius: 4 };
// The global input rule (width: 100%) is for text fields; a choice sits inline with its label.
const choice: React.CSSProperties = { fontSize: 12, display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" };
const box: React.CSSProperties = { width: "auto", margin: 0 };

interface Minted {
  agentToken: string;
  expiresAt: string;
}

interface ClientRow {
  clientId: string;
  kind: string;
  label?: string;
  grant?: string;
  expiresAt?: string;
  endedAt?: string;
  scope?: { permissions?: string[]; modules?: string[]; operations?: string[] };
}

function scopeSummary(c: ClientRow): string {
  const parts = [c.scope?.permissions && !c.scope.permissions.includes("write") ? "read only" : "read and write"];
  if (c.scope?.modules) parts.push(c.scope.modules.join(", "));
  if (c.scope?.operations) parts.push(`${c.scope.operations.length} operation(s)`);
  return parts.join(" · ");
}

export function RestrictedTokenCard() {
  const { user } = useBridge();
  const modules = useMemo(() => (user ? platformManifest(user.role as Role, registry).modules : []), [user]);
  const [clients, setClients] = useState<ClientRow[]>([]);
  const refresh = useCallback(async () => {
    try {
      const body = await (await fetch("/api/agent-clients")).json();
      if (body.success) setClients(body.clients as ClientRow[]);
    } catch { /* the list is a convenience; minting still works */ }
  }, []);
  useEffect(() => { if (user) void refresh(); }, [user, refresh]);
  async function revoke(clientId: string) {
    await fetch("/api/agent-clients", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clientId }) });
    await refresh();
  }
  const [label, setLabel] = useState("Restricted agent");
  const [readOnly, setReadOnly] = useState(true);
  const [allModules, setAllModules] = useState(true);
  const [picked, setPicked] = useState<string[]>([]);
  const [expiresIn, setExpiresIn] = useState(EXPIRY[1].seconds);
  const [maxCalls, setMaxCalls] = useState("");
  const [maxRefund, setMaxRefund] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [minted, setMinted] = useState<Minted | null>(null);
  const [copied, setCopied] = useState(false);

  if (!user) return null;
  const isAdmin = user.role === "admin";

  async function create() {
    setBusy(true);
    setError(null);
    setMinted(null);
    const limits: Record<string, number> = {};
    if (maxCalls.trim()) limits.maxCallsPerHour = Number(maxCalls);
    if (isAdmin && maxRefund.trim()) limits.maxRefundAmount = Number(maxRefund);
    const scope = {
      ...(readOnly && { permissions: ["read"] }),
      ...(!allModules && { modules: picked }),
      ...(Object.keys(limits).length > 0 && { limits }),
    };
    try {
      const res = await fetch("/api/agent-clients", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label, expiresIn, ...(Object.keys(scope).length > 0 && { scope }) }),
      });
      const body = await res.json();
      if (!body.success) setError(body.error?.message ?? "Could not create the token.");
      else {
        setMinted({ agentToken: body.agentToken, expiresAt: body.expiresAt });
        void refresh();
      }
    } catch {
      setError("Could not reach the server.");
    } finally {
      setBusy(false);
    }
  }

  const origin = typeof window !== "undefined" ? window.location.origin : "http://localhost:3000";
  const command = minted
    ? `claude mcp add --transport http booking-restricted ${origin}/api/mcp --header "Authorization: Bearer ${minted.agentToken}"`
    : "";
  const now = Date.now();
  // Restricted tokens until they expire, and agents connected by OAuth (2.12.0),
  // which refresh their own tokens, until revoked.
  const active = clients.filter((c) => !c.endedAt
    && ((c.kind === "connected" && c.expiresAt && Date.parse(c.expiresAt) > now) || c.kind === "oauth"));
  const canCreate = !busy && label.trim().length > 0 && (allModules || picked.length > 0);

  return (
    <div className="card" data-intro="agent-restricted">
      <h2 style={{ fontSize: 14, fontWeight: 600, marginBottom: 4 }}>Connect an agent with less access</h2>
      <p style={{ fontSize: 12, color: "#6b7280", marginBottom: 12 }}>
        A token that can do less than your {user.role} role. The agent only sees, and can only call, what the
        token allows. Revoke it below at any time.
      </p>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
        <label style={field}>
          Name
          <input style={input} value={label} maxLength={60} onChange={(e) => setLabel(e.target.value)} />
        </label>
        <label style={field}>
          Expires after
          <select style={input} value={expiresIn} onChange={(e) => setExpiresIn(Number(e.target.value))}>
            {EXPIRY.map((x) => <option key={x.seconds} value={x.seconds}>{x.label}</option>)}
          </select>
        </label>
        <fieldset style={{ ...field, border: "none", padding: 0, margin: 0 }}>
          <legend style={{ fontSize: 12, marginBottom: 4 }}>Access</legend>
          <label style={choice}><input style={box} type="radio" checked={readOnly} onChange={() => setReadOnly(true)} />Read only</label>
          <label style={choice}><input style={box} type="radio" checked={!readOnly} onChange={() => setReadOnly(false)} />Read and write</label>
        </fieldset>
        <label style={field}>
          Most calls per hour (optional)
          <input style={input} inputMode="numeric" value={maxCalls} placeholder="No limit"
            onChange={(e) => setMaxCalls(e.target.value.replace(/\D/g, ""))} />
        </label>
        <fieldset style={{ ...field, gridColumn: "1 / -1", border: "none", padding: 0, margin: 0 }}>
          <legend style={{ fontSize: 12, marginBottom: 4 }}>Modules</legend>
          <label style={choice}><input style={box} type="checkbox" checked={allModules} onChange={(e) => setAllModules(e.target.checked)} />All my modules</label>
          {!allModules && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 12px" }}>
              {modules.map((m) => (
                <label key={m.path} style={choice}>
                  <input style={box} type="checkbox" checked={picked.includes(m.path)}
                    onChange={(e) => setPicked((p) => (e.target.checked ? [...p, m.path] : p.filter((x) => x !== m.path)))} />
                  {m.title}
                </label>
              ))}
            </div>
          )}
        </fieldset>
        {isAdmin && (
          <label style={field}>
            Largest refund (optional)
            <input style={input} inputMode="decimal" value={maxRefund} placeholder="No limit"
              onChange={(e) => setMaxRefund(e.target.value.replace(/[^\d.]/g, ""))} />
          </label>
        )}
      </div>
      <button type="button" disabled={!canCreate} onClick={create} style={{ marginTop: 12 }}>
        {busy ? "Creating…" : "Create token"}
      </button>
      {error && <p role="alert" style={{ fontSize: 12, color: "#b91c1c", marginTop: 8 }}>{error}</p>}
      {minted && (
        <div style={{ marginTop: 12 }}>
          <p style={{ fontSize: 12, color: "#374151", marginBottom: 4 }}>
            Copy it now: it isn&apos;t shown again. Expires {new Date(minted.expiresAt).toLocaleString()}.
          </p>
          {/* 3.13.0 (security P9): kept out of every bug-report capture. */}
          <pre data-bug-reporter-secret="" style={{ background: "#f3f4f6", borderRadius: 6, padding: 8, fontSize: 11, overflowX: "auto", whiteSpace: "pre-wrap", wordBreak: "break-all", margin: 0 }}>
            {command}
          </pre>
          <button type="button" style={{ marginTop: 6, fontSize: 11, padding: "2px 8px" }}
            onClick={() => navigator.clipboard.writeText(command).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>
            {copied ? "Copied!" : "Copy command"}
          </button>
        </div>
      )}
      {active.length > 0 && (
        <div style={{ marginTop: 14 }}>
          <p style={{ fontSize: 12, fontWeight: 600, color: "#374151", marginBottom: 4 }}>Your restricted tokens and connected agents</p>
          <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 4 }}>
            {active.map((c) => (
              <li key={c.clientId} style={{ fontSize: 12, display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ flex: 1 }}>
                  <strong>{c.label ?? c.clientId}</strong>{" "}
                  <span style={{ color: "#6b7280" }}>{scopeSummary(c)} · {c.kind === "oauth" ? (c.grant === "id-jag" ? "connected by your organisation" : "connected by OAuth") : `until ${new Date(c.expiresAt!).toLocaleTimeString()}`}</span>
                </span>
                <button type="button" style={{ fontSize: 11, padding: "2px 8px" }} onClick={() => revoke(c.clientId)}>Revoke</button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
