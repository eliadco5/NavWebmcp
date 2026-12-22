// A simulated gateway (NavWebMcp 3.7.0): the default, for the demo and tests.
// It checks the card the way a gateway would (Luhn, expiry, CVC), keeps only
// a random token with the brand and last 4, and forgets the number. Test cards
// follow Stripe's: 4242 4242 4242 4242 succeeds, 4000 0000 0000 0002 is
// declined at tokenization, 4000 0000 0000 0341 tokenizes but its charge is declined.
import type { SecurePaymentMethod } from "@navwebmcp/server";
import type { CardInput, ChargeResult, PaymentsPort, TokenizeResult, WalletInput } from "./types";

const DECLINED = "4000000000000002";
const DECLINE_ON_CHARGE = "4000000000000341";

/** Tokens whose charge is declined (from DECLINE_ON_CHARGE). Per process. */
const declineOnCharge = new Set<string>();

export function luhnValid(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

export function brandOf(digits: string): string {
  if (/^4/.test(digits)) return "visa";
  if (/^(5[1-5]|2[2-7])/.test(digits)) return "mastercard";
  if (/^3[47]/.test(digits)) return "amex";
  if (/^6(011|5)/.test(digits)) return "discover";
  return "unknown";
}

function token(): string {
  const b = new Uint8Array(12);
  globalThis.crypto.getRandomValues(b);
  return `pm_sim_${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;
}

export function checkCard(card: CardInput, now = new Date()): TokenizeResult | { ok: true; digits: string } {
  const digits = String(card.number ?? "").replace(/[\s-]/g, "");
  if (!/^\d{12,19}$/.test(digits) || !luhnValid(digits)) return { ok: false, code: "CARD_INVALID", message: "The card number isn't valid." };
  const brand = brandOf(digits);
  const cvcLen = brand === "amex" ? 4 : 3;
  if (!new RegExp(`^\\d{${cvcLen}}$`).test(String(card.cvc ?? ""))) return { ok: false, code: "CARD_INVALID", message: "The security code isn't valid." };
  const m = Number(card.expMonth), y = Number(card.expYear);
  if (!Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(y) || y < 2000 || y > 2100) {
    return { ok: false, code: "CARD_INVALID", message: "The expiry date isn't valid." };
  }
  // Valid through the last day of its month.
  if (new Date(Date.UTC(y, m, 1)) <= now) return { ok: false, code: "CARD_EXPIRED", message: "The card has expired." };
  return { ok: true, digits };
}

export const simulatedPayments: PaymentsPort = {
  gateway: "simulated",
  clientConfig() {
    return { gateway: "simulated", environment: "TEST", merchantName: process.env.PAYMENTS_MERCHANT_NAME ?? "AgentBridge Hospitality" };
  },
  async tokenizeCard(card) {
    const checked = checkCard(card);
    if (!checked.ok) return checked;
    if (!("digits" in checked)) return checked;
    const digits = checked.digits;
    if (digits === DECLINED) return { ok: false, code: "CARD_DECLINED", message: "The card was declined." };
    const method: SecurePaymentMethod = { kind: "payment", token: token(), gateway: "simulated", brand: brandOf(digits), last4: digits.slice(-4) };
    if (digits === DECLINE_ON_CHARGE) declineOnCharge.add(method.token);
    return { ok: true, method };
  },
  async tokenizeWallet(w: WalletInput) {
    if (!w || typeof w.token !== "string" || w.token.length < 8 || w.token.length > 8192) {
      return { ok: false, code: "WALLET_INVALID", message: "The wallet didn't return a payment." };
    }
    const last4 = /^\d{4}$/.test(w.last4 ?? "") ? w.last4! : "0000";
    const brand = typeof w.brand === "string" && /^[a-z]{2,20}$/i.test(w.brand) ? w.brand.toLowerCase() : "unknown";
    return { ok: true, method: { kind: "payment", token: token(), gateway: "simulated", brand, last4, wallet: w.wallet } };
  },
  async charge({ method, idempotencyKey }): Promise<ChargeResult> {
    if (method.gateway !== "simulated" || !method.token.startsWith("pm_sim_")) {
      return { ok: false, code: "GATEWAY_ERROR", message: "This payment method belongs to another gateway." };
    }
    if (declineOnCharge.has(method.token)) return { ok: false, code: "CARD_DECLINED", message: "The card was declined." };
    return { ok: true, status: "succeeded", chargeId: `ch_sim_${idempotencyKey.replace(/[^a-zA-Z0-9]/g, "").slice(0, 24) || Date.now()}` };
  },
};
