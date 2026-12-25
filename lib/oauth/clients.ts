// Who an OAuth client is (NavWebMcp 2.12.0). Server-only.
//
// - Client ID Metadata Documents (the MCP spec's SHOULD): the client_id is an
//   https URL serving the client's metadata. We fetch it with SSRF guards
//   (https only, no private or loopback addresses, no redirects, 64 KB, 3 s),
//   check that its client_id is the URL exactly, and cache it.
// - Dynamic Client Registration (RFC 7591; deprecated by 2026-07-28 but still
//   what many clients use): POST /api/oauth/register stores a client record.
import { getRedis } from "@/lib/shared-state/redis";
import { consumeRateLimit } from "@/lib/rate-limit";
import crypto from "node:crypto";
import { GuardedFetchError, guardedRequest } from "@/lib/net/guarded-fetch";
import { z } from "zod";
import { getRecord, putRecord } from "@/lib/management/records";
import { trustedClientHosts } from "./config";

export interface OAuthClient {
  clientId: string;
  name: string;
  redirectUris: string[];
  /** "none" for public clients (PKCE only); else they authenticate at the token
   *  endpoint. "private_key_jwt" (3.11.0): a signed JWT assertion, service clients only. */
  authMethod: "none" | "client_secret_post" | "client_secret_basic" | "private_key_jwt";
  /** sha256 of the secret, for registered confidential clients. */
  secretHash?: string;
  /** "service" (3.11.0): a service client, which gets service tokens through
   *  the client credentials grant and nothing else (lib/oauth/service-clients.ts). */
  kind: "cimd" | "registered" | "service";
  clientUri?: string;
  /** 3.11.0, service clients: who it is and what its tokens may call. */
  service?: { id: string; operations: string[]; owner: string };
  /** 3.11.0, private_key_jwt: its public keys, inline or at an https URL. */
  jwks?: { keys: Record<string, unknown>[] };
  jwksUri?: string;
  /** 3.11.0: a deleted service client is kept, refused, so its id isn't reused by accident. */
  disabled?: boolean;
}

const MAX_DOC_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 3000;
const CACHE_MS = 5 * 60 * 1000;

export class ClientError extends Error {
  constructor(public code: "invalid_client" | "invalid_request" | "invalid_client_metadata" | "invalid_redirect_uri" | "too_many_requests", message: string) {
    super(message);
  }
}

/** A redirect URI a client may register: https, or plain http on a loopback host (native apps). */
export function acceptableRedirectUri(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.hash) return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && isLoopbackHost(u.hostname);
}

export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "127.0.0.1" || h === "::1";
}

/** Exact match, except that a loopback redirect may use any port (RFC 8252 §7.3). */
export function redirectUriMatches(registered: readonly string[], presented: string): boolean {
  if (registered.includes(presented)) return true;
  let p: URL;
  try {
    p = new URL(presented);
  } catch {
    return false;
  }
  if (p.protocol !== "http:" || !isLoopbackHost(p.hostname)) return false;
  return registered.some((r) => {
    try {
      const u = new URL(r);
      return u.protocol === "http:" && u.hostname === p.hostname && u.pathname === p.pathname && u.search === p.search;
    } catch {
      return false;
    }
  });
}

// ── SSRF guard ───────────────────────────────────────────────────────────────
// lib/net/guarded-fetch.ts: https, public addresses only (checked on the very
// address the socket connects to), no redirects, 3 s.

declare global {
  // eslint-disable-next-line no-var
  var __cimdFetch: ((url: URL) => Promise<Response>) | undefined; // tests serve metadata documents in-process
  // eslint-disable-next-line no-var
  var __cimdCache: Map<string, { at: number; client: OAuthClient }> | undefined;
}

async function guardedFetch(url: URL): Promise<Response> {
  if (globalThis.__cimdFetch) return globalThis.__cimdFetch(url);
  try {
    const r = await guardedRequest(url, { headers: { Accept: "application/json" }, timeoutMs: FETCH_TIMEOUT_MS, maxBytes: MAX_DOC_BYTES + 1 });
    return new Response(r.body, { status: r.status, headers: r.headers });
  } catch (err) {
    if (err instanceof GuardedFetchError && err.reason === "blocked") throw new ClientError("invalid_client", "The client_id host is not a public address.");
    if (err instanceof GuardedFetchError && err.reason === "connection_refused") throw new ClientError("invalid_client", "The client_id host doesn't resolve.");
    throw err;
  }
}

const MetadataDocument = z.object({
  client_id: z.string(),
  client_name: z.string().min(1).max(200),
  // 3.11.3: every stored string has a bound.
  redirect_uris: z.array(z.string().max(500)).min(1).max(20),
  client_uri: z.string().max(500).optional(),
  token_endpoint_auth_method: z.string().optional(),
}).passthrough();

/** A CIMD client_id: an https URL with a path. */
export function isMetadataClientId(clientId: string): boolean {
  try {
    const u = new URL(clientId);
    return u.protocol === "https:" && u.pathname.length > 1 && !u.hash && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** 3.11.3: the most client metadata documents kept, and fetches per source. */
const CACHE_MAX = 1000;
const FETCHES_PER_SOURCE = { max: 20, windowS: 300 };

async function fetchMetadataClient(clientId: string, source: string | undefined, now = Date.now()): Promise<OAuthClient> {
  const cache = (globalThis.__cimdCache ??= new Map());
  const hit = cache.get(clientId);
  if (hit && now - hit.at < CACHE_MS) {
    // Most recently used last, so eviction drops the least recently used.
    cache.delete(clientId);
    cache.set(clientId, hit);
    return hit.client;
  }
  if (hit) cache.delete(clientId);
  const url = new URL(clientId);
  const trusted = trustedClientHosts();
  if (trusted && !trusted.includes(url.hostname.toLowerCase())) throw new ClientError("invalid_client", `Clients from ${url.hostname} are not accepted here.`);
  // 3.11.3: each new client id costs an outbound fetch; one source gets a few.
  const limit = await consumeRateLimit(`cimd:${source ?? "unknown"}`, FETCHES_PER_SOURCE.max, FETCHES_PER_SOURCE.windowS, now);
  if (!limit.allowed) throw new ClientError("too_many_requests", "Too many new clients from this address; try again later.");
  let res: Response;
  try {
    res = await guardedFetch(url);
  } catch (err) {
    if (err instanceof ClientError) throw err;
    throw new ClientError("invalid_client", "The client's metadata document could not be fetched.");
  }
  if (!res.ok) throw new ClientError("invalid_client", `The client's metadata document answered HTTP ${res.status}.`);
  const text = await res.text();
  if (text.length > MAX_DOC_BYTES) throw new ClientError("invalid_client", "The client's metadata document is too large.");
  let parsed;
  try {
    parsed = MetadataDocument.safeParse(JSON.parse(text));
  } catch {
    throw new ClientError("invalid_client", "The client's metadata document is not JSON.");
  }
  if (!parsed.success) throw new ClientError("invalid_client", "The client's metadata document lacks client_id, client_name or redirect_uris.");
  const doc = parsed.data;
  if (doc.client_id !== clientId) throw new ClientError("invalid_client", "The metadata document's client_id doesn't match its URL.");
  const redirectUris = doc.redirect_uris.filter(acceptableRedirectUri);
  if (!redirectUris.length) throw new ClientError("invalid_client", "The client registers no acceptable redirect URI.");
  const client: OAuthClient = {
    clientId,
    name: doc.client_name,
    redirectUris,
    // A CIMD client has no secret with us: PKCE is its proof.
    authMethod: "none",
    kind: "cimd",
    ...(doc.client_uri && { clientUri: doc.client_uri }),
  };
  for (const [k, v] of cache) { if (now - v.at >= CACHE_MS) cache.delete(k); }
  while (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(clientId, { at: now, client });
  return client;
}

/** The client for a client_id, CIMD or registered; ClientError when unknown or invalid. */
export async function getOAuthClient(clientId: string, source?: string): Promise<OAuthClient> {
  if (!clientId || clientId.length > 512) throw new ClientError("invalid_client", "Missing or overlong client_id.");
  if (isMetadataClientId(clientId)) return fetchMetadataClient(clientId, source);
  const rec = clientId.startsWith("dcr_") ? await getDcrClient(clientId) : await getRecord<OAuthClient>("oauthClients", clientId);
  if (!rec) throw new ClientError("invalid_client", "Unknown client_id.");
  if (rec.disabled) throw new ClientError("invalid_client", "This client was deleted by an admin.");
  return rec;
}

// ── Dynamic Client Registration (RFC 7591) ───────────────────────────────────

export const RegistrationRequest = z.object({
  client_name: z.string().trim().min(1).max(100).optional(),
  redirect_uris: z.array(z.string().max(500)).min(1).max(10),
  token_endpoint_auth_method: z.enum(["none", "client_secret_post", "client_secret_basic"]).optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  application_type: z.enum(["native", "web"]).optional(),
  client_uri: z.string().max(500).optional(),
  scope: z.string().max(500).optional(),
}).passthrough();

export function hashSecret(secret: string): string {
  return crypto.createHash("sha256").update(secret).digest("hex");
}

export async function registerClient(body: z.infer<typeof RegistrationRequest>): Promise<{ client: OAuthClient; secret?: string }> {
  const bad = body.redirect_uris.find((u) => !acceptableRedirectUri(u));
  if (bad) throw new ClientError("invalid_redirect_uri", `Redirect URIs must be https, or http on localhost: ${bad}`);
  const method = body.token_endpoint_auth_method ?? "none";
  const clientId = `dcr_${crypto.randomBytes(12).toString("base64url").replace(/[-_]/g, "x")}`;
  const secret = method === "none" ? undefined : crypto.randomBytes(24).toString("base64url");
  const client: OAuthClient = {
    clientId,
    name: body.client_name ?? "Unnamed MCP client",
    redirectUris: body.redirect_uris,
    authMethod: method,
    kind: "registered",
    ...(secret && { secretHash: hashSecret(secret) }),
    ...(body.client_uri && { clientUri: body.client_uri }),
  };
  await putDcrClient(client, DCR_UNUSED_TTL_S);
  return { client, ...(secret && { secret }) };
}

// ── Dynamically registered clients (3.11.4) ──────────────────────────────────
// Anyone may register, so each registration is its own record with its own
// lifetime: one that is never used expires after DCR_UNUSED_TTL_S, and each use
// keeps it for DCR_IN_USE_TTL_S more. They no longer share the oauthClients
// hash with service clients, whose listing therefore never reads them.

const DCR_UNUSED_TTL_S = 60 * 60;
const DCR_IN_USE_TTL_S = 30 * 24 * 60 * 60;
const dcrKey = (id: string) => `webmcp:dcr:${process.env.VERCEL_ENV ?? "dev"}:${id}`;

declare global {
  // eslint-disable-next-line no-var
  var __dcrClients: Map<string, { client: OAuthClient; until: number }> | undefined;
}
const dcrMemory = () => (globalThis.__dcrClients ??= new Map());

async function putDcrClient(client: OAuthClient, ttlS: number): Promise<void> {
  const mem = dcrMemory();
  const now = Date.now();
  for (const [k, v] of mem) if (v.until <= now) mem.delete(k);
  while (mem.size >= 10_000) mem.delete(mem.keys().next().value!);
  mem.set(client.clientId, { client, until: now + ttlS * 1000 });
  const r = await getRedis().catch(() => null);
  if (!r) return;
  try {
    await r.set(dcrKey(client.clientId), JSON.stringify(client), { EX: ttlS });
  } catch (err) {
    console.warn("[oauth] registration write failed, kept in-process:", (err as Error)?.message ?? err);
  }
}

async function getDcrClient(clientId: string): Promise<OAuthClient | null> {
  const r = await getRedis().catch(() => null);
  if (r) {
    try {
      const raw = await r.get(dcrKey(clientId));
      if (raw) return JSON.parse(raw) as OAuthClient;
    } catch (err) {
      console.warn("[oauth] registration read failed, using in-process:", (err as Error)?.message ?? err);
    }
  }
  const hit = dcrMemory().get(clientId);
  if (hit && hit.until > Date.now()) return hit.client;
  // Registered before 3.11.4: in the shared hash.
  return getRecord<OAuthClient>("oauthClients", clientId);
}

/** 3.11.4: a registered client that was used is kept for DCR_IN_USE_TTL_S more. */
export async function noteClientUsed(client: OAuthClient): Promise<void> {
  if (client.kind === "registered" && client.clientId.startsWith("dcr_")) await putDcrClient(client, DCR_IN_USE_TTL_S);
}

/** Client authentication at the token endpoint (RFC 6749 §2.3). */
export function authenticateClient(client: OAuthClient, presentedSecret: string | undefined): boolean {
  if (client.authMethod === "none") return true;
  // 3.11.0: a key-based client proves itself with an assertion, never a secret.
  if (client.authMethod === "private_key_jwt") return false;
  if (!presentedSecret || !client.secretHash) return false;
  const a = Buffer.from(hashSecret(presentedSecret));
  const b = Buffer.from(client.secretHash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
