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
import { serviceRevokedAt } from "@/lib/management/service-tokens";
import { checkUrl, GuardedFetchError } from "@/lib/net/guarded-fetch";
import { newWebhookId, postSigned } from "@/lib/events/webhooks/sign";
import { openSecret, sealSecret } from "@/lib/events/webhooks/store";
import { inBackground } from "@/lib/events/webhooks/background";

export interface ServiceWebhook {
  url: string;
  secret: string;
  createdAt: string;
  by: string;
}

/** 3.12.2 (security P7): as stored, the secret sealed (AES-GCM under a key
 *  derived from AUTH_SECRET, as event-subscription secrets), never in clear.
 *  A record from before has `secret` in clear: sealed on its first read. */
type StoredHook = Omit<ServiceWebhook, "secret"> & { sealed?: string; secret?: string };
type Stored = StoredHook | { removed: true; at: string; by: string };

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
  await putRecord<Stored>("serviceWebhooks", id, { url: u.toString(), sealed: sealSecret(secret), createdAt: new Date().toISOString(), by });
  return secret;
}

export async function removeServiceWebhook(id: string, by: string): Promise<void> {
  await putRecord<Stored>("serviceWebhooks", id, { removed: true, at: new Date().toISOString(), by });
}

export async function serviceWebhook(id: string): Promise<ServiceWebhook | null> {
  const rec = await getRecord<Stored>("serviceWebhooks", id);
  if (!rec || "removed" in rec) return null;
  const { sealed, secret: plain, ...rest } = rec;
  if (sealed) {
    try {
      return { ...rest, secret: openSecret(sealed) };
    } catch (err) {
      console.warn(`[service-webhooks] service '${id}': its secret can't be opened (AUTH_SECRET changed?); not delivering`, (err as Error)?.message ?? err);
      return null;
    }
  }
  if (!plain) return null;
  // Stored before 3.12.2: seal it now (the same secret, so deliveries still verify).
  await putRecord<Stored>("serviceWebhooks", id, { ...rest, sealed: sealSecret(plain) }).catch(() => undefined);
  return { ...rest, secret: plain };
}

/** 3.12.3 (security P8): what an admin sees of a service's webhook: whether one
 *  is active and where (origin and path: never the secret, never a query). */
export async function webhookSummary(id: string): Promise<{ active: boolean; url?: string }> {
  const rec = await getRecord<Stored>("serviceWebhooks", id);
  if (!rec || "removed" in rec) return { active: false };
  const u = new URL(rec.url);
  return { active: true, url: `${u.origin}${u.pathname}` };
}

/** 3.12.3: a registration or mint without a webhook drops the previous one,
 *  unless it says to keep it; delivery then goes only to what it gave. */
export async function applyWebhookChoice(id: string, given: { url: string } | undefined, keep: boolean, by: string): Promise<string | undefined> {
  if (given) return setServiceWebhook(id, given.url, by);
  const rec = await getRecord<Stored>("serviceWebhooks", id);
  if (!rec || "removed" in rec) return undefined;
  if (!keep) await removeServiceWebhook(id, by);
  // Kept by this registration: from now, so a revocation before it doesn't stop it.
  else await putRecord<Stored>("serviceWebhooks", id, { ...rec, createdAt: new Date().toISOString(), by });
  return undefined;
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
  // 3.12.3 (security P8): a webhook set before the service was last revoked
  // (or deleted) belongs to an earlier registration: nothing goes there.
  const revokedAt = await serviceRevokedAt(serviceId).catch(() => Infinity);
  if (revokedAt !== null && Date.parse(hook.createdAt) <= revokedAt) return;
  const body = JSON.stringify({ type: "action.completed", timestamp: o.at, data: actionEventData(a, o) });
  inBackground(() => deliverToService(serviceId, hook, body));
};

// Importing this module (from a server entry point) turns delivery on.
installActionObserver(observer);
