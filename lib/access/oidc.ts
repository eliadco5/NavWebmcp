// OpenID Connect sign-in (NavWebMcp 2.11.0): the authorization code flow with
// PKCE, state and nonce, through `openid-client`. Server-only.
import * as oidc from "openid-client";
import { oidcSettings, type OidcSettings } from "./config";
import { normaliseGroups } from "./policy";
import type { SignedInIdentity } from "./signin";

declare global {
  // eslint-disable-next-line no-var
  var __oidcFetch: oidc.CustomFetch | undefined; // tests route the IdP's HTTP to an in-process mock
  // eslint-disable-next-line no-var
  var __oidcConfig: { key: string; config: Promise<oidc.Configuration> } | undefined;
}

function settingsOrThrow(): OidcSettings {
  const s = oidcSettings();
  if (!s) throw new Error("OIDC is not configured (IDP_ISSUER, IDP_CLIENT_ID).");
  return s;
}

/** The IdP's discovered configuration, fetched once per issuer and client. */
export function oidcConfiguration(): Promise<oidc.Configuration> {
  const s = settingsOrThrow();
  const key = `${s.issuer}|${s.clientId}|${s.allowHttp}`;
  if (globalThis.__oidcConfig?.key !== key) {
    const options: oidc.DiscoveryRequestOptions = {
      ...(s.allowHttp && { execute: [oidc.allowInsecureRequests] }),
      ...(globalThis.__oidcFetch && { [oidc.customFetch]: globalThis.__oidcFetch }),
    };
    const config = oidc.discovery(new URL(s.issuer), s.clientId, s.clientSecret, undefined, options);
    // A failed discovery isn't cached: the next sign-in tries again.
    config.catch(() => { if (globalThis.__oidcConfig?.key === key) globalThis.__oidcConfig = undefined; });
    globalThis.__oidcConfig = { key, config };
  }
  return globalThis.__oidcConfig.config;
}

export interface OidcStart {
  url: string;
  /** Kept (signed) in a cookie until the callback. */
  transaction: { v: string; s: string; n: string; r: string };
}

export async function startOidc(redirectUri: string, returnTo: string): Promise<OidcStart> {
  const s = settingsOrThrow();
  const config = await oidcConfiguration();
  const verifier = oidc.randomPKCECodeVerifier();
  const state = oidc.randomState();
  const nonce = oidc.randomNonce();
  const url = oidc.buildAuthorizationUrl(config, {
    redirect_uri: redirectUri,
    scope: s.scopes,
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    code_challenge_method: "S256",
    state,
    nonce,
  });
  return { url: url.href, transaction: { v: verifier, s: state, n: nonce, r: returnTo } };
}

/** Exchange the code, verify the ID token, and read who signed in. */
export async function finishOidc(
  callbackUrl: URL,
  transaction: { v: string; s: string; n: string },
  redirectUri: string
): Promise<SignedInIdentity> {
  const s = settingsOrThrow();
  const config = await oidcConfiguration();
  // The callback as the IdP sent it, but on the registered redirect URI (behind
  // a proxy the request URL may differ in host or scheme).
  const current = new URL(redirectUri);
  current.search = callbackUrl.search;
  const tokens = await oidc.authorizationCodeGrant(config, current, {
    pkceCodeVerifier: transaction.v,
    expectedState: transaction.s,
    expectedNonce: transaction.n,
    idTokenExpected: true,
  });
  const claims = tokens.claims()!;
  let groupsRaw = claims[s.groupsClaim];
  let email = typeof claims.email === "string" ? claims.email : undefined;
  let name = typeof claims.name === "string" ? claims.name : undefined;
  if (groupsRaw === undefined || email === undefined) {
    // Some IdPs only put groups (or the email) in the userinfo response.
    const info = await oidc.fetchUserInfo(config, tokens.access_token, claims.sub).catch(() => undefined);
    if (info) {
      groupsRaw ??= info[s.groupsClaim];
      email ??= typeof info.email === "string" ? info.email : undefined;
      name ??= typeof info.name === "string" ? info.name : undefined;
    }
  }
  return {
    protocol: "oidc",
    issuer: claims.iss,
    subject: claims.sub,
    ...(email && { email }),
    ...(name && { displayName: name }),
    groups: normaliseGroups(groupsRaw),
  };
}
