// The secure payment page (NavWebMcp 3.8.0): where the signed-in user enters
// a card, or pays with Google Pay / Apple Pay, for a payment an agent started.
// Opened by MCP URL elicitation, by the link in INPUT_REQUIRED, or in a popup
// by the in-page agent. The client and the model never see this page or what
// is typed on it: the operation gets a gateway token, the agent only a ref.
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { authenticateSession } from "@/lib/management/auth";
import { serverSecureInputPort } from "@/lib/secure-input/store";
import { paymentsPort } from "@/lib/payments";
import { getOpByName } from "@navwebmcp/server";
import "@/lib/operations/server";
import { SecurePaymentCard } from "@/components/SecurePaymentCard";

export const dynamic = "force-dynamic";

function Note({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="card" style={{ width: 460, padding: 32 }} data-testid="pay-note">
      <h1 style={{ fontSize: 20, fontWeight: 700, marginBottom: 8 }}>{title}</h1>
      <p style={{ fontSize: 14, color: "var(--nav-muted)" }}>{children}</p>
    </div>
  );
}

export default async function PayPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { user } = await authenticateSession(await cookies());
  if (!user) redirect(`/login?returnTo=${encodeURIComponent(`/pay/${id}`)}`);
  const rec = await serverSecureInputPort.get(id);

  let body: React.ReactNode;
  if (!rec) {
    body = <Note title="Payment not found">This link doesn&apos;t match a payment, or it expired a while ago. Ask the agent to try again.</Note>;
  } else if (rec.userId !== user.id) {
    // The phishing check: only the person the agent acted for may pay here.
    body = <Note title="Not your payment">This payment belongs to another account. Nothing was charged. If someone sent you this link, don&apos;t pay on it.</Note>;
  } else if (rec.status === "completed" || rec.status === "used") {
    body = <Note title="Payment details received">You can close this page and go back to the chat.</Note>;
  } else if (rec.status === "cancelled") {
    body = <Note title="Payment cancelled">Nothing was charged. Ask the agent to start again if you change your mind.</Note>;
  } else if (Date.parse(rec.expiresAt) <= Date.now()) {
    body = <Note title="This payment page expired">Nothing was charged. Ask the agent to try again.</Note>;
  } else {
    body = (
      <SecurePaymentCard
        id={rec.id}
        amount={rec.amount}
        currency={rec.currency}
        description={rec.description}
        operationTitle={getOpByName().get(rec.operation)?.title ?? rec.operation}
        clientName={rec.clientName ?? "An agent"}
        expiresAt={rec.expiresAt}
        user={{ displayName: user.displayName }}
        config={paymentsPort().clientConfig()}
      />
    );
  }
  return (
    <main style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "var(--nav-bg)", padding: 16 }}>
      {body}
    </main>
  );
}
