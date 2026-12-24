"use client";

// The approve / decline card on /approve/<id> (NavWebMcp 3.6.0).
import { useEffect, useState } from "react";

interface Props {
  id: string;
  summary: string;
  operationTitle: string;
  clientName: string;
  expiresAt: string;
  user: { displayName: string; role: string };
  /** 3.10.0: another service asked, and this person approves as its owner. */
  service?: string;
}

function left(expiresAt: string, now: number): string {
  const s = Math.max(0, Math.round((Date.parse(expiresAt) - now) / 1000));
  // A service's request (3.10.0) waits up to a day: hours, then minutes.
  if (s >= 3600) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
}

export function ApprovalCard({ id, summary, operationTitle, clientName, expiresAt, user, service }: Props) {
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<"approved" | "declined" | null>(null);
  // 3.8.0: the server ran the approved write itself.
  const [outcome, setOutcome] = useState<{ status: string; error?: { message: string } } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const expired = Date.parse(expiresAt) <= now;

  async function decide(decision: "approved" | "declined") {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/approvals/${id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision }) });
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        setDone(decision);
        if (body.outcome) setOutcome(body.outcome);
      }
      else setError(body.message ?? "Could not record your decision.");
    } catch {
      setError("Could not reach the server.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card" style={{ width: 480, padding: 32 }} data-testid="approval-card">
      <p style={{ fontSize: 12, fontWeight: 600, letterSpacing: ".04em", textTransform: "uppercase", color: "var(--nav-muted)", marginBottom: 6 }}>
        Approval needed
      </p>
      <h1 style={{ fontSize: 20, fontWeight: 700, marginBottom: 10 }}>{operationTitle}</h1>
      <p style={{ fontSize: 14, marginBottom: 14 }}>
        {service
          ? <>Service <strong>{service}</strong> asked to do this. You ({user.displayName}) decide as its owner:</>
          : <><strong>{clientName}</strong> asked to do this for you ({user.displayName}, {user.role}):</>}
      </p>
      <div
        data-testid="approval-summary"
        style={{ fontSize: 15, padding: "12px 14px", borderRadius: "var(--nav-radius-md)", background: "var(--nav-surface-2)", border: "1px solid var(--nav-border)", marginBottom: 14 }}
      >
        {summary}
      </div>
      {done === null && (
        <p style={{ fontSize: 12, color: "var(--nav-muted)", marginBottom: 16 }}>
          {expired ? "This approval has expired." : <>Nothing happens unless you approve. Expires in {left(expiresAt, now)}.</>}
        </p>
      )}
      {done === "approved" && (
        <p role="status" style={{ fontSize: 14, padding: "10px 12px", borderRadius: "var(--nav-radius-sm)", background: "var(--nav-ok-bg)", color: "var(--nav-ok-text)" }}>
          {outcome?.status === "succeeded"
            ? `Approved and done. The ${service ? "service" : "agent"} has been told: you can close this page.`
            : outcome?.status === "failed"
              ? `Approved, but it didn't go through: ${outcome.error?.message ?? "it failed"}. The ${service ? "service" : "agent"} has been told.`
              : service ? "Approved. The service will finish it." : "Approved. Go back to the chat: the agent will finish it."}
        </p>
      )}
      {done === "declined" && (
        <p role="status" style={{ fontSize: 14, padding: "10px 12px", borderRadius: "var(--nav-radius-sm)", background: "var(--nav-surface-2)", color: "var(--nav-text)" }}>
          Declined. Nothing was done.
        </p>
      )}
      {error && (
        <p role="alert" style={{ fontSize: 13, padding: "10px 12px", borderRadius: "var(--nav-radius-sm)", background: "var(--nav-danger-bg)", color: "var(--nav-danger-text)", marginBottom: 12 }}>
          {error}
        </p>
      )}
      {done === null && (
        <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
          <button className="btn btn-quiet" disabled={busy || expired} onClick={() => void decide("declined")} data-testid="approval-decline">Decline</button>
          <button className="btn btn-primary" disabled={busy || expired} onClick={() => void decide("approved")} data-testid="approval-approve">Approve</button>
        </div>
      )}
    </div>
  );
}
