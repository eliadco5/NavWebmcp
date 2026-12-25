// What a service may be given (NavWebMcp 3.9.0, 3.10.0, 3.11.0). Server-only.
// The same rules whether an admin mints a service token by hand
// (/api/admin/service-tokens) or registers a service client that gets its
// tokens through OAuth client credentials (/api/admin/service-clients).
import { accessOf, hasSecureField, principalRefusal } from "@navwebmcp/server";
import { registry } from "@/lib/operations/server";
import { getUserById, type User } from "@/lib/auth";
import { serviceTokenProblems } from "@/lib/auth-tokens";

export interface ServiceGrant {
  id: string;
  operations: string[];
  /** The admin who approves its confirmed writes. */
  owner: string;
}

/**
 * Problems with a service id, its operation list and owner, as messages (empty:
 * fine). Each name must be a registered operation without a secure field (a
 * payment, which a service never calls); the owner must be an admin.
 */
export function serviceGrantProblems(id: unknown, operations: unknown, owner: unknown, creator?: Pick<User, "role" | "principal">): string[] {
  const problems = serviceTokenProblems(id, operations);
  if (problems.length === 0) {
    const byName = new Map(registry.filter((op) => !op.alwaysOn).map((op) => [op.name, op]));
    // 3.11.4 (security P5): an admin can delegate only what they may do
    // themselves (role, grants and denies), or a deny would be one service away.
    const access = creator ? accessOf({ role: creator.role, principal: creator.principal }) : undefined;
    for (const name of operations as string[]) {
      const op = byName.get(name);
      if (!op) problems.push(`operations: no operation '${name}'.`);
      else if (hasSecureField(op)) problems.push(`operations: '${name}' needs a person to enter something on the site; a service can't call it.`);
      else if (access && principalRefusal(access, op)) problems.push(`operations: '${name}' is not permitted for you, so you can't give it to a service.`);
    }
  }
  if (typeof owner !== "string" || getUserById(owner)?.role !== "admin") {
    problems.push("owner: the user id of an admin, who approves this service's confirmed writes.");
  }
  return problems;
}

/** The operations of `names` that are public: what a service reaches over MCP
 *  (3.11.0). Internal operations stay on /api/service/call. */
export function publicOperations(names: readonly string[]): string[] {
  const byName = new Map(registry.map((op) => [op.name, op]));
  return names.filter((n) => {
    const op = byName.get(n);
    return op !== undefined && op.visibility !== "internal";
  });
}
