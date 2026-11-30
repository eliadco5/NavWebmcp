import { createHmac, timingSafeEqual } from "node:crypto";

/** The capability the submit hands back: it lets that browser upload
 *  attachments to, and finalize, the one report it just created. */
export interface UploadTokens {
  sign(reportId: string): string;
  verify(token: string, reportId: string): boolean;
}

/** HMAC-SHA256 upload tokens, valid for `ttlMs` (default 10 minutes).
 *  `secret` should be at least 32 random bytes, the same on every instance. */
export function hmacUploadTokens(secret: string, opts: { ttlMs?: number; now?: () => number } = {}): UploadTokens {
  if (!secret) throw new Error("hmacUploadTokens needs a secret.");
  const ttl = opts.ttlMs ?? 10 * 60 * 1000;
  const now = opts.now ?? Date.now;
  const mac = (payload: string) => createHmac("sha256", secret).update(`bugreport-upload:${payload}`).digest("base64url");
  return {
    sign(reportId) {
      const payload = Buffer.from(JSON.stringify({ r: reportId, e: now() + ttl })).toString("base64url");
      return `${payload}.${mac(payload)}`;
    },
    verify(token, reportId) {
      const [payload, sig] = token.split(".");
      if (!payload || !sig) return false;
      const want = Buffer.from(mac(payload));
      const got = Buffer.from(sig);
      if (want.length !== got.length || !timingSafeEqual(want, got)) return false;
      try {
        const { r, e } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { r?: unknown; e?: unknown };
        return r === reportId && typeof e === "number" && e > now();
      } catch {
        return false;
      }
    },
  };
}
