// Roles (NavWebMcp § 1.2, § 11). An operation lists the roles that may call it;
// roles are ranked, lowest first, and a higher role may call whatever a lower
// one may. The default ladder is customer < support < admin.
//
// A host names its own roles in two places: at runtime with
// configure({ roles: [...] }) (lowest first), and for the type checker by
// augmenting NavWebMcpRegister:
//
//   declare module "@navwebmcp/server" {
//     interface NavWebMcpRegister { role: "viewer" | "editor" | "owner" }
//   }

/** Augment with `role` to narrow `Role` to your own role names. */
// eslint-disable-next-line @typescript-eslint/no-empty-interface, @typescript-eslint/no-empty-object-type
export interface NavWebMcpRegister {}

export type Role = NavWebMcpRegister extends { role: infer R extends string } ? R : string;

export const DEFAULT_ROLES = ["customer", "support", "admin"] as const;

declare global {
  // eslint-disable-next-line no-var
  var __navwebmcpRoles: readonly string[] | undefined;
}

/** Sets the role ladder, lowest first. Call before alwaysOnOperations(). */
export function configureRoles(roles: readonly Role[]): void {
  if (roles.length === 0) throw new Error("configureRoles: at least one role is needed");
  globalThis.__navwebmcpRoles = [...roles];
}

/** The role ladder, lowest first. */
export function roles(): readonly Role[] {
  return (globalThis.__navwebmcpRoles ?? DEFAULT_ROLES) as readonly Role[];
}

/** True when `userRole` ranks at or above at least one of `allowed`. A role
 *  outside the ladder satisfies nothing. */
export function roleSatisfies(userRole: Role, allowed: readonly Role[]): boolean {
  const ladder = roles() as readonly string[];
  const rank = ladder.indexOf(userRole);
  if (rank < 0) return false;
  return allowed.some((r) => {
    const need = ladder.indexOf(r);
    return need >= 0 && rank >= need;
  });
}
