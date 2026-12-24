// Least-privilege agent tokens (NavWebMcp 2.10.0).
//
// A token minted with a scope can do less than its user's role: only reads,
// only some modules or named operations, under per-token limits. The scope is
// signed into the token by the host, so every instance enforces it
// without a lookup. A token without a scope behaves exactly as before.
//
// Client-safe: execute() and the discovery helpers (modules.ts,
// capabilities.ts) are bundled into the browser, so no node:crypto here.
import { z } from "zod";
import { roleSatisfies, type Role } from "./roles.js";
import type { Operation, Permission } from "./types.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyOp = Operation<any, any>;

/** A module path ("reservation", "reservation.booking"), optionally ending in
 *  ".*". Either form covers the module and everything under it. */
const ModulePattern = z.string().max(64).regex(/^[a-z]+(\.[a-z]+)*(\.\*)?$/, "A module path such as reservation or reservation.*");
const OperationName = z.string().max(64).regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "An operation name");

export const TokenLimitsSchema = z.object({
  /** Largest single refund (issueRefund) the token may issue. */
  maxRefundAmount: z.number().nonnegative().max(1_000_000).optional(),
  /** Most operation calls per clock hour, counted per agent client. */
  maxCallsPerHour: z.number().int().min(1).max(100_000).optional(),
}).strict();

export const TokenScopeSchema = z.object({
  /** Which kinds of operation: ["read"] makes a read-only token. */
  permissions: z.array(z.enum(["read", "write"])).min(1).max(2).optional(),
  /** Modules the token may use. With `operations`, the token may use either. */
  modules: z.array(ModulePattern).min(1).max(30).optional(),
  /** Operations the token may use, by name. */
  operations: z.array(OperationName).min(1).max(100).optional(),
  limits: TokenLimitsSchema.optional(),
}).strict();

export type TokenScope = z.infer<typeof TokenScopeSchema>;
export type TokenLimits = z.infer<typeof TokenLimitsSchema>;

/** Shortest and longest lifetime a minted token may ask for (2.10.0: a scope
 *  can only shorten a token, never extend it past the default 8 hours). */
export const TOKEN_TTL_S = { min: 15 * 60, max: 8 * 60 * 60 } as const;

/** Who is looking: a role alone (a person, or an unscoped token), or a role
 *  with per-operation grants and denies (an IdP principal, 2.11.0) and narrowed
 *  by a token scope (2.10.0). Every discovery helper accepts either. */
export type Access =
  | Role
  | {
      role: Role;
      scope?: TokenScope;
      grants?: readonly string[];
      denies?: readonly string[];
      /** Another service (3.9.0): it reaches exactly the operations listed. */
      service?: { id: string; operations: readonly string[]; owner?: string };
    };

/** The Access of an operation context: its role, its principal's grants and
 *  denies, its token scope, and the calling service (3.9.0). A plain role
 *  when there are none. */
export function accessOf(ctx: {
  role: Role;
  scope?: TokenScope;
  principal?: { grants?: readonly string[]; denies?: readonly string[] };
  service?: { id: string; operations: readonly string[]; owner?: string };
}): Access {
  const grants = ctx.principal?.grants?.length ? ctx.principal.grants : undefined;
  const denies = ctx.principal?.denies?.length ? ctx.principal.denies : undefined;
  if (ctx.service) return { role: ctx.role, service: ctx.service };
  if (!ctx.scope && !grants && !denies) return ctx.role;
  return { role: ctx.role, ...(ctx.scope && { scope: ctx.scope }), ...(grants && { grants }), ...(denies && { denies }) };
}

function serviceOf(access: Access): { id: string; operations: readonly string[]; owner?: string } | undefined {
  return typeof access === "string" ? undefined : access.service;
}

/** True when `op` is internal (3.9.0) and `access` isn't a service that lists
 *  it: for that caller the op doesn't exist (never listed, hashed, suggested
 *  or described; a call to it is UNKNOWN_TOOL). */
export function hiddenFrom(access: Access, op: AnyOp): boolean {
  if (op.visibility !== "internal") return false;
  return !(serviceOf(access)?.operations.includes(op.name) ?? false);
}

export function roleOf(access: Access): Role {
  return typeof access === "string" ? access : access.role;
}

export function scopeOf(access: Access): TokenScope | undefined {
  return typeof access === "string" ? undefined : access.scope;
}

function moduleCovers(pattern: string, module: string): boolean {
  const base = pattern.endsWith(".*") ? pattern.slice(0, -2) : pattern;
  return module === base || module.startsWith(base + ".");
}

export interface ScopeRefusal {
  /** Where in the scope the refusal comes from, e.g. "scope.permissions". */
  path: string;
  message: string;
}

/**
 * Why `scope` excludes `op`, or null when it allows it. The always-on
 * operations (explore, search, describe_tool, invoke, ...) are always allowed:
 * they are how an agent finds out what it may do, and each applies the scope
 * to what it returns. invoke's nested calls are checked one by one.
 */
export function scopeRefusal(scope: TokenScope | undefined, op: AnyOp): ScopeRefusal | null {
  if (!scope || op.alwaysOn) return null;
  if (scope.permissions && !scope.permissions.includes(op.permission as Permission)) {
    return {
      path: "scope.permissions",
      message: `This agent token may only call ${scope.permissions.join(" and ")} operations; '${op.name}' is a ${op.permission}.`,
    };
  }
  if (scope.modules || scope.operations) {
    const byName = scope.operations?.includes(op.name) ?? false;
    const byModule = op.module !== undefined && (scope.modules?.some((p) => moduleCovers(p, op.module!)) ?? false);
    if (!byName && !byModule) {
      const path = scope.modules && scope.operations ? "scope" : scope.modules ? "scope.modules" : "scope.operations";
      return { path, message: `This agent token's scope doesn't include '${op.name}'.` };
    }
  }
  return null;
}

/** Why the principal (role, grants, denies) may not call `op`, or null when it
 *  may. A deny wins over a grant and over the role; a grant adds an operation
 *  the role doesn't have. The always-on tools can't be denied: they are how an
 *  agent finds out what it may do. */
export function principalRefusal(access: Access, op: AnyOp): string | null {
  // 3.9.0: a service's reach is its list alone (plus the always-on tools it
  // discovers with); no role, grant or deny applies to it. Visibility is a
  // separate check (hiddenFrom), so this keeps its 3.8 meaning for everyone else.
  const service = serviceOf(access);
  if (service) return serviceRefusal(service, op, service.operations.includes(op.name));
  const role = roleOf(access);
  if (typeof access !== "string" && !op.alwaysOn && access.denies?.includes(op.name)) {
    return `'${op.name}' is not permitted for this user (denied by the organisation's access policy).`;
  }
  if (roleSatisfies(role, op.roles)) return null;
  if (typeof access !== "string" && access.grants?.includes(op.name)) return null;
  return `Role '${role}' is not permitted to call '${op.name}'.`;
}

/** True when only a person can complete `op` (3.9.0): it needs their
 *  approval (requiresConfirmation, approval "site" included) or a secure
 *  field they fill in on the site (a payment). */
export function needsPerson(op: AnyOp): boolean {
  return op.requiresConfirmation === true || hasSecureField(op);
}

/** A secure asked field (3.8.0): a value only a person enters, on the site. */
export function hasSecureField(op: AnyOp): boolean {
  // `secure` is the field's spec object (3.8.0), not a flag.
  return Object.values(op.askInfo?.fields ?? {}).some((f) => Boolean((f as { spec?: { secure?: unknown } }).spec?.secure));
}

/** Why a service may not call `op`, or null when it may. `listed`: its token
 *  lists the op, or the composite running it declares it in `uses`.
 *  3.10.0: a confirmed write it calls itself (not nested) is allowed when its
 *  identity names an owner, who approves it on the site; a secure field never. */
export function serviceRefusal(
  service: { id: string; owner?: string },
  op: AnyOp,
  listed: boolean,
  opts: { nested?: boolean } = {},
): string | null {
  if (op.alwaysOn) return null;
  if (hasSecureField(op)) return `'${op.name}' needs a person to enter something on the site; a service can't call it.`;
  if (op.requiresConfirmation) {
    if (opts.nested) return `'${op.name}' needs a person's approval; a service can't run it as a step of another operation.`;
    if (!service.owner) return `'${op.name}' needs a person's approval, and service '${service.id}' has no owner to approve it.`;
  }
  return listed ? null : `Service '${service.id}' is not permitted to call '${op.name}'.`;
}

/** May `access` see and call `op`: its visibility, its principal, then its token scope. */
export function canAccess(access: Access, op: AnyOp): boolean {
  return !hiddenFrom(access, op) && !principalRefusal(access, op) && !scopeRefusal(scopeOf(access), op);
}

/** True when `access` may use at least one operation under one of `modules`
 *  (used for event types, which belong to modules rather than operations). */
export function reachesModules(access: Access, modules: readonly string[], ops: readonly AnyOp[]): boolean {
  if (!scopeOf(access)) return true;
  return ops.some((op) => !op.alwaysOn && op.module !== undefined
    && modules.some((m) => moduleCovers(m, op.module!)) && canAccess(access, op));
}

/** A numeric limit the call would exceed, as a refusal; null when within it. */
export function limitRefusal(scope: TokenScope | undefined, limit: "maxRefundAmount", amount: number): ScopeRefusal | null {
  const max = scope?.limits?.[limit];
  if (max === undefined || amount <= max) return null;
  return {
    path: `scope.limits.${limit}`,
    message: `This agent token may refund at most ${max} per refund; this one is ${amount}.`,
  };
}

/** Sorted, de-duplicated, with empty parts dropped; undefined when nothing is
 *  left (an empty scope restricts nothing, so the token is a plain one). */
export function normaliseScope(scope: TokenScope | undefined): TokenScope | undefined {
  if (!scope) return undefined;
  const uniq = <T extends string>(xs?: T[]) => (xs && xs.length ? [...new Set(xs)].sort() : undefined);
  const limits = scope.limits && Object.values(scope.limits).some((v) => v !== undefined) ? scope.limits : undefined;
  const out: TokenScope = {
    ...(uniq(scope.permissions) && { permissions: uniq(scope.permissions) }),
    ...(uniq(scope.modules) && { modules: uniq(scope.modules) }),
    ...(uniq(scope.operations) && { operations: uniq(scope.operations) }),
    ...(limits && { limits }),
  };
  // Both permissions is the same as no permission restriction.
  if (out.permissions?.length === 2) delete out.permissions;
  return Object.keys(out).length ? out : undefined;
}

/** Problems with a scope against what exists and what the role may do, as
 *  INVALID_INPUT details. A scope may only narrow the role, so naming an
 *  operation the role can't call is an error rather than silently ignored. */
export function checkScope(
  scope: TokenScope,
  who: Access,
  ops: readonly AnyOp[],
  modulePaths: readonly string[]
): { path: string; message: string }[] {
  const problems: { path: string; message: string }[] = [];
  const role = roleOf(who);
  const allowed = (op: AnyOp) => !hiddenFrom(who, op) && !principalRefusal(typeof who === "string" ? who : { ...who, scope: undefined }, op);
  scope.modules?.forEach((p, i) => {
    const base = p.endsWith(".*") ? p.slice(0, -2) : p;
    if (!modulePaths.includes(base)) problems.push({ path: `scope.modules.${i}`, message: `No module '${base}'.` });
    else if (!ops.some((op) => op.module && moduleCovers(p, op.module) && allowed(op))) {
      problems.push({ path: `scope.modules.${i}`, message: `Role '${role}' has no operations in '${base}'.` });
    }
  });
  scope.operations?.forEach((name, i) => {
    // An internal op (3.9.0) is no more nameable in an agent token's scope than one that doesn't exist.
    const op = ops.find((o) => o.name === name && o.visibility !== "internal");
    if (!op) problems.push({ path: `scope.operations.${i}`, message: `No operation '${name}'.` });
    else if (!allowed(op)) problems.push({ path: `scope.operations.${i}`, message: `Role '${role}' cannot call '${name}'.` });
  });
  return problems;
}
