// The full registry, server side (NavWebMcp 3.9.0): every public operation
// (./index, which the browser bundles too) plus the internal ones, which never
// leave the server. Every server entry point that runs operations imports this
// module instead of ./index; tests/unit/internal-ops.test.ts checks that.
//
// Registering is by name and only once: a dev reload may re-evaluate ./index,
// which empties the registry first, and this module then runs again too.
import { getOpByName, registerOperations } from "@navwebmcp/server";
import { registry } from "./index";
import { getStoreStats } from "./getStoreStats";
// 3.11.4: bug reports' Redis store (lib/bugreports.ts), for the support.bugs ops.
import "@/lib/bugreport/server";
// 3.12.1: payBill's per-bill claim, across instances.
import "@/lib/payments/claim-server";

if (typeof window !== "undefined") {
  throw new Error("lib/operations/server is server-only: internal operations must not be bundled into the browser");
}

/** The internal operations, for other services through /api/service/call and
 *  for composites that declare them in `uses`. */
export const INTERNAL_OPERATIONS = [getStoreStats];

for (const op of INTERNAL_OPERATIONS) {
  if (!getOpByName().has(op.name)) registerOperations(op);
}

export { registry };
