// The gateway in use. Server-only.
//
//   both Stripe keys set                      Stripe (3.8.0)
//   demo mode on, or PAYMENTS_GATEWAY=simulated  the simulated gateway: approves test cards
//   anything else                             none: every payment is refused (3.11.1)
//
// The simulated gateway is never a fallback: it settles bills without moving
// money, so it runs only where someone chose it. Exactly one Stripe key set is a
// configuration error, not a request for simulation, even in demo mode.
import { demoEnabled } from "@/lib/access/config";
import { simulatedPayments } from "./simulated";
import { stripePayments } from "./stripe";
import { unavailablePayments } from "./unavailable";
import type { PaymentsPort } from "./types";

export type * from "./types";

/** Why there is no gateway, or null when there is one. */
export function paymentsProblem(): string | null {
  const secret = Boolean(process.env.STRIPE_SECRET_KEY), publishable = Boolean(process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY);
  if (secret !== publishable) {
    return `Only ${secret ? "STRIPE_SECRET_KEY" : "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY"} is set: Stripe needs both keys. Payments are refused until it has them.`;
  }
  if (secret) return null;
  if (demoEnabled() || process.env.PAYMENTS_GATEWAY === "simulated") return null;
  return "No payment gateway is configured (STRIPE_SECRET_KEY and NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY): payments are refused.";
}

export function paymentsPort(): PaymentsPort {
  if (process.env.STRIPE_SECRET_KEY && process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY) return stripePayments;
  return paymentsProblem() === null ? simulatedPayments : unavailablePayments;
}
