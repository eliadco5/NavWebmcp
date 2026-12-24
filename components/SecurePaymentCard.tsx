"use client";

// The payment form on /pay/<id> (NavWebMcp 3.8.0). Three ways to pay, by gateway:
//  - simulated: a card form posted to this site, which tokenizes and drops it;
//    and Google Pay (TEST) through the browser's Payment Request API;
//  - stripe: Stripe's Payment Element (cards, Google Pay, Apple Pay), so the
//    card goes from the browser straight to Stripe.
// When done it tells the window that opened it (the in-page agent's popup),
// and the user goes back to the chat. Nothing here is sent to the agent.
import { useEffect, useRef, useState } from "react";
import type { ClientConfig } from "@/lib/payments/types";

interface Props {
  id: string;
  amount: number;
  currency: string;
  description: string;
  operationTitle: string;
  clientName: string;
  expiresAt: string;
  user: { displayName: string };
  config: ClientConfig;
}

const SECURE_INPUT_MESSAGE = "navwebmcp:secure-input";

function left(expiresAt: string, now: number): string {
  const s = Math.max(0, Math.round((Date.parse(expiresAt) - now) / 1000));
  return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
}

function money(amount: number, currency: string) {
  try { return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(amount); } catch { return `${amount.toFixed(2)} ${currency}`; }
}

/** Tell the opener (a popup from the in-page agent) how it ended. Same origin only. */
function notifyOpener(status: "completed" | "cancelled") {
  try { window.opener?.postMessage({ type: SECURE_INPUT_MESSAGE, status }, window.location.origin); } catch { /* no opener */ }
}

const GOOGLE_PAY = "https://google.com/pay";

function googlePayMethod(config: ClientConfig) {
  return {
    supportedMethods: GOOGLE_PAY,
    data: {
      environment: config.environment,
      apiVersion: 2,
      apiVersionMinor: 0,
      merchantInfo: { merchantName: config.merchantName },
      allowedPaymentMethods: [{
        type: "CARD",
        parameters: { allowedAuthMethods: ["PAN_ONLY", "CRYPTOGRAM_3DS"], allowedCardNetworks: ["VISA", "MASTERCARD", "AMEX", "DISCOVER"] },
        // The simulated gateway: Google's documented test values.
        tokenizationSpecification: { type: "PAYMENT_GATEWAY", parameters: { gateway: "example", gatewayMerchantId: "exampleGatewayMerchantId" } },
      }],
    },
  };
}

declare global {
  interface Window {
    Stripe?: (key: string) => {
      elements: (o: object) => { create: (t: string, o?: object) => { mount: (el: HTMLElement) => void; destroy: () => void }; submit: () => Promise<{ error?: { message?: string } }> };
      createPaymentMethod: (o: object) => Promise<{ paymentMethod?: { id: string }; error?: { message?: string } }>;
    };
  }
}

export function SecurePaymentCard({ id, amount, currency, description, operationTitle, clientName, expiresAt, user, config }: Props) {
  // Null until mounted: the countdown is client-only (no hydration mismatch).
  const [now, setNow] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  type Outcome = { status: "succeeded" | "failed"; result?: { paymentId?: string }; error?: { message: string } };
  const [done, setDone] = useState<null | { status: "completed"; brand: string; last4: string; outcome?: Outcome } | { status: "cancelled" }>(null);
  const [error, setError] = useState<string | null>(null);
  const [walletReady, setWalletReady] = useState(false);
  const [card, setCard] = useState({ number: "", exp: "", cvc: "", name: user.displayName });
  const stripeMount = useRef<HTMLDivElement>(null);
  const stripeRef = useRef<{ stripe: ReturnType<NonNullable<Window["Stripe"]>>; elements: ReturnType<ReturnType<NonNullable<Window["Stripe"]>>["elements"]> } | null>(null);

  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const expired = now !== null && Date.parse(expiresAt) <= now;

  // Google Pay through the Payment Request API (simulated gateway).
  useEffect(() => {
    if (config.gateway !== "simulated" || typeof window === "undefined" || !("PaymentRequest" in window)) return;
    try {
      const pr = new PaymentRequest([googlePayMethod(config)], { total: { label: description, amount: { currency, value: amount.toFixed(2) } } });
      pr.canMakePayment().then(setWalletReady, () => setWalletReady(false));
    } catch { setWalletReady(false); }
  }, [config, amount, currency, description]);

  // Stripe's Payment Element (cards + wallets).
  useEffect(() => {
    if (config.gateway !== "stripe" || !config.publishableKey) return;
    let cancelled = false;
    let element: { destroy: () => void } | undefined;
    const start = () => {
      if (cancelled || !window.Stripe || !stripeMount.current) return;
      const stripe = window.Stripe(config.publishableKey!);
      const minor = ["jpy", "krw"].includes(currency.toLowerCase()) ? Math.round(amount) : Math.round(amount * 100);
      const elements = stripe.elements({ mode: "payment", amount: minor, currency: currency.toLowerCase(), paymentMethodCreation: "manual" });
      const pe = elements.create("payment", { wallets: { googlePay: "auto", applePay: "auto" } });
      pe.mount(stripeMount.current);
      element = pe;
      stripeRef.current = { stripe, elements };
    };
    if (window.Stripe) start();
    else {
      const s = document.createElement("script");
      s.src = "https://js.stripe.com/v3/";
      s.onload = start;
      s.onerror = () => setError("Couldn't load the payment form. Check your connection and reload.");
      document.head.appendChild(s);
    }
    return () => { cancelled = true; element?.destroy(); };
  }, [config, amount, currency]);

  async function send(body: object) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/secure-input/${id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(out.message ?? "Couldn't take the payment details.");
        return;
      }
      if (out.status === "cancelled") {
        setDone({ status: "cancelled" });
        notifyOpener("cancelled");
      } else {
        setDone({ status: "completed", brand: out.brand, last4: out.last4, ...(out.outcome && { outcome: out.outcome }) });
        notifyOpener("completed");
      }
      // Nothing of the card stays in the page.
      setCard({ number: "", exp: "", cvc: "", name: "" });
    } catch {
      setError("Couldn't reach the server.");
    } finally {
      setBusy(false);
    }
  }

  function submitCard(e: React.FormEvent) {
    e.preventDefault();
    const m = /^\s*(\d{1,2})\s*\/\s*(\d{2}|\d{4})\s*$/.exec(card.exp);
    if (!m) return setError("Enter the expiry as MM/YY.");
    const year = m[2].length === 2 ? 2000 + Number(m[2]) : Number(m[2]);
    void send({ card: { number: card.number, expMonth: Number(m[1]), expYear: year, cvc: card.cvc, ...(card.name && { name: card.name }) } });
  }

  async function payWithGoogle() {
    setError(null);
    try {
      const pr = new PaymentRequest([googlePayMethod(config)], { total: { label: description, amount: { currency, value: amount.toFixed(2) } } });
      const res = await pr.show();
      const d = res.details as { paymentMethodData?: { tokenizationData?: { token?: string }; info?: { cardNetwork?: string; cardDetails?: string } } };
      await res.complete("success");
      const token = d.paymentMethodData?.tokenizationData?.token;
      if (!token) return setError("Google Pay didn't return a payment.");
      void send({ wallet: { wallet: "google_pay", token, brand: d.paymentMethodData?.info?.cardNetwork?.toLowerCase(), last4: d.paymentMethodData?.info?.cardDetails } });
    } catch (err) {
      if ((err as Error)?.name !== "AbortError") setError("Google Pay couldn't complete the payment.");
    }
  }

  async function submitStripe(e: React.FormEvent) {
    e.preventDefault();
    const s = stripeRef.current;
    if (!s) return;
    setBusy(true);
    setError(null);
    const submitted = await s.elements.submit();
    if (submitted.error) { setBusy(false); return setError(submitted.error.message ?? "Check the payment details."); }
    const { paymentMethod, error: err } = await s.stripe.createPaymentMethod({ elements: s.elements });
    setBusy(false);
    if (err || !paymentMethod) return setError(err?.message ?? "Stripe couldn't take the payment details.");
    void send({ stripePaymentMethod: paymentMethod.id });
  }

  const label = { fontSize: 12, fontWeight: 600, color: "var(--nav-muted)", display: "block", marginBottom: 4 } as const;
  const input = { width: "100%" } as const;

  return (
    <div className="card" style={{ width: 480, padding: 32 }} data-testid="pay-card">
      <p style={{ fontSize: 12, fontWeight: 600, letterSpacing: ".04em", textTransform: "uppercase", color: "var(--nav-muted)", marginBottom: 6 }}>
        Secure payment
      </p>
      <h1 style={{ fontSize: 20, fontWeight: 700, marginBottom: 10 }}>{operationTitle}</h1>
      <p style={{ fontSize: 14, marginBottom: 14 }}>
        <strong>{clientName}</strong> asked you ({user.displayName}) to pay:
      </p>
      <div
        data-testid="pay-summary"
        style={{ fontSize: 15, padding: "12px 14px", borderRadius: "var(--nav-radius-md)", background: "var(--nav-surface-2)", border: "1px solid var(--nav-border)", marginBottom: 14, display: "flex", justifyContent: "space-between", gap: 12 }}
      >
        <span>{description}</span>
        <strong data-testid="pay-amount">{money(amount, currency)}</strong>
      </div>
      <p style={{ fontSize: 12, color: "var(--nav-muted)", marginBottom: 16 }}>
        🔒 Your card details go to this site only. The agent and the chat never see them; the agent learns only that you paid, and the last 4 digits.
        {done === null && !expired && now !== null && <> Expires in {left(expiresAt, now)}.</>}
      </p>

      {done?.status === "completed" && done.outcome?.status === "failed" ? (
        <p role="alert" data-testid="pay-failed" style={{ fontSize: 14, padding: "10px 12px", borderRadius: "var(--nav-radius-sm)", background: "var(--nav-danger-bg)", color: "var(--nav-danger-text)" }}>
          The payment didn&apos;t go through: {done.outcome.error?.message ?? "it failed"}. Nothing was charged. The agent has been told; ask it to try again.
        </p>
      ) : done?.status === "completed" && (
        <p role="status" data-testid="pay-done" style={{ fontSize: 14, padding: "10px 12px", borderRadius: "var(--nav-radius-sm)", background: "var(--nav-ok-bg)", color: "var(--nav-ok-text)" }}>
          {done.outcome?.status === "succeeded"
            ? <>Paid with {done.brand} •••• {done.last4}{done.outcome.result?.paymentId ? ` (${done.outcome.result.paymentId})` : ""}. The agent has been told: you can close this page.</>
            : <>Received ({done.brand} •••• {done.last4}). Go back to the chat: the agent will finish the payment.</>}
        </p>
      )}
      {done?.status === "cancelled" && (
        <p role="status" style={{ fontSize: 14, padding: "10px 12px", borderRadius: "var(--nav-radius-sm)", background: "var(--nav-surface-2)", color: "var(--nav-text)" }}>
          Cancelled. Nothing was charged.
        </p>
      )}
      {expired && done === null && <p style={{ fontSize: 14 }}>This payment page has expired. Ask the agent to try again.</p>}
      {error && (
        <p role="alert" data-testid="pay-error" style={{ fontSize: 13, padding: "10px 12px", borderRadius: "var(--nav-radius-sm)", background: "var(--nav-danger-bg)", color: "var(--nav-danger-text)", marginBottom: 12 }}>
          {error}
        </p>
      )}

      {done === null && !expired && config.gateway === "unavailable" && (
        <p role="alert" style={{ fontSize: 14 }}>Payments aren&apos;t set up on this server. Nothing was charged.</p>
      )}
      {done === null && !expired && config.gateway === "simulated" && (
        <>
          {walletReady && (
            <>
              <button type="button" className="btn btn-primary" style={{ width: "100%", marginBottom: 12 }} disabled={busy} onClick={() => void payWithGoogle()} data-testid="pay-google">
                Pay with Google Pay
              </button>
              <p style={{ textAlign: "center", fontSize: 12, color: "var(--nav-muted)", marginBottom: 12 }}>or pay by card</p>
            </>
          )}
          <form onSubmit={submitCard} autoComplete="on" data-testid="pay-form">
            <div style={{ marginBottom: 10 }}>
              <label style={label} htmlFor="cc-name">Name on card</label>
              <input id="cc-name" style={input} autoComplete="cc-name" value={card.name} onChange={(e) => setCard({ ...card, name: e.target.value })} maxLength={100} />
            </div>
            <div style={{ marginBottom: 10 }}>
              <label style={label} htmlFor="cc-number">Card number</label>
              <input id="cc-number" style={input} inputMode="numeric" autoComplete="cc-number" placeholder="4242 4242 4242 4242" value={card.number}
                onChange={(e) => setCard({ ...card, number: e.target.value.replace(/[^\d ]/g, "").slice(0, 23) })} required />
            </div>
            <div style={{ display: "flex", gap: 10, marginBottom: 16 }}>
              <div style={{ flex: 1 }}>
                <label style={label} htmlFor="cc-exp">Expiry (MM/YY)</label>
                <input id="cc-exp" style={input} inputMode="numeric" autoComplete="cc-exp" placeholder="12/30" value={card.exp} onChange={(e) => setCard({ ...card, exp: e.target.value.slice(0, 7) })} required />
              </div>
              <div style={{ flex: 1 }}>
                <label style={label} htmlFor="cc-csc">Security code</label>
                <input id="cc-csc" style={input} inputMode="numeric" autoComplete="cc-csc" type="password" placeholder="123" value={card.cvc}
                  onChange={(e) => setCard({ ...card, cvc: e.target.value.replace(/\D/g, "").slice(0, 4) })} required />
              </div>
            </div>
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
              <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => void send({ cancel: true })} data-testid="pay-cancel">Cancel</button>
              <button type="submit" className="btn btn-primary" disabled={busy} data-testid="pay-submit">Pay {money(amount, currency)}</button>
            </div>
            <p style={{ fontSize: 11, color: "var(--nav-muted)", marginTop: 12 }}>
              Test mode: 4242 4242 4242 4242 succeeds, 4000 0000 0000 0002 is declined. Any future expiry and any 3 digits.
            </p>
          </form>
        </>
      )}

      {done === null && !expired && config.gateway === "stripe" && (
        <form onSubmit={submitStripe} data-testid="pay-stripe-form">
          <div ref={stripeMount} style={{ marginBottom: 16 }} />
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
            <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => void send({ cancel: true })}>Cancel</button>
            <button type="submit" className="btn btn-primary" disabled={busy}>Pay {money(amount, currency)}</button>
          </div>
        </form>
      )}
    </div>
  );
}
