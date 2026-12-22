// The gateway in use (NavWebMcp 3.7.0): Stripe when both its keys are set,
// otherwise the simulated one. Server-only.
import { simulatedPayments } from "./simulated";
import { stripePayments } from "./stripe";
import type { PaymentsPort } from "./types";

export type * from "./types";

export function paymentsPort(): PaymentsPort {
  return process.env.STRIPE_SECRET_KEY && process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY ? stripePayments : simulatedPayments;
}
