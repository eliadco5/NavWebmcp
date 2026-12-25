// Server confirmation tokens (NavWebMcp 2.6.0). Importing this module from a
// server entry point installs it for execute() via ./port.ts.
//
// The key is CONFIRMATION_SECRET, else AUTH_SECRET, so every instance signs and
// checks with the same one. "Used once" lives in Redis when configured (SET NX
// with the token's remaining lifetime), so two instances can't both accept the
// same token. Without Redis, the per-process map in ./port.ts is used. With
// REDIS_URL set and Redis down or late, a token is refused (3.12.2), not
// accepted on this instance's word alone.
import { getRedis } from "@/lib/shared-state/redis";
import { requireSecret } from "@/lib/secrets";
import { hmacSigner, importHmacKey, installApprovals, installConfirmation, installSecureInput, memoryConfirmationPort, type ConfirmationPort } from "@navwebmcp/server";
import { serverApprovalsPort } from "@/lib/approvals/store";
import { serverSecureInputPort } from "@/lib/secure-input/store";

export * from "@navwebmcp/server";

/** 3.11.1: in production without a key this throws, so no confirmation token
 *  or cursor is minted or accepted (lib/secrets.ts). */
function secret(): string {
  return requireSecret("confirmation");
}

function redisKey(nonce: string): string {
  return `webmcp:confirm:${process.env.VERCEL_ENV ?? "dev"}:${nonce}`;
}

function redisTimeoutMs(): number {
  const n = Number(process.env.CONFIRMATION_REDIS_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 500;
}

function timed<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`redis took over ${redisTimeoutMs()} ms`)), redisTimeoutMs());
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

let signer: ((payload: string) => Promise<string>) | undefined;
let signerSecret: string | undefined;

export const serverConfirmationPort: ConfirmationPort = {
  async sign(payload) {
    // Re-derived if the secret changes (tests set it per case).
    const s = secret();
    if (!signer || signerSecret !== s) {
      signer = hmacSigner(importHmacKey(s));
      signerSecret = s;
    }
    return signer(payload);
  },
  async consumeOnce(nonce, ttlMs) {
    // 3.12.2 (security P7): this instance's own mark first, whatever Redis does,
    // so a nonce it accepted (or tried to) is never accepted here again.
    if (!(await memoryConfirmationPort.consumeOnce(nonce, ttlMs))) return false;
    if (!process.env.REDIS_URL) return true;
    // With REDIS_URL set, only Redis confirming the first use runs anything: a
    // store that is down, late or failing refuses (retryable), never "unused".
    // Not accepted: this instance's mark is given back, so a retry once Redis
    // answers is decided there (a SET that did land makes it "used").
    const unavailable = () => {
      (globalThis as { __confirmationUsed?: Map<string, number> }).__confirmationUsed?.delete(nonce);
      return "unavailable" as const;
    };
    const r = await getRedis().catch(() => null);
    if (!r) return unavailable();
    try {
      const set = await timed(r.set(redisKey(nonce), "1", { NX: true, PX: Math.max(1, Math.ceil(ttlMs)) }));
      return set === "OK";
    } catch (err) {
      console.warn("[confirmation] redis didn't confirm a first use: refusing", (err as Error)?.message ?? err);
      return unavailable();
    }
  },
};

installConfirmation(serverConfirmationPort);
// 3.6.0: approvals on this site's page, for the writes that need them.
installApprovals(serverApprovalsPort);
// 3.8.0: secure input (payments) on this site's page, never through the client.
installSecureInput(serverSecureInputPort);
