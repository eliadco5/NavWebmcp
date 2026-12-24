// Re-resolve who a signed-in person is, on every request (NavWebMcp 2.11.0).
//
// Agent tokens and session cookies carry identity, not permissions. For a
// person who signed in through the IdP, the role and the per-operation grants
// and denies are worked out here each time, from their groups (the "claims"
// source: the groups the IdP sent at their last sign-in) or from the
// organisation's platform (the "platform" source, behind a short cache). So
// access removed in the organisation takes effect within the cache time, not
// when a token expires. Built-in users pass through unchanged.
import type { User } from "@/lib/auth";
import { registry } from "@navwebmcp/server";
import { auditAuth } from "@/lib/audit";
import { listClients, listSessions, revokeRecord } from "@/lib/management/sessions";
import { demoEnabled, permissionMap, permissionsSource, roleMap } from "./config";
import { getIdpUser, isIdpUserId, type IdpUser } from "./idp-users";
import { PlatformUnavailable, askPlatform } from "./platform";
import { accessFromGroups, narrowerAccess, type ResolvedAccess } from "./policy";
import type { Principal } from "@navwebmcp/server";

export type ResolveFailure = "NO_ACCESS" | "DEPROVISIONED" | "UNAVAILABLE";

export type Resolution =
  | { ok: true; user: User }
  | { ok: false; reason: ResolveFailure; message: string };

function knownOperations(): Set<string> {
  return new Set(registry.map((op) => op.name));
}

/** Groups → role, grants, denies, with this deployment's maps. */
export function accessForGroups(groups: readonly string[]): ResolvedAccess | null {
  return accessFromGroups(groups, roleMap(), permissionMap(), knownOperations());
}

function principalFor(record: IdpUser, access: ResolvedAccess, groups: string[]): Principal {
  return {
    source: "idp",
    role: access.role,
    ...(access.grants.length && { grants: access.grants }),
    ...(access.denies.length && { denies: access.denies }),
    idp: { protocol: record.protocol, issuer: record.issuer, subject: record.subject, ...(record.email && { email: record.email }), groups },
  };
}

/** End every session and agent client of a person the organisation removed. */
export async function deprovision(userId: string, why: string): Promise<number> {
  const [sessions, clients] = await Promise.all([listSessions({ userId }), listClients({ userId })]);
  let ended = 0, unstored = 0;
  for (const id of [...sessions.map((s) => s.sid), ...clients.map((c) => c.clientId)]) {
    // 3.12.2: one the shared store didn't take is counted and audited as such.
    try {
      if (await revokeRecord(id, "idp")) ended++;
    } catch {
      unstored++;
    }
  }
  await auditAuth({
    action: "auth.idp_deprovisioned",
    outcome: unstored ? "failure" : "success",
    ...(unstored && { errorCode: "UNAVAILABLE" }),
    actor: { type: "system", userId, role: "customer", assurance: "verified" },
    target: { type: "user", id: userId },
    detail: { why, ended, ...(unstored && { unstored }) },
  });
  return ended;
}

export async function resolveUser(user: User): Promise<Resolution> {
  // A built-in user (alice, bob, carol): only while demo mode is on (3.11.1).
  // The one place every credential passes (sessions, agent tokens, OAuth codes
  // and refreshes), so turning demo mode off, or AUTH_MODE=idp, ends them all.
  if (!isIdpUserId(user.id)) {
    return demoEnabled()
      ? { ok: true, user }
      : { ok: false, reason: "NO_ACCESS", message: "The built-in demo accounts are turned off on this server." };
  }
  const record = await getIdpUser(user.id);
  if (!record) return { ok: false, reason: "NO_ACCESS", message: "This SSO account is not known here; sign in again." };

  let access: ResolvedAccess | null;
  let groups = record.groups;
  if (permissionsSource() === "platform") {
    let answer;
    try {
      answer = await askPlatform(record.userId, record);
    } catch (err) {
      if (!(err instanceof PlatformUnavailable)) throw err;
      console.warn("[access] permissions platform unavailable:", err.message);
      return { ok: false, reason: "UNAVAILABLE", message: "The organisation's permissions service is unavailable; retry shortly." };
    }
    if (answer.kind === "inactive") {
      await deprovision(record.userId, "permissions platform reports the person inactive");
      return { ok: false, reason: "DEPROVISIONED", message: "This account was removed by your organisation." };
    }
    if (answer.kind === "explicit") {
      const known = knownOperations();
      const denies = answer.denies.filter((o) => known.has(o)).sort();
      const grants = answer.grants.filter((o) => known.has(o) && !denies.includes(o)).sort();
      access = { role: answer.role, grants, denies };
    } else {
      groups = answer.groups;
      access = accessForGroups(groups);
    }
  } else {
    access = accessForGroups(groups);
  }
  if (!access) return { ok: false, reason: "NO_ACCESS", message: "None of your groups gives access to this app." };

  return {
    ok: true,
    user: {
      id: record.userId,
      username: record.email ?? record.subject,
      displayName: record.displayName,
      role: access.role,
      principal: principalFor(record, access, groups),
    },
  };
}

/** 3.11.2: a resolved IdP user, capped at what `groups` give (an ID-JAG's
 *  groups, for an identity linked to another account). Null when the groups
 *  give no access at all. */
export function capToGroups(user: User, groups: readonly string[]): User | null {
  const cap = accessForGroups(groups);
  if (!cap) return null;
  const own: ResolvedAccess = { role: user.role, grants: user.principal?.grants ?? [], denies: user.principal?.denies ?? [] };
  const access = narrowerAccess(own, cap);
  return {
    ...user,
    role: access.role,
    ...(user.principal && {
      principal: (({ grants: _g, denies: _d, ...rest }) => ({
        ...rest,
        role: access.role,
        ...(access.grants.length && { grants: access.grants }),
        ...(access.denies.length && { denies: access.denies }),
      }))(user.principal),
    }),
  };
}
