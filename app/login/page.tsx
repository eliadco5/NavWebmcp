import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { LoginForm } from "@/components/LoginForm";
import { SESSION_COOKIE } from "@/lib/auth";
import { userForSession } from "@/lib/auth-tokens";
import { authMode, demoEnabled, oidcSettings, samlSettings } from "@/lib/access/config";
import { safeReturnTo } from "@/lib/access/signin";

const SSO_ERRORS: Record<string, string> = {
  no_access: "Your organisation hasn't given you access to this app.",
  idp_unavailable: "Your organisation's sign-in service isn't answering. Try again shortly.",
  sso_expired: "The sign-in took too long or was started elsewhere. Please try again.",
  sso_invalid: "The sign-in response couldn't be verified. Please try again.",
  sso_refused: "The sign-in was cancelled or refused.",
  sso_not_configured: "Single sign-on isn't set up on this server.",
};

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ error?: string; returnTo?: string }> }) {
  const params = await searchParams;
  // Back to where sign-in was asked for (an OAuth consent, 2.12.0); same-app paths only.
  const returnTo = safeReturnTo(params.returnTo);
  // Already signed in: skip the form. The same live-session check as the pages
  // that send people here (readSession), so an ended session never bounces back.
  if (await readSession(await cookies())) redirect(returnTo);

  return (
    <div style={{
      minHeight: "100vh", display: "flex", alignItems: "center",
      justifyContent: "center", background: "#f9fafb",
    }}>
      <LoginForm
        mode={authMode() === "idp" ? "idp" : demoEnabled() ? "local" : "off"}
        sso={{ oidc: Boolean(oidcSettings()), saml: Boolean(samlSettings()) }}
        error={SSO_ERRORS[params.error ?? ""]}
        returnTo={returnTo}
      />
    </div>
  );
}
