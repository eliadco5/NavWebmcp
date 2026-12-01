// What an operation costs in credits (NavWebMcp credits), as published in
// explore, search, describe_tool, getCapabilities and MCP tools/list. The
// metering itself (admission, ledgers, backpressure) is the host's, behind
// the credits port (ports/credits.ts).

import type { Operation } from "./types.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyOp = Operation<any, any>;

/** Fixed per-request overhead, paid once per top-level call. */
export const REQUEST_COST = 1;

/** Base weight of one operation: read 1, write 2, unless the op declares its own. */
export function weightOf(op: AnyOp | undefined): number {
  if (!op) return 1; // unknown names still cost something
  if (op.credits?.weight !== undefined) return op.credits.weight;
  return op.permission === "write" ? 2 : 1;
}

/** Size of a value as JSON, in characters. */
export function bytesOf(value: unknown): number {
  try {
    return JSON.stringify(value ?? null).length;
  } catch {
    return 0;
  }
}

/**
 * The credit cost an agent sees for an operation: what one call costs on its
 * own, before size and run time. For a dispatching op (invoke) it's only the
 * per-request cost; the operations it runs add their own costs on top.
 */
export function creditCost(op: AnyOp): number {
  return op.dispatchesOps ? REQUEST_COST : REQUEST_COST + weightOf(op);
}

/** How the cost is described wherever it's published. */
export const CREDIT_COST_DESCRIPTION =
  "Credits one call costs on its own (1 per request + the operation's weight). Large arguments or results " +
  "and each full second of run time add more. Inside one invoke batch, the per-request 1 is paid once for " +
  "the whole batch. For invoke itself: 1 plus the costs of the operations it runs, without their per-request 1.";
