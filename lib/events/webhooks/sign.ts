// Standard Webhooks signing and the one POST every webhook body goes through
// (NavWebMcp 3.4.0). Server-only.
//
// signature = base64(HMAC-SHA256(secret, `${webhook-id}.${webhook-timestamp}.${body}`)),
// sent as "v1,<sig>", several space-separated during a secret rotation.
// `secret` is the base64-decoded bytes after "whsec_".
import crypto from "node:crypto";
import { GuardedFetchError, guardedRequest } from "@/lib/net/guarded-fetch";
import type { WebhookFailure } from "./store";

/** The decoded bytes of a whsec_ secret, or null unless it is whsec_ + base64 of 24–64 bytes. */
export function secretBytes(secret: unknown): Buffer | null {
  if (typeof secret !== "string" || !secret.startsWith("whsec_")) return null;
  const b64 = secret.slice(6);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  const bytes = Buffer.from(b64, "base64");
  if (bytes.toString("base64").replace(/=+$/, "") !== b64.replace(/=+$/, "")) return null;
  return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
}

export function signature(secret: string, webhookId: string, timestamp: number, body: string): string {
  const key = secretBytes(secret);
  if (!key) throw new Error("not a whsec_ secret");
  return "v1," + crypto.createHmac("sha256", key).update(`${webhookId}.${timestamp}.${body}`).digest("base64");
}

/** A Standard Webhooks message id: high-entropy, header-safe, never derived from eventId. */
export function newWebhookId(kind?: "verification" | "gap" | "terminated"): string {
  const r = crypto.randomBytes(18).toString("base64url");
  return kind ? `msg_${kind}_${r}` : `msg_${r}`;
}

export type PostOutcome =
  | { ok: true; body: string }
  | { ok: false; reason: WebhookFailure; retryable: boolean };

/** Bodies are kept at or under 256 KiB (the spec's delivery profile). */
export const MAX_BODY_BYTES = 256 * 1024;

/** How long one POST may take at most, unless the caller says less. */
export const POST_TIMEOUT_MS = 5000;

/** POST one signed body. Every secret signs (rotation); a fresh timestamp each time. */
export async function postSigned(opts: {
  url: string;
  secrets: string[];
  webhookId: string;
  subscriptionId: string;
  body: string;
  timeoutMs?: number;
}): Promise<PostOutcome> {
  const ts = Math.floor(Date.now() / 1000);
  const sig = opts.secrets.map((s) => signature(s, opts.webhookId, ts, opts.body)).join(" ");
  try {
    const res = await guardedRequest(new URL(opts.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-id": opts.webhookId,
        "webhook-timestamp": String(ts),
        "webhook-signature": sig,
        "x-mcp-subscription-id": opts.subscriptionId,
      },
      body: opts.body,
      timeoutMs: opts.timeoutMs ?? POST_TIMEOUT_MS,
      maxBytes: 16 * 1024,
    });
    if (res.status >= 200 && res.status < 300) return { ok: true, body: res.body };
    // 410: the receiver doesn't want this one; 413: too large. Neither is retried.
    if (res.status === 410 || res.status === 413) return { ok: false, reason: "http_4xx", retryable: false };
    return { ok: false, reason: res.status >= 500 ? "http_5xx" : "http_4xx", retryable: true };
  } catch (err) {
    if (err instanceof GuardedFetchError) {
      const reason: WebhookFailure = err.reason === "timeout" ? "timeout" : err.reason === "tls_error" ? "tls_error" : "connection_refused";
      return { ok: false, reason, retryable: err.reason !== "blocked" };
    }
    return { ok: false, reason: "connection_refused", retryable: true };
  }
}
