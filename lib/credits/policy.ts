// Credit policy: who is metered how strictly, and what a call costs.
//
// Modeled on SMB2/3 credits (docs/credits.md): a request's charge grows with
// its size and with the number of operations it carries; the server decides
// how many credits to hand back on each response. On top of SMB we charge by
// operation type and by time spent running, so long calls cost more.
import { REQUEST_COST, bytesOf, missingAsks, missingOffers, weightOf, type Actor, type Operation } from "@navwebmcp/server";

// The published cost (creditCost) and its parts live in @navwebmcp/server.
export { REQUEST_COST, weightOf, bytesOf, creditCost, CREDIT_COST_DESCRIPTION } from "@navwebmcp/server";

export type ProfileName = "agent" | "human";

export interface Profile {
  initialWindow: number;
  minWindow: number;
  maxWindow: number;
  /** Trickle refill toward the window, credits per second (starvation guard). */
  refillPerSec: number;
  /** Bytes per credit, request and response. */
  sizeUnit: number;
  /** Run time is charged `timeRate` credits per started `timeUnitMs`. */
  timeUnitMs: number;
  timeRate: number;
  /** A call longer than this halves the window. */
  longCallMs: number;
  /** Backpressure: hold a call up to this long for refill before refusing. */
  maxHoldMs: number;
}

function envNum(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return process.env[name] !== undefined && Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Defaults, each overridable as CREDITS_<PROFILE>_<FIELD>, e.g. CREDITS_AGENT_MAX_WINDOW. */
const DEFAULTS: Record<ProfileName, Profile> = {
  // Sized for real agent sessions: a connect is a burst of explore/describe/
  // invoke calls, and a serverless cold start or a slow Redis can make one call
  // "long". The old 16 / 2 / 64 window, 2/s refill and 3 s threshold halved a
  // window to its floor of 2 on one slow call and kept agents there.
  agent: {
    initialWindow: 64,
    minWindow: 16,
    maxWindow: 256,
    refillPerSec: 8,
    sizeUnit: 4096,
    timeUnitMs: 1000,
    timeRate: 1,
    longCallMs: 8000,
    maxHoldMs: 1500,
  },
  human: {
    initialWindow: 128,
    minWindow: 32,
    maxWindow: 512,
    refillPerSec: 20,
    sizeUnit: 16384,
    timeUnitMs: 1000,
    timeRate: 0,
    longCallMs: 10_000,
    maxHoldMs: 1000,
  },
};

const ENV_FIELD: Record<keyof Profile, string> = {
  initialWindow: "INITIAL_WINDOW",
  minWindow: "MIN_WINDOW",
  maxWindow: "MAX_WINDOW",
  refillPerSec: "REFILL_PER_SEC",
  sizeUnit: "SIZE_UNIT",
  timeUnitMs: "TIME_UNIT_MS",
  timeRate: "TIME_RATE",
  longCallMs: "LONG_CALL_MS",
  maxHoldMs: "MAX_HOLD_MS",
};

export function profile(name: ProfileName): Profile {
  const base = DEFAULTS[name];
  const out = { ...base };
  for (const k of Object.keys(base) as (keyof Profile)[]) {
    out[k] = envNum(`CREDITS_${name.toUpperCase()}_${ENV_FIELD[k]}`, base[k]);
  }
  out.sizeUnit = Math.max(1, out.sizeUnit);
  out.timeUnitMs = Math.max(1, out.timeUnitMs);
  out.minWindow = Math.max(1, out.minWindow);
  out.maxWindow = Math.max(out.minWindow, out.maxWindow);
  out.initialWindow = Math.min(out.maxWindow, Math.max(out.minWindow, out.initialWindow));
  return out;
}

/** CREDITS_ENABLED=false turns metering off entirely (default: on). */
export function creditsEnabled(): boolean {
  return process.env.CREDITS_ENABLED !== "false";
}

export interface Principal {
  /** Ledger key: one per agent client, one per human user. */
  key: string;
  profile: ProfileName;
}

/** Who pays for a call. System actors (seed data, scripts) are never metered. */
export function principalOf(actor: Actor): Principal | null {
  if (actor.type === "system") return null;
  if (actor.type === "agent") return { key: `a:${actor.agent?.clientId ?? actor.userId}`, profile: "agent" };
  return { key: `h:${actor.userId}`, profile: "human" };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyOp = Operation<any, any>;

/**
 * The up-front charge for a call (SMB's CreditCharge): op weight plus size.
 * For a dispatching op (invoke) the weight is the sum of what it will run,
 * read from its args, so a 50-call batch can't pass for one call. `estimatedOps`
 * is what settle compares the actual nested count against.
 */
export function chargeFor(
  op: AnyOp | undefined,
  args: Record<string, unknown>,
  lookup: (name: string) => AnyOp | undefined,
  p: Profile,
  actor?: Pick<Actor, "type">
): { charge: number; weight: number; estimatedOps: number } {
  // 3.7.0: an offer round (an agent left out an optional field the server
  // offers) runs nothing either, like an asking round.
  const asking = (o: AnyOp | undefined, a: unknown) => missingAsks(o, a).length > 0 || missingOffers(o, a, actor).length > 0;
  let weight = weightOf(op);
  let estimatedOps = 0;
  // What a dispatching op (invoke) runs: each dispatched op, plus whatever a
  // composite among them runs itself. 3.11.3: a dispatching op among them is
  // counted the same way, so a nested batch costs at least the same calls sent flat.
  const dispatched = (a: Record<string, unknown>, depth: number): { weight: number; ops: number } => {
    const single = typeof a.name === "string" ? [{ name: a.name, args: a.args }] : [];
    const batch = Array.isArray(a.calls)
      ? (a.calls as unknown[]).map((c) => (c && typeof c === "object" ? (c as { name?: unknown; args?: unknown }) : {}))
      : [];
    const calls = [...single, ...batch].filter((c): c is { name: string; args?: unknown } => typeof c.name === "string");
    // A dryRun, or a call that leaves out a field the server asks for (3.3.0),
    // runs nothing underneath and pays read weight.
    const runsNothing = (c: { name: string; args?: unknown }) => isDryRun(c.args) || asking(lookup(c.name), c.args);
    let w = 0, ops = 0;
    for (const c of calls) {
      const o = lookup(c.name);
      if (o?.dispatchesOps && depth < 4 && c.args && typeof c.args === "object") {
        const inner = dispatched(c.args as Record<string, unknown>, depth + 1);
        w += Math.max(weightOf(o), inner.weight);
        ops += 1 + inner.ops;
        continue;
      }
      w += runsNothing(c) ? 1 : weightOf(o);
      ops += 1 + (runsNothing(c) ? 0 : o?.credits?.weight ?? 0);
    }
    return { weight: w, ops };
  };
  if (op?.dispatchesOps) {
    const d = dispatched(args, 0);
    estimatedOps = d.ops;
    weight = Math.max(weight, d.weight);
  } else if ((isDryRun(args) || asking(op, args)) && op?.permission === "write") {
    // dryRun (2.6.0), or the server asking for missing fields (3.3.0): nothing
    // runs but the checks and the operation's own reads, charged as a read.
    weight = 1;
  } else if (op?.credits?.weight !== undefined) {
    // A composite declares the number of operations it runs as its weight.
    estimatedOps = op.credits.weight;
  }
  // Like SMB's CreditCharge, a request that fits in one size unit pays no size
  // cost; every further unit costs one more. Every request also pays a fixed
  // REQUEST_COST, which is what makes one invoke batch cheaper than the same
  // calls sent one by one.
  const charge = REQUEST_COST + weight + Math.floor(bytesOf(args) / p.sizeUnit);
  return { charge, weight, estimatedOps };
}

function isDryRun(args: unknown): boolean {
  return !!args && typeof args === "object" && (args as { dryRun?: unknown }).dryRun === true;
}

/** Cost found only after the call ran: response size, run time, unplanned nested ops. */
export function extraFor(
  outcome: { durationMs: number; responseBytes: number; nestedOps: number },
  estimatedOps: number,
  weight: number,
  p: Profile
): { extra: number; sizeCost: number; timeCost: number; opsCost: number } {
  const sizeCost = Math.floor(outcome.responseBytes / p.sizeUnit);
  const timeCost = Math.floor(outcome.durationMs / p.timeUnitMs) * p.timeRate;
  // Nested ops nobody declared up front (a composite inside a batch, say) cost
  // one each beyond the estimate; the declared ones are already in `weight`.
  const opsCost = Math.max(0, outcome.nestedOps - Math.max(estimatedOps, weight));
  return { extra: sizeCost + timeCost + opsCost, sizeCost, timeCost, opsCost };
}
