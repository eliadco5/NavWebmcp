// Service clients (NavWebMcp 3.11.0): another service registered once by an
// admin as an OAuth client, which then gets its own short-lived service tokens
// at /api/oauth/token with the client credentials grant. Server-only.
//
// A service client is an OAuthClient of kind "service" in the same
// "oauthClients" records as DCR clients, under the id `svcc_<service id>`. It
// names the service, the operations its tokens may call and the admin who
// approves its confirmed writes, exactly what an admin-minted service token
// (3.9.0) names. It proves who it is with one of:
//   - private_key_jwt (RFC 7523 §2.2, recommended): a JWT it signs with its
//     private key; we hold only the public keys (inline JWKS or a jwks_uri).
//   - client_secret_basic / client_secret_post: a secret shown once, stored as
//     its sha256, rotatable.
import crypto from "node:crypto";
import { getRecord, putRecord } from "@/lib/management/records";
import { checkUrl, GuardedFetchError } from "@/lib/net/guarded-fetch";
import { hashSecret, type OAuthClient } from "./clients";

export const SERVICE_CLIENT_PREFIX = "svcc_";

export function serviceClientId(serviceId: string): string {
  return `${SERVICE_CLIENT_PREFIX}${serviceId}`;
}

/** The asymmetric algorithms a client assertion may use (no HS*, no none). */
export const ASSERTION_ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"] as const;

export type ServiceClientKeys = { jwks: { keys: Record<string, unknown>[] } } | { jwksUri: string } | { secret: true };

/** Problems with the keys an admin gives, as messages (empty: fine). Public
 *  keys only: a JWK with private parts, or a symmetric one, is refused. */
export function keyProblems(jwks: unknown, jwksUri: unknown): string[] {
  if (jwks !== undefined && jwksUri !== undefined) return ["jwks, jwksUri: give one or the other."];
  if (jwksUri !== undefined) {
    if (typeof jwksUri !== "string") return ["jwksUri: an https URL."];
    try {
      checkUrl(new URL(jwksUri));
    } catch (err) {
      return [`jwksUri: ${err instanceof GuardedFetchError ? err.message : "not a URL."}`];
    }
    return [];
  }
  if (jwks === undefined) return [];
  const keys = (jwks as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > 10) return ["jwks: { keys: [...] } with 1 to 10 public keys."];
  const problems: string[] = [];
  keys.forEach((k, i) => {
    const key = k as Record<string, unknown> | null;
    if (!key || typeof key !== "object") return problems.push(`jwks.keys[${i}]: a JWK object.`);
    if (!["RSA", "EC", "OKP"].includes(key.kty as string)) problems.push(`jwks.keys[${i}]: kty must be RSA, EC or OKP (public-key only).`);
    if (["d", "p", "q", "dp", "dq", "qi", "k"].some((f) => f in key)) problems.push(`jwks.keys[${i}]: has private key material; send the public key only.`);
  });
  return problems;
}

/** The stored record for a service client, deleted ones included. */
export async function getServiceClient(serviceId: string): Promise<OAuthClient | null> {
  const rec = await getRecord<OAuthClient>("oauthClients", serviceClientId(serviceId));
  return rec && rec.kind === "service" ? rec : null;
}

function newSecret(): string {
  return crypto.randomBytes(32).toString("base64url");
}

/**
 * Register (or replace) a service client. With no jwks / jwksUri a secret is
 * generated and returned, once. Replacing a client keeps its id; the earlier
 * secret or keys stop working at once.
 */
export async function putServiceClient(
  service: { id: string; operations: string[]; owner: string },
  keys: { jwks?: { keys: Record<string, unknown>[] }; jwksUri?: string },
): Promise<{ client: OAuthClient; secret?: string }> {
  const secret = keys.jwks || keys.jwksUri ? undefined : newSecret();
  const client: OAuthClient = {
    clientId: serviceClientId(service.id),
    name: `Service ${service.id}`,
    redirectUris: [],
    authMethod: secret ? "client_secret_basic" : "private_key_jwt",
    kind: "service",
    service: { id: service.id, operations: [...new Set(service.operations)].sort(), owner: service.owner },
    ...(secret && { secretHash: hashSecret(secret) }),
    ...(keys.jwks && { jwks: keys.jwks }),
    ...(keys.jwksUri && { jwksUri: keys.jwksUri }),
  };
  await putRecord("oauthClients", client.clientId, client);
  return { client, ...(secret && { secret }) };
}

/** A new secret for a secret-based client (the old one stops working now). */
export async function rotateServiceSecret(client: OAuthClient): Promise<{ client: OAuthClient; secret: string }> {
  const secret = newSecret();
  const { jwks: _j, jwksUri: _u, ...rest } = client;
  const next: OAuthClient = { ...rest, authMethod: "client_secret_basic", secretHash: hashSecret(secret) };
  await putRecord("oauthClients", next.clientId, next);
  return { client: next, secret };
}

/** Switch a client to these public keys (any secret stops working now). */
export async function setServiceKeys(client: OAuthClient, keys: { jwks?: { keys: Record<string, unknown>[] }; jwksUri?: string }): Promise<OAuthClient> {
  const { jwks: _j, jwksUri: _u, secretHash: _s, ...rest } = client;
  const next: OAuthClient = {
    ...rest, authMethod: "private_key_jwt",
    ...(keys.jwks && { jwks: keys.jwks }), ...(keys.jwksUri && { jwksUri: keys.jwksUri }),
  };
  await putRecord("oauthClients", next.clientId, next);
  return next;
}

/** Delete: the record stays, disabled, so the token endpoint refuses it. */
export async function disableServiceClient(client: OAuthClient): Promise<void> {
  const { secretHash: _s, ...rest } = client;
  await putRecord("oauthClients", client.clientId, { ...rest, disabled: true });
}

/** What an admin may see of a client: never the secret's hash. */
export function publicServiceClient(client: OAuthClient) {
  return {
    clientId: client.clientId,
    service: client.service?.id,
    operations: client.service?.operations ?? [],
    owner: client.service?.owner,
    authMethod: client.authMethod,
    ...(client.jwksUri && { jwksUri: client.jwksUri }),
    ...(client.jwks && { keys: client.jwks.keys.length }),
    ...(client.disabled && { disabled: true }),
  };
}
