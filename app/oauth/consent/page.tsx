// The OAuth consent screen (NavWebMcp 2.12.0). Reached only from
// /oauth/authorize, which validated the request and sealed it.
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE } from "@/lib/constants";
import { sessionForCookie } from "@/lib/auth-tokens";
import { openRequest } from "@/lib/oauth/grants";
import { isLoopbackHost } from "@/lib/oauth/clients";
import { OAuthConsent } from "@/components/OAuthConsent";

export const dynamic = "force-dynamic";

export default async function ConsentPage({ searchParams }: { searchParams: Promise<{ req?: string }> }) {
  const sealed = (await searchParams).req ?? "";
  const request = openRequest(sealed);
  const raw = (await cookies()).get(SESSION_COOKIE)?.value;
  const session = raw ? sessionForCookie(raw) : null;
  if (!session) redirect("/login");
  if (!request) {
    return (
      <div style={{ maxWidth: 480, margin: "4rem auto", fontFamily: "system-ui" }}>
        <h1 style={{ fontSize: 18 }}>This request expired</h1>
        <p style={{ color: "#6b7280" }}>Start connecting the agent again.</p>
      </div>
    );
  }
  const redirectHost = new URL(request.redirectUri).host;
  const clientHost = (() => { try { return new URL(request.clientId).host; } catch { return null; } })();
  return (
    <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "#f9fafb" }}>
      <OAuthConsent
        sealed={sealed}
        clientName={request.clientName}
        clientHost={clientHost}
        redirectHost={redirectHost}
        localOnly={isLoopbackHost(new URL(request.redirectUri).hostname)}
        readOnlyRequested={Boolean(request.scope) && !request.scope!.split(/\s+/).includes("booking:write")}
        user={{ displayName: session.user.displayName, role: session.user.role }}
      />
    </div>
  );
}
