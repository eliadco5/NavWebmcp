// The cross-instance payment claims (NavWebMcp 3.12.1): Redis SET NX through
// lib/one-use when configured. Server-only.
import { markOnce, releaseOnce } from "@/lib/one-use";
import { installPaymentClaims } from "./claim";

installPaymentClaims({
  // Strict: with REDIS_URL set, no confirmed shared SET NX means no payment.
  claim: (id, ttlMs) => markOnce("payBill", id, ttlMs, Date.now(), { strict: true }),
  release: (id) => releaseOnce("payBill", id),
});
