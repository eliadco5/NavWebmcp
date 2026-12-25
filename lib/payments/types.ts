// The payments port (NavWebMcp 3.8.0). Server-only. What the secure payment
// page and payBill need from a gateway: turn what the user entered (a card, a
// wallet payment) into a reusable reference, and charge it. The card itself
// never leaves this module: callers get back a token, a brand and the last 4.
import type { SecurePaymentMethod } from "@navwebmcp/server";

export interface CardInput {
  number: string;
  /** 1–12 */
  expMonth: number;
  /** Four digits, e.g. 2028 */
  expYear: number;
  cvc: string;
  name?: string;
}

/** What a browser wallet (Payment Request API: Google Pay, Apple Pay) handed the page. */
export interface WalletInput {
  wallet: "google_pay" | "apple_pay" | "browser";
  /** The wallet's opaque payment token, as the Payment Request API returned it. */
  token: string;
  /** What the wallet says about the card, for the receipt. */
  brand?: string;
  last4?: string;
}

export type TokenizeResult =
  | { ok: true; method: SecurePaymentMethod }
  | { ok: false; code: "CARD_INVALID" | "CARD_DECLINED" | "CARD_EXPIRED" | "WALLET_INVALID" | "GATEWAY_ERROR"; message: string };

export type ChargeResult =
  | { ok: true; chargeId: string; status: "succeeded" }
  | { ok: false; code: "CARD_DECLINED" | "GATEWAY_ERROR"; message: string;
      /** 3.12.1: true when the gateway may have charged it anyway (it timed
       *  out, was unreachable mid-request or answered a server error). */
      unknown?: boolean };

/** What the payment page needs to render: which gateway, and its public settings. */
export interface ClientConfig {
  /** "unavailable" (3.11.1): no gateway is configured, every payment is refused. */
  gateway: "simulated" | "stripe" | "unavailable";
  /** Stripe only: the publishable key. */
  publishableKey?: string;
  /** Google Pay / Payment Request: TEST or PRODUCTION. */
  environment: "TEST" | "PRODUCTION";
  merchantName: string;
}

export interface PaymentsPort {
  readonly gateway: "simulated" | "stripe" | "unavailable";
  clientConfig(): ClientConfig;
  /** A card the user typed on the page. Simulated mode only: with Stripe, the
   *  card goes from the browser straight to Stripe (Payment Element). */
  tokenizeCard(card: CardInput): Promise<TokenizeResult>;
  /** A wallet payment from the Payment Request API. */
  tokenizeWallet(wallet: WalletInput): Promise<TokenizeResult>;
  /** Stripe only: a PaymentMethod id the Payment Element created in the browser. */
  adoptPaymentMethod?(paymentMethodId: string): Promise<TokenizeResult>;
  charge(input: { method: SecurePaymentMethod; amount: number; currency: string; description: string; idempotencyKey: string }): Promise<ChargeResult>;
}
