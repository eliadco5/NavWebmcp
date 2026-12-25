// Stripe (NavWebMcp 3.8.0), when STRIPE_SECRET_KEY and
// NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY are set. The payment page mounts Stripe's
// Payment Element (cards, Google Pay, Apple Pay), so the card goes from the
// browser straight to Stripe and never touches this server (PCI SAQ A). The
// page sends back only the PaymentMethod id; we read its brand and last 4 and
// charge it with a PaymentIntent. Plain REST, no SDK dependency.
import type { SecurePaymentMethod } from "@navwebmcp/server";
import type { ChargeResult, PaymentsPort, TokenizeResult } from "./types";

const API = "https://api.stripe.com/v1";

/** Currencies Stripe counts in whole units (no cents). */
const ZERO_DECIMAL = new Set(["bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf"]);

export function minorUnits(amount: number, currency: string): number {
  return ZERO_DECIMAL.has(currency.toLowerCase()) ? Math.round(amount) : Math.round(amount * 100);
}

async function stripe(path: string, init: { method?: string; form?: Record<string, string>; idempotencyKey?: string } = {}) {
  const key = process.env.STRIPE_SECRET_KEY!;
  const res = await fetch(`${API}${path}`, {
    method: init.method ?? (init.form ? "POST" : "GET"),
    headers: {
      authorization: `Bearer ${key}`,
      ...(init.form && { "content-type": "application/x-www-form-urlencoded" }),
      ...(init.idempotencyKey && { "idempotency-key": init.idempotencyKey }),
    },
    ...(init.form && { body: new URLSearchParams(init.form).toString() }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown> & { error?: { code?: string; decline_code?: string; message?: string } };
  return { ok: res.ok, status: res.status, body };
}

const WALLETS: Record<string, SecurePaymentMethod["wallet"]> = { google_pay: "google_pay", apple_pay: "apple_pay" };

export const stripePayments: PaymentsPort = {
  gateway: "stripe",
  clientConfig() {
    return {
      gateway: "stripe",
      publishableKey: process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY,
      environment: process.env.STRIPE_SECRET_KEY?.startsWith("sk_live_") ? "PRODUCTION" : "TEST",
      merchantName: process.env.PAYMENTS_MERCHANT_NAME ?? "AgentBridge Hospitality",
    };
  },
  async tokenizeCard(): Promise<TokenizeResult> {
    // Raw cards never reach this server in Stripe mode.
    return { ok: false, code: "GATEWAY_ERROR", message: "Enter the card in the Stripe form on this page." };
  },
  async tokenizeWallet(): Promise<TokenizeResult> {
    return { ok: false, code: "GATEWAY_ERROR", message: "Use the wallet button in the Stripe form on this page." };
  },
  async adoptPaymentMethod(id) {
    if (!/^pm_[A-Za-z0-9]{6,64}$/.test(id)) return { ok: false, code: "CARD_INVALID", message: "That isn't a Stripe payment method." };
    try {
      const r = await stripe(`/payment_methods/${id}`);
      if (!r.ok) return { ok: false, code: "CARD_INVALID", message: r.body.error?.message ?? "Stripe didn't accept the payment method." };
      const card = r.body.card as { brand?: string; last4?: string; wallet?: { type?: string } | null } | undefined;
      const wallet = card?.wallet?.type ? WALLETS[card.wallet.type] ?? "browser" : undefined;
      return {
        ok: true,
        method: { kind: "payment", token: id, gateway: "stripe", brand: card?.brand ?? "unknown", last4: card?.last4 ?? "0000", ...(wallet && { wallet }) },
      };
    } catch (err) {
      return { ok: false, code: "GATEWAY_ERROR", message: `Stripe isn't reachable: ${(err as Error).message}` };
    }
  },
  async charge({ method, amount, currency, description, idempotencyKey }): Promise<ChargeResult> {
    if (method.gateway !== "stripe") return { ok: false, code: "GATEWAY_ERROR", message: "This payment method belongs to another gateway." };
    try {
      const r = await stripe("/payment_intents", {
        idempotencyKey,
        form: {
          amount: String(minorUnits(amount, currency)),
          currency: currency.toLowerCase(),
          payment_method: method.token,
          description,
          confirm: "true",
          "automatic_payment_methods[enabled]": "true",
          "automatic_payment_methods[allow_redirects]": "never",
        },
      });
      if (r.ok && r.body.status === "succeeded") return { ok: true, status: "succeeded", chargeId: String(r.body.id) };
      if (r.body.error?.code === "card_declined" || r.status === 402) {
        return { ok: false, code: "CARD_DECLINED", message: r.body.error?.message ?? "The card was declined." };
      }
      // 3.12.1: a server error or a payment left processing may still be charged.
      const unknown = r.status >= 500 || (r.ok && r.body.status !== undefined && r.body.status !== "requires_payment_method" && r.body.status !== "canceled");
      return { ok: false, code: "GATEWAY_ERROR", message: r.body.error?.message ?? `Stripe answered ${r.status} (${String(r.body.status ?? "")}).`, ...(unknown && { unknown: true }) };
    } catch (err) {
      // A timeout or a dropped connection: the charge may have gone through.
      return { ok: false, code: "GATEWAY_ERROR", message: `Stripe didn't answer: ${(err as Error).message}`, unknown: true };
    }
  },
};
