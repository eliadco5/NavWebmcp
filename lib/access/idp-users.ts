// People who signed in through the organisation's IdP (NavWebMcp 2.11.0).
// Server-only (node:crypto). One record per (issuer, subject), rewritten on
// every sign-in, so it holds the groups the IdP sent most recently.
import crypto from "node:crypto";
import { getRecord, putRecord } from "@/lib/management/records";
import type { IdpProtocol } from "@navwebmcp/server";

export interface IdpUser {
  /** "idp_" + a hash of issuer and subject: stable, no dots (it lives inside signed payloads). */
  userId: string;
  protocol: IdpProtocol;
  issuer: string;
  subject: string;
  email?: string;
  displayName: string;
  /** Groups from the last sign-in (the "claims" permissions source reads these). */
  groups: string[];
  firstSignInAt: string;
  lastSignInAt: string;
}

export const IDP_USER_PREFIX = "idp_";

export function isIdpUserId(id: string): boolean {
  return id.startsWith(IDP_USER_PREFIX);
}

export function idpUserId(issuer: string, subject: string): string {
  const h = crypto.createHash("sha256").update(`${issuer}\n${subject}`).digest("base64url").replace(/[-_]/g, "x");
  return `${IDP_USER_PREFIX}${h.slice(0, 20)}`;
}

export function getIdpUser(userId: string): Promise<IdpUser | null> {
  return getRecord<IdpUser>("idpUsers", userId);
}

/** Record a sign-in: create the person on first sign-in, refresh their groups after. */
export async function upsertIdpUser(
  sign: Omit<IdpUser, "userId" | "firstSignInAt" | "lastSignInAt">,
  now = new Date()
): Promise<IdpUser> {
  const userId = idpUserId(sign.issuer, sign.subject);
  const existing = await getIdpUser(userId);
  const user: IdpUser = {
    ...sign,
    userId,
    firstSignInAt: existing?.firstSignInAt ?? now.toISOString(),
    lastSignInAt: now.toISOString(),
  };
  await putRecord("idpUsers", userId, user);
  return user;
}
