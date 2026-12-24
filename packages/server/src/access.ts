// Who is calling, once sign-in is done (NavWebMcp 2.11.0). Client-safe.
//
// The protocol is identity-agnostic: everything after sign-in (execute(), RBAC,
// discovery, confirmation, credits, audit) runs on the resolved principal and
// never asks how the person signed in. A principal is the role (the "tier", which
// ownership checks such as `ctx.role === "customer"` still use) plus per-operation
// grants and denies. With AUTH_MODE=local there are none, and a principal is just
// the role, exactly as before.
import type { Role } from "./roles.js";
import type { Actor } from "./types.js";

export type SignInMode = "local" | "idp";
/** "id-jag" (2.13.0): first seen in an ID-JAG, before any browser sign-in. */
export type IdpProtocol = "oidc" | "saml" | "id-jag";

export interface IdpIdentity {
  protocol: IdpProtocol;
  /** OIDC issuer, or the SAML IdP entity id. */
  issuer: string;
  /** OIDC `sub`, or the SAML NameID. Stable per person at that IdP. */
  subject: string;
  email?: string;
  /** The organisation's groups in force when this principal was resolved. */
  groups: string[];
}

export interface Principal {
  source: SignInMode;
  /** The role, from the IdP groups in idp mode. */
  role: Role;
  /** Operations granted beyond the role, by name. */
  grants?: string[];
  /** Operations taken away from the role. A deny always wins over a grant. */
  denies?: string[];
  idp?: IdpIdentity;
}

/** Another service calling (3.9.0), as its verified service token names it:
 *  its id, and the operations it may call by name. Nothing else: no role,
 *  grants or token scope apply to it. */
export interface ServiceIdentity {
  id: string;
  operations: readonly string[];
  /** Most top-level calls per clock hour (the host sets it); none when absent. */
  maxCallsPerHour?: number;
  /** 3.10.0: the person (a userId) who approves its confirmed writes on the
   *  site. Without one it can't ask for any. */
  owner?: string;
}

/** The IdP part of an Actor (2.11.0): who the person is at the IdP and the
 *  grants and denies in force, so the audit trail ties each action to them. */
export function idpOf(principal: Principal | undefined): Pick<Actor, "idp"> {
  if (!principal?.idp) return {};
  return {
    idp: {
      ...principal.idp,
      ...(principal.grants?.length && { grants: principal.grants }),
      ...(principal.denies?.length && { denies: principal.denies }),
    },
  };
}
