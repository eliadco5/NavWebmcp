"use client";

// Approve an MCP client's access (NavWebMcp 2.12.0), optionally narrowed the
// same way as the restricted-token card: read only, some modules, limits.
import { useMemo, useState } from "react";
import { registry } from "@/lib/operations";
import { platformManifest } from "@/lib/modules";
import type { Role } from "@/lib/auth";

interface Props {
  sealed: string;
  clientName: string;
  /** The client_id's host for a metadata-document client; null for a registered one. */
  clientHost: string | null;
  redirectHost: string;
  /** Every redirect goes to this computer (localhost): anyone could claim that name. */
  localOnly: boolean;
  readOnlyRequested: boolean;
  user: { displayName: string; role: string };
}

const choice: React.CSSProperties = { fontSize: 13, display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" };
const box: React.CSSProperties = { width: "auto", margin: 0 };

export function OAuthConsent({ sealed, clientName, clientHost, redirectHost, localOnly, readOnlyRequested, user }: Props) {
  const modules = useMemo(() => platformManifest(user.role as Role, registry).modules, [user.role]);
  const [readOnly, setReadOnly] = useState(readOnlyRequested);
  const [allModules, setAllModules] = useState(true);
  const [picked, setPicked] = useState<string[]>([]);
  const [maxCalls, setMaxCalls] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function decide(approve: boolean) {
    setBusy(true);
    setError(null);
    const scope = {
      ...(readOnly && { permissions: ["read"] }),
      ...(!allModules && { modules: picked }),
      ...(maxCalls.trim() && { limits: { maxCallsPerHour: Number(maxCalls) } }),
    };
    try {
      const res = await fetch("/api/oauth/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ req: sealed, approve, ...(approve && Object.keys(scope).length > 0 && { scope }) }),
      });
      const body = await res.json();
      if (body.redirect) window.location.assign(body.redirect);
      else setError(body.error_description ?? "Could not complete the request.");
    } catch {
      setError("Could not reach the server.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card" style={{ width: 460, padding: 32 }} data-testid="oauth-consent">
      <h1 style={{ fontSize: 20, fontWeight: 700, marginBottom: 6 }}>Connect {clientName}?</h1>
      <p style={{ fontSize: 13, color: "#374151", marginBottom: 4 }}>
        <strong>{clientName}</strong> wants to act for you ({user.displayName}, {user.role}) in AgentBridge Booking.
      </p>
      <p style={{ fontSize: 12, color: "#6b7280", marginBottom: 12 }}>
        {clientHost ? <>Client from <strong>{clientHost}</strong>. </> : null}
        After you approve, you&apos;ll be sent to <strong>{redirectHost}</strong>.
      </p>
      {localOnly && (
        <p role="note" style={{ fontSize: 12, color: "#92400e", background: "#fef3c7", padding: "8px 10px", borderRadius: 6, marginBottom: 12 }}>
          This client returns to a program on this computer ({redirectHost}). Any program can use that address:
          approve only if you just started connecting {clientName} yourself.
        </p>
      )}
      <fieldset style={{ border: "none", padding: 0, margin: "0 0 10px", display: "flex", flexDirection: "column", gap: 4 }}>
        <legend style={{ fontSize: 13, fontWeight: 600, marginBottom: 4 }}>What it may do</legend>
        <label style={choice}><input style={box} type="radio" checked={readOnly} onChange={() => setReadOnly(true)} />Read only</label>
        <label style={choice}><input style={box} type="radio" checked={!readOnly} disabled={readOnlyRequested} onChange={() => setReadOnly(false)} />Read and write</label>
      </fieldset>
      <fieldset style={{ border: "none", padding: 0, margin: "0 0 10px", display: "flex", flexDirection: "column", gap: 4 }}>
        <legend style={{ fontSize: 13, fontWeight: 600, marginBottom: 4 }}>Where</legend>
        <label style={choice}><input style={box} type="checkbox" checked={allModules} onChange={(e) => setAllModules(e.target.checked)} />Everything I can use</label>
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
      <label style={{ fontSize: 13, display: "flex", flexDirection: "column", gap: 4, marginBottom: 16 }}>
        Most calls per hour (optional)
        <input style={{ fontSize: 13, padding: "4px 6px" }} inputMode="numeric" value={maxCalls} placeholder="No limit"
          onChange={(e) => setMaxCalls(e.target.value.replace(/\D/g, ""))} />
      </label>
      <div style={{ display: "flex", gap: 8 }}>
        <button type="button" data-oauth="approve" disabled={busy || (!allModules && picked.length === 0)} onClick={() => decide(true)}>
          {busy ? "…" : "Approve"}
        </button>
        <button type="button" data-oauth="deny" disabled={busy} onClick={() => decide(false)} style={{ background: "#f3f4f6", color: "#374151" }}>
          Deny
        </button>
      </div>
      {error && <p role="alert" style={{ fontSize: 13, color: "#b91c1c", marginTop: 10 }}>{error}</p>}
      <p style={{ fontSize: 11, color: "#9ca3af", marginTop: 14 }}>You can revoke it any time on the Agent tab.</p>
    </div>
  );
}
