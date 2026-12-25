// The cross-instance payment claims (NavWebMcp 3.12.1): Redis SET NX through
// lib/one-use when configured. Server-only.
import { markOnce, releaseOnce } from "@/lib/one-use";
import { installPaymentClaims } from "./claim";

installPaymentClaims({
  claim: (id, ttlMs) => markOnce("payBill", id, ttlMs),
  release: (id) => releaseOnce("payBill", id),
});
