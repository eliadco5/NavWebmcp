// IDP_PERMISSIONS_SOURCE=platform (NavWebMcp 2.11.0): ask the organisation's
// user-management platform what a person may do, on every request, behind a
// short cache (IDP_PERMISSIONS_CACHE_SECONDS, default 60).
//
// Contract: GET <IDP_PERMISSIONS_URL>?issuer=…&subject=…&email=… with
// `Authorization: Bearer <IDP_PERMISSIONS_TOKEN>` when set. 200 with
//   { "active": true, "groups": ["hotel-front-desk", …] }       mapped like claims, or
//   { "active": true, "role": "support", "grants": [], "denies": [] }   explicit
// 404, or { "active": false }: the person was deprovisioned.
// Anything else (timeout, 5xx, bad JSON): unavailable. The caller is refused,
// never given wider access.
import type { Role } from "@/lib/auth";
import { platformSettings } from "./config";

export type PlatformAnswer =
  | { kind: "groups"; groups: string[] }
  | { kind: "explicit"; role: Role; grants: string[]; denies: string[] }
  | { kind: "inactive" };

const ROLES = new Set<Role>(["customer", "support", "admin"]);

declare global {
  // eslint-disable-next-line no-var
  var __idpPlatformCache: Map<string, { at: number; answer: PlatformAnswer }> | undefined;
}

function cache() {
  return (globalThis.__idpPlatformCache ??= new Map());
}

export class PlatformUnavailable extends Error {}

const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export function parsePlatformAnswer(status: number, body: unknown): PlatformAnswer {
  if (status === 404) return { kind: "inactive" };
  if (status !== 200 || !body || typeof body !== "object") throw new PlatformUnavailable(`HTTP ${status}`);
  const b = body as Record<string, unknown>;
  if (b.active === false) return { kind: "inactive" };
  if (b.active !== true) throw new PlatformUnavailable("missing 'active'");
  if (typeof b.role === "string") {
    if (!ROLES.has(b.role as Role)) throw new PlatformUnavailable(`unknown role '${b.role}'`);
    return { kind: "explicit", role: b.role as Role, grants: strings(b.grants), denies: strings(b.denies) };
  }
  return { kind: "groups", groups: strings(b.groups) };
}

/** What the platform says about this person, from the cache when fresh. */
export async function askPlatform(
  key: string,
  who: { issuer: string; subject: string; email?: string },
  now = Date.now()
): Promise<PlatformAnswer> {
  const settings = platformSettings();
  if (!settings) throw new PlatformUnavailable("IDP_PERMISSIONS_URL is not set");
  const hit = cache().get(key);
  if (hit && now - hit.at < settings.cacheMs) return hit.answer;

  const url = new URL(settings.url);
  url.searchParams.set("issuer", who.issuer);
  url.searchParams.set("subject", who.subject);
  if (who.email) url.searchParams.set("email", who.email);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), settings.timeoutMs);
  let answer: PlatformAnswer;
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json", ...(settings.token && { Authorization: `Bearer ${settings.token}` }) },
      signal: controller.signal,
      cache: "no-store",
    });
    const body = res.status === 200 ? await res.json().catch(() => null) : null;
    answer = parsePlatformAnswer(res.status, body);
  } catch (err) {
    if (err instanceof PlatformUnavailable) throw err;
    throw new PlatformUnavailable((err as Error)?.message ?? String(err));
  } finally {
    clearTimeout(timer);
  }
  cache().set(key, { at: now, answer });
  if (cache().size > 50_000) cache().delete(cache().keys().next().value!);
  return answer;
}

export function forgetPlatformAnswer(key: string): void {
  cache().delete(key);
}
