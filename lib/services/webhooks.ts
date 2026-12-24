// A service's webhook (NavWebMcp 3.10.0). Server-only.
//
// When a service's request for a confirmed write is decided by its owner on
// the site, the outcome (the write ran and how it ended, or it was declined)
// is announced like any action (ports/deferred.ts announceAction). This module
// observes those announcements and, for a service that registered a webhook
// when its token was minted, POSTs the same `action.completed` payload there,
// signed the Standard Webhooks way with a per-service `whsec_` secret (the
// same signing as events by webhook, lib/events/webhooks/sign.ts). Delivery
// is best effort, in the background, retried up to 3 times; the outcome stays
// on the record either way, for GET /api/service/actions/<id>.
import crypto from "node:crypto";
import { actionEventData, installActionObserver, type ActionObserver } from "@navwebmcp/server";
import { getRecord, putRecord } from "@/lib/management/records";
import { checkUrl, GuardedFetchError } from "@/lib/net/guarded-fetch";
import { newWebhookId, postSigned } from "@/lib/events/webhooks/sign";
import { inBackground } from "@/lib/events/webhooks/background";

export interface ServiceWebhook {
  url: string;
  secret: string;
  createdAt: string;
  by: string;
}

type Stored = ServiceWebhook | { removed: true; at: string; by: string };

/** The webhook URL, checked statically (https, no credentials, no private literal
 *  address), or why it is refused. */
export function webhookUrlProblem(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 2048) return "webhook.url: a URL.";
  let url: URL;
  try { url = new URL(raw); } catch { return "webhook.url: not a URL."; }
  try { checkUrl(url); } catch (err) {
    if (err instanceof GuardedFetchError) return `webhook.url: ${err.message}`;
    throw err;
  }
  return null;
}

/** Register (or replace) a service's webhook. Returns the new secret, shown once. */
export async function setServiceWebhook(id: string, url: string, by: string): Promise<string> {
  const secret = `whsec_${crypto.randomBytes(32).toString("base64")}`;
  const u = new URL(url);
  u.hash = "";
  await putRecord<Stored>("serviceWebhooks", id, { url: u.toString(), secret, createdAt: new Date().toISOString(), by });
  return secret;
}

export async function removeServiceWebhook(id: string, by: string): Promise<void> {
  await putRecord<Stored>("serviceWebhooks", id, { removed: true, at: new Date().toISOString(), by });
}

export async function serviceWebhook(id: string): Promise<ServiceWebhook | null> {
  const rec = await getRecord<Stored>("serviceWebhooks", id);
  return rec && !("removed" in rec) ? rec : null;
}

/** Waits between attempts: the first try, then 1 s, 5 s, 30 s. */
export const RETRY_DELAYS_MS = [0, 1000, 5000, 30_000];

declare global {
  // eslint-disable-next-line no-var
  var __serviceWebhookSleep: ((ms: number) => Promise<void>) | undefined; // tests skip the waits
}
const sleep = (ms: number) => (globalThis.__serviceWebhookSleep ?? ((t) => new Promise((r) => setTimeout(r, t))))(ms);

/** One delivery with its retries. Resolves to how it ended; never throws. */
export async function deliverToService(serviceId: string, hook: ServiceWebhook, body: string): Promise<"delivered" | "failed"> {
  const webhookId = newWebhookId();
  for (const wait of RETRY_DELAYS_MS) {
    if (wait) await sleep(wait);
    const r = await postSigned({ url: hook.url, secrets: [hook.secret], webhookId, subscriptionId: `service:${serviceId}`, body });
    if (r.ok) return "delivered";
    if (!r.retryable) break;
  }
  console.warn(`[service-webhooks] could not deliver ${webhookId} to service '${serviceId}'`);
  return "failed";
}

const SERVICE_PREFIX = "service:";

const observer: ActionObserver = async (a, o) => {
  if (!a.userId.startsWith(SERVICE_PREFIX)) return;
  const serviceId = a.userId.slice(SERVICE_PREFIX.length);
  const hook = await serviceWebhook(serviceId);
  if (!hook) return;
  const body = JSON.stringify({ type: "action.completed", timestamp: o.at, data: actionEventData(a, o) });
  inBackground(() => deliverToService(serviceId, hook, body));
};

// Importing this module (from a server entry point) turns delivery on.
installActionObserver(observer);
