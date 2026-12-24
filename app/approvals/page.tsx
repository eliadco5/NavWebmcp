// The service approvals queue (NavWebMcp 3.10.0): the confirmed writes other
// services asked for that this admin, as their owner, approves or declines.
// Each opens its own /approve/<id> page, where the decision is made.
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { authenticateSession } from "@/lib/management/auth";
import { serverApprovalsPort } from "@/lib/approvals/store";
import { getOpByName } from "@navwebmcp/server";
import "@/lib/operations/server";

export const dynamic = "force-dynamic";

export default async function ServiceApprovalsPage() {
  const { user } = await authenticateSession(await cookies());
  if (!user) redirect(`/login?returnTo=${encodeURIComponent("/approvals")}`);
  // 3.12.1 (security P6): a store that can't be read says so, not "nothing waiting".
  let pending: Awaited<ReturnType<typeof serverApprovalsPort.listPending>> = [];
  let failed = false;
  if (user.role === "admin") {
    try {
      pending = await serverApprovalsPort.listPending(user.id);
    } catch {
      failed = true;
    }
  }
  return (
    <main style={{ minHeight: "100vh", display: "flex", justifyContent: "center", background: "var(--nav-bg)", padding: "48px 16px" }}>
      <div className="card" style={{ width: 640, padding: 32 }} data-testid="service-approvals">
        <h1 style={{ fontSize: 20, fontWeight: 700, marginBottom: 6 }}>Service approvals</h1>
        <p style={{ fontSize: 14, color: "var(--nav-muted)", marginBottom: 18 }}>
          Writes other services asked for, which you approve or decline as their owner. Nothing runs until you approve.
        </p>
        {user.role !== "admin" ? (
          <p style={{ fontSize: 14 }}>Only admins own services.</p>
        ) : failed ? (
          <p style={{ fontSize: 14, color: "var(--nav-danger, #b42318)" }} role="alert" data-testid="service-approvals-error">The approvals list can&apos;t be read right now. Reload in a moment.</p>
        ) : pending.length === 0 ? (
          <p style={{ fontSize: 14 }} data-testid="service-approvals-empty">Nothing is waiting for you.</p>
        ) : (
          <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 10 }}>
            {pending.map((r) => (
              <li key={r.id} style={{ border: "1px solid var(--nav-border)", borderRadius: "var(--nav-radius-md)", padding: "12px 14px" }} data-testid="service-approval">
                <div style={{ fontSize: 12, color: "var(--nav-muted)", marginBottom: 4 }}>
                  Service <strong>{r.service?.id}</strong> · {getOpByName().get(r.operation)?.title ?? r.operation} · expires {new Date(r.expiresAt).toLocaleString("en-US", { timeZone: "UTC" })} UTC
                </div>
                <div style={{ fontSize: 14, marginBottom: 8 }}>{r.summary}</div>
                <a className="btn-primary" href={r.path} style={{ display: "inline-block", padding: "6px 14px", borderRadius: "var(--nav-radius-sm)", fontSize: 13, fontWeight: 600, textDecoration: "none" }}>Review</a>
              </li>
            ))}
          </ul>
        )}
      </div>
    </main>
  );
}
