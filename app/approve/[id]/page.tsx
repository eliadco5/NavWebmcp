// An approval page (NavWebMcp 3.6.0): where the signed-in user approves or
// declines a write an agent asked for, outside the chat (MCP URL elicitation,
// or the approvalUrl in CONFIRMATION_REQUIRED). The client and the model never
// see this page or the answer: only the record the agent's retry reads.
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { readSession } from "@/lib/management/auth";
import { serverApprovalsPort } from "@/lib/approvals/store";
import { getOpByName, mayDecide } from "@navwebmcp/server";
import "@/lib/operations/server";
import { ApprovalCard } from "@/components/ApprovalCard";

export const dynamic = "force-dynamic";

function Note({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="card" style={{ width: 460, padding: 32 }} data-testid="approval-note">
      <h1 style={{ fontSize: 20, fontWeight: 700, marginBottom: 8 }}>{title}</h1>
      <p style={{ fontSize: 14, color: "var(--nav-muted)" }}>{children}</p>
    </div>
  );
}

export default async function ApprovePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // Read-only: a Server Component may not set or delete cookies (lib/management/auth.ts).
  const user = (await readSession(await cookies()))?.user;
  if (!user) redirect(`/login?returnTo=${encodeURIComponent(`/approve/${id}`)}`);
  const rec = await serverApprovalsPort.get(id);

  let body: React.ReactNode;
  if (!rec) {
    body = <Note title="Approval not found">This link doesn&apos;t match an approval, or it expired a while ago. Ask the agent to try again.</Note>;
  } else if (!mayDecide(rec, user.id) || (rec.service && user.role !== "admin")) {
    // The phishing check: only the person the agent acted for may decide, or,
    // for a service's request (3.10.0), its owner while still an admin.
    body = <Note title="Not your approval">This approval belongs to another account. Nothing was changed. If someone sent you this link, don&apos;t act on it.</Note>;
  } else if (rec.status !== "pending") {
    body = <Note title={rec.status === "approved" ? "Already approved" : "Already declined"}>{rec.summary} You can close this page and go back to the chat.</Note>;
  } else if (Date.parse(rec.expiresAt) <= Date.now()) {
    body = <Note title="This approval expired">Nothing was done. Ask the agent to try again.</Note>;
  } else {
    body = (
      <ApprovalCard
        id={rec.id}
        summary={rec.summary}
        operationTitle={getOpByName().get(rec.operation)?.title ?? rec.operation}
        clientName={rec.clientName ?? "An agent"}
        expiresAt={rec.expiresAt}
        user={{ displayName: user.displayName, role: user.role }}
        {...(rec.service && { service: rec.service.id })}
      />
    );
  }
  return (
    <main style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "var(--nav-bg)", padding: 16 }}>
      {body}
    </main>
  );
}
