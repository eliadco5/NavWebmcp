// events/subscribe and events/unsubscribe (NavWebMcp 3.4.0, MCP Events webhook
// delivery). Transport-free: lib/adapters/mcp-events.ts registers them.
//
// Subscribe, in the spec's order: validate (event, arguments, https URL,
// whsec_ secret), reserve the key (the per-principal limit), verify the
// endpoint (a signed challenge it must echo), then persist the grant. The
// subscription key is (principal, url, name, arguments); its id is derived from
// it and never accepted as input. Subscribing again with the same key refreshes
// the TTL and the secret without moving delivery back.
import { z } from "zod";
import { eventLog, eventsRetentionMs, issueDetails } from "@navwebmcp/server";
import { checkUrl, GuardedFetchError } from "@/lib/net/guarded-fetch";
import { argsHash, checkSubscription, EventsError, EVENTS_ERRORS, openCursor, type Viewer } from "../poll";
import { prepare, release, remove, StaleOperationError, SubscriptionLimitError, subscriptionId, upsert, getSubscription, type SubscriberInfo } from "./store";
import { secretBytes } from "./sign";
import { verifyEndpoint } from "./verify";
import { WEBHOOK_CURSOR_CLIENT, drainSubscription, watermarkCursor } from "./deliver";
import { inBackground } from "./background";

/** TTL bounds (ms): the spec's guidance, and the experimental helper's defaults. */
export const TTL = { minMs: 60_000, defaultMs: 3_600_000, maxMs: 86_400_000 };

const Delivery = z.object({ mode: z.string(), url: z.string().max(2048), secret: z.string().max(200).optional() }).passthrough();

const SubscribeParams = z.object({
  name: z.string().min(1).max(128),
  arguments: z.record(z.string(), z.unknown()).optional(),
  delivery: Delivery,
  cursor: z.string().max(2048).nullable().optional(),
  maxAgeMs: z.number().int().min(0).optional(),
  ttlMs: z.number().int().min(0).nullable().optional(),
}).passthrough();

const UnsubscribeParams = z.object({
  name: z.string().min(1).max(128),
  arguments: z.record(z.string(), z.unknown()).optional(),
  delivery: z.object({ url: z.string().max(2048) }).passthrough(),
}).passthrough();

/** The principal of a subscription: the authenticated user, not the agent client. */
export const principalOf = (viewer: Pick<Viewer, "userId">) => `user:${viewer.userId}`;

/** A TTL suggestion → the grant (ms). Never "no expiry": always finite here. */
export function grantTtl(suggested: number | null | undefined): number {
  if (suggested === undefined) return TTL.defaultMs;
  if (suggested === null) return TTL.maxMs;
  return Math.min(TTL.maxMs, Math.max(TTL.minMs, suggested));
}

function invalid(message: string, data: Record<string, unknown> = {}): EventsError {
  return new EventsError(EVENTS_ERRORS.InvalidParams, message, data);
}

/** The callback URL, checked statically (https, no credentials, no private literal address). */
export function callbackUrl(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw invalid("delivery.url is not a URL.", { field: "delivery.url" }); }
  try { checkUrl(url); } catch (err) {
    if (err instanceof GuardedFetchError) throw invalid(`delivery.url: ${err.message}`, { field: "delivery.url" });
    throw err;
  }
  url.hash = "";
  return url.toString();
}

/** Where delivery starts: now, or the client's cursor (bounded by retention and maxAgeMs). */
export async function startOf(name: string, args: Record<string, unknown>, viewer: Viewer, cursor: string | null | undefined, maxAgeMs: number | undefined, now: number) {
  if (cursor === null || cursor === undefined) return { pos: await eventLog().head(name), t: now, truncated: false };
  const opened = await openCursor(cursor, { n: name, u: viewer.userId, c: WEBHOOK_CURSOR_CLIENT, h: await argsHash(args) });
  let floor = now - eventsRetentionMs();
  if (maxAgeMs !== undefined) floor = Math.max(floor, now - maxAgeMs);
  if (opened.t < floor) return { pos: `${floor}-0`, t: floor, truncated: true };
  return { pos: opened.p, t: opened.t, truncated: false };
}

export interface SubscribeResult {
  resultType: "complete";
  id: string;
  refreshBefore: string;
  cursor: string;
  truncated: boolean;
  deliveryStatus?: Record<string, unknown>;
}

export async function subscribe(raw: unknown, viewer: Viewer, subscriber: Omit<SubscriberInfo, "userId" | "role" | "clientId" | "scope">, now = Date.now()): Promise<SubscribeResult> {
  const p = SubscribeParams.safeParse(raw ?? {});
  if (!p.success) throw invalid("Invalid events/subscribe params.", { details: issueDetails(p.error.issues, []) });
  const params = p.data;
  if (params.delivery.mode !== "webhook") {
    throw new EventsError(EVENTS_ERRORS.Unsupported, "events/subscribe is for webhook delivery; use events/poll.", { feature: "deliveryMode", value: params.delivery.mode });
  }
  const url = callbackUrl(params.delivery.url);
  const secret = params.delivery.secret;
  if (!secretBytes(secret)) throw invalid("delivery.secret must be whsec_ followed by the base64 of 24 to 64 random bytes.", { field: "delivery.secret" });
  const { args } = checkSubscription(params.name, params.arguments, viewer);
  const principal = principalOf(viewer);
  const key = { id: subscriptionId(principal, url, params.name, args), principal, name: params.name, arguments: args, url };

  let op: string;
  try { op = await prepare(key); } catch (err) {
    if (err instanceof SubscriptionLimitError) throw new EventsError(EVENTS_ERRORS.ResourceExhausted, err.message, { limit: "subscriptions", max: err.max });
    throw err;
  }
  const verified = await verifyEndpoint({ ...key, secret: secret! });
  if (!verified.verified) {
    throw new EventsError(EVENTS_ERRORS.CallbackEndpointError, "The callback endpoint failed verification.", { reason: verified.reason });
  }
  const start = await startOf(params.name, args, viewer, params.cursor, params.maxAgeMs, now);
  // 3.12.3 (security P8): the grant never outlives the token that asked for it;
  // refreshing with a newer token extends it.
  const refreshBefore = Math.min(now + grantTtl(params.ttlMs), viewer.tokenExp ?? Infinity);
  let out;
  let start;
  try {
    const verified = await verifyEndpoint({ ...key, secret: secret! });
    if (!verified.verified) {
      throw new EventsError(EVENTS_ERRORS.CallbackEndpointError, "The callback endpoint failed verification.", { reason: verified.reason });
    }
    start = await startOf(params.name, args, viewer, params.cursor, params.maxAgeMs, now);
    const refreshBefore = now + grantTtl(params.ttlMs);
    out = await upsert({
      ...key,
      subscriber: {
        userId: viewer.userId, role: viewer.role, clientId: viewer.clientId, ...(viewer.scope && { scope: viewer.scope }),
        ...(viewer.tokenExp !== undefined && { tokenExp: viewer.tokenExp }), ...subscriber,
      },
      secret: secret!, refreshBefore, start,
    }, op);
  } catch (err) {
    // The attempt is over: give back its slot in the limit (only this attempt's reservation).
    await release(key, op).catch(() => undefined);
    if (err instanceof StaleOperationError) throw new EventsError(EVENTS_ERRORS.InvalidParams, "Another subscribe for this subscription superseded this one; retry.", { reason: "superseded" });
    throw err;
  }
  // A replay, or events that arrived meanwhile: deliver after the response.
  inBackground(() => drainSubscription(key.id));
  const rec = out.record;
  return {
    resultType: "complete",
    id: rec.id,
    refreshBefore: new Date(rec.refreshBefore).toISOString(),
    cursor: await watermarkCursor(rec),
    truncated: out.created ? start.truncated : false,
    ...(out.created ? {} : { deliveryStatus: { ...rec.status } }),
  };
}

export async function unsubscribe(raw: unknown, viewer: Viewer): Promise<Record<string, never>> {
  const p = UnsubscribeParams.safeParse(raw ?? {});
  if (!p.success) throw invalid("Invalid events/unsubscribe params.", { details: issueDetails(p.error.issues, []) });
  const params = p.data;
  const url = callbackUrl(params.delivery.url);
  // The same canonical arguments the subscribe stored (defaults applied, unknown keys refused).
  const { args } = checkSubscription(params.name, params.arguments, viewer);
  const id = subscriptionId(principalOf(viewer), url, params.name, args);
  if (!(await remove(id))) {
    throw new EventsError(EVENTS_ERRORS.NotFound, "No webhook subscription with this name, arguments and URL.", { kind: "subscription" });
  }
  return {};
}

export { getSubscription };
