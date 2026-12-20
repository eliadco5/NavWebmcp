// Endpoint verification (NavWebMcp 3.4.0): before anything is delivered to a
// callback URL, the endpoint must prove it wants deliveries by echoing a
// single-use challenge, signed with the subscription's secret. Cached per
// (principal, url) for a day, so varying arguments can't multiply the POSTs
// at a victim. Implements mcp-handler's ExperimentalMcpWebhookDelivery shape.
import crypto from "node:crypto";
import { backend, VERIFIED_MS, type SubscriptionKey, type WebhookFailure } from "./store";
import { newWebhookId, postSigned, POST_TIMEOUT_MS } from "./sign";

/** How long the endpoint has to answer the challenge; the lease outlasts it. */
const VERIFY_TIMEOUT_MS = POST_TIMEOUT_MS;

export type VerifyResult = { verified: true } | { verified: false; reason: WebhookFailure };

function sameString(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export async function verifyEndpoint(target: SubscriptionKey & { secret: string }): Promise<VerifyResult> {
  const b = await backend();
  if (await b.verified(target.principal, target.url)) return { verified: true };
  // At most one verification in flight per (principal, url), a little rate limit too.
  const leaseKey = `verify:${crypto.createHash("sha256").update(`${target.principal}\n${target.url}`).digest("hex").slice(0, 24)}`;
  // Longer than the POST's own timeout, so a second subscribe can't take the lease
  // (and send another challenge) while this verification is still running.
  const lease = await b.lease(leaseKey, VERIFY_TIMEOUT_MS + 3000);
  if (!lease) return { verified: false, reason: "challenge_failed" };
  try {
    const challenge = crypto.randomBytes(24).toString("base64url");
    const out = await postSigned({
      url: target.url, secrets: [target.secret], webhookId: newWebhookId("verification"), subscriptionId: target.id,
      body: JSON.stringify({ type: "verification", challenge }),
      timeoutMs: VERIFY_TIMEOUT_MS,
    });
    if (!out.ok) return { verified: false, reason: out.reason };
    let echoed: unknown;
    try { echoed = (JSON.parse(out.body) as { challenge?: unknown }).challenge; } catch { echoed = undefined; }
    if (typeof echoed !== "string" || !sameString(echoed, challenge)) return { verified: false, reason: "challenge_failed" };
    await b.markVerified(target.principal, target.url, VERIFIED_MS);
    return { verified: true };
  } finally {
    await b.release(leaseKey, lease);
  }
}
