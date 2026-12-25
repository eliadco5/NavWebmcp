// From the organisation's groups to what a person may do (NavWebMcp 2.11.0).
// Client-safe and pure: the maps are passed in.
//
// - The role is the highest role any of the person's groups maps to. A person
//   none of whose groups maps to a role has no access at all: unknown groups
//   never grant anything.
// - Grants and denies are the union over the person's groups. A deny wins over
//   a grant and over the role.
// - Names that aren't operations are dropped, so a typo can't become a silent
//   permission that some future operation picks up.
import type { Role } from "@/lib/auth";
import type { GroupGrant } from "./config";

const RANK: Record<Role, number> = { customer: 1, support: 2, admin: 3 };

export interface ResolvedAccess {
  role: Role;
  grants: string[];
  denies: string[];
}

/** Group names as IdPs send them: Keycloak may prefix a path ("/hotel/managers"). */
export function normaliseGroups(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[,\s]+/) : [];
  const out = new Set<string>();
  for (const g of list) {
    if (typeof g !== "string") continue;
    const t = g.trim();
    if (!t) continue;
    out.add(t);
    // "/hotel-managers" also matches a map key without the slash, and a nested
    // "/org/hotel-managers" its last segment.
    if (t.startsWith("/")) {
      out.add(t.slice(1));
      out.add(t.slice(t.lastIndexOf("/") + 1));
    }
  }
  return [...out].sort();
}

export function accessFromGroups(
  groups: readonly string[],
  roles: Record<string, Role>,
  permissions: Record<string, GroupGrant>,
  knownOperations: ReadonlySet<string>
): ResolvedAccess | null {
  let role: Role | undefined;
  const grants = new Set<string>();
  const denies = new Set<string>();
  for (const g of groups) {
    const r = roles[g];
    if (r && (!role || RANK[r] > RANK[role])) role = r;
    for (const op of permissions[g]?.grant ?? []) if (knownOperations.has(op)) grants.add(op);
    for (const op of permissions[g]?.deny ?? []) if (knownOperations.has(op)) denies.add(op);
  }
  if (!role) return null;
  for (const d of denies) grants.delete(d);
  return { role, grants: [...grants].sort(), denies: [...denies].sort() };
}

/** 3.11.2: the narrower of two accesses: the lower role, only grants both
 *  give, every deny of either. For an identity whose IdP asserted fewer groups
 *  than the account it is linked to has (an ID-JAG): never more than either. */
export function narrowerAccess(a: ResolvedAccess, b: ResolvedAccess): ResolvedAccess {
  const role = RANK[a.role] <= RANK[b.role] ? a.role : b.role;
  const denies = [...new Set([...a.denies, ...b.denies])].sort();
  const grants = a.grants.filter((g) => b.grants.includes(g) && !denies.includes(g)).sort();
  return { role, grants, denies };
}
