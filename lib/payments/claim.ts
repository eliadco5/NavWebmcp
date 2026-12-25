// One payment per bill at a time (NavWebMcp 3.12.1, security P6). Client-safe:
// payBill is in the browser's registry too, so the cross-instance store (Redis,
// through lib/one-use) is installed by the server entry point
// (lib/payments/claim-server.ts, imported by lib/operations/server). Without
// it, claims are per process: enough for one instance and for tests.

export interface PaymentClaims {
  /** True the first time `id` is claimed (for `ttlMs`), on any instance. */
  claim(id: string, ttlMs: number): Promise<boolean>;
  /** Give the claim back: the payment definitely didn't happen, or is recorded. */
  release(id: string): Promise<void>;
}

declare global {
  // eslint-disable-next-line no-var
  var __paymentClaims: PaymentClaims | undefined;
  // eslint-disable-next-line no-var
  var __paymentClaimsMemory: Map<string, number> | undefined;
}

const memory: PaymentClaims = {
  async claim(id, ttlMs) {
    const m = (globalThis.__paymentClaimsMemory ??= new Map());
    const now = Date.now();
    for (const [k, exp] of m) if (exp <= now) m.delete(k);
    if (m.has(id)) return false;
    m.set(id, now + ttlMs);
    return true;
  },
  async release(id) {
    globalThis.__paymentClaimsMemory?.delete(id);
  },
};

export function installPaymentClaims(c: PaymentClaims): void {
  globalThis.__paymentClaims = c;
}

export const paymentClaims = (): PaymentClaims => globalThis.__paymentClaims ?? memory;
