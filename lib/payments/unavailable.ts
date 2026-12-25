// No gateway (NavWebMcp 3.11.1): Stripe isn't (fully) configured and nobody
// chose the simulated one. Every payment is refused; nothing is charged or paid.
import type { PaymentsPort, TokenizeResult } from "./types";

const REFUSED = { ok: false, code: "GATEWAY_ERROR", message: "Payments aren't set up on this server; nothing was charged." } as const;

export const unavailablePayments: PaymentsPort = {
  gateway: "unavailable",
  clientConfig() {
    return { gateway: "unavailable", environment: "TEST", merchantName: process.env.PAYMENTS_MERCHANT_NAME ?? "AgentBridge Hospitality" };
  },
  async tokenizeCard(): Promise<TokenizeResult> {
    return REFUSED;
  },
  async tokenizeWallet(): Promise<TokenizeResult> {
    return REFUSED;
  },
  async adoptPaymentMethod(): Promise<TokenizeResult> {
    return REFUSED;
  },
  async charge() {
    return REFUSED;
  },
};
