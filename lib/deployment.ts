// What an operator should know about how this deployment is configured
// (NavWebMcp 3.11.1): reported by GET /api/admin/health and logged once at
// startup (instrumentation.ts). Server-only.
import { authMode, demoEnabled } from "@/lib/access/config";
import { paymentsPort, paymentsProblem } from "@/lib/payments";
import { isProduction, secretSource, secretWarnings, type SecretKind } from "@/lib/secrets";

export interface DeploymentPosture {
  authMode: "local" | "idp";
  /** The demo shortcuts: built-in accounts, role switcher, reset, simulated payments. */
  demo: boolean;
  /** The built-in accounts (alice, bob, carol) and their published password sign in. */
  builtInAccounts: boolean;
  /** Where each key comes from: a variable, "development" (built-in), or null (none). */
  secrets: Record<SecretKind, string | null>;
  payments: { gateway: "simulated" | "stripe" | "unavailable" };
}

export function deploymentPosture(): DeploymentPosture {
  const demo = demoEnabled();
  return {
    authMode: authMode(),
    demo,
    builtInAccounts: demo,
    secrets: {
      auth: secretSource("auth"),
      confirmation: secretSource("confirmation"),
      webhook: secretSource("webhook"),
      audit: secretSource("audit"),
    },
    payments: { gateway: paymentsPort().gateway },
  };
}

/** Configuration problems, as messages (empty: nothing to fix). */
export function deploymentWarnings(): string[] {
  const out = [...secretWarnings()];
  if (demoEnabled()) {
    out.push(
      isProduction()
        ? "Demo mode is on (DEMO_MODE): the built-in accounts alice, bob (admin) and carol sign in with the password published in the README, and anyone signed in can switch to admin. Never on a deployment with real data."
        : "Demo mode is on (not production): the built-in accounts sign in with the published password.",
    );
  }
  if (authMode() === "idp" && (process.env.DEMO_MODE === "true" || process.env.DEMO_MODE === "on")) {
    out.push("DEMO_MODE is set but AUTH_MODE=idp: demo mode stays off.");
  }
  if (authMode() === "local" && !demoEnabled()) {
    out.push("AUTH_MODE is local and demo mode is off: nobody can sign in. Set AUTH_MODE=idp for single sign-on.");
  }
  const gateway = paymentsPort().gateway;
  if (gateway === "simulated") out.push("Payments use the simulated gateway: bills are marked paid and no money moves.");
  const problem = paymentsProblem();
  if (problem) out.push(problem);
  return out;
}
