// The one registry of operations a server exposes (NavWebMcp § 1.2). Every
// surface (MCP, WebMCP, HTTP) and every nested call (invoke, composites)
// looks operations up here.
import type { Operation } from "./types.js";
import { invalidateDiscoveryCache } from "./modules.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyOp = Operation<any, any>;

/** Every registered operation, in registration order. Read it; add with registerOperations(). */
export const registry: AnyOp[] = [];

let _opByName: Map<string, AnyOp> | undefined;

/** Name → operation, built on first use after each change. */
export function getOpByName(): Map<string, AnyOp> {
  if (!_opByName) _opByName = new Map(registry.map((op) => [op.name, op]));
  return _opByName;
}

/** Call after changing `registry` in place (registerOperations() does it for you). */
export function invalidateOpCache(): void {
  _opByName = undefined;
  invalidateDiscoveryCache();
}

/** Adds operations to the registry. A name already registered is an error. */
export function registerOperations(...ops: AnyOp[]): void {
  // Validate the whole batch first, so a failure leaves the registry untouched.
  const names = new Set(registry.map((op) => op.name));
  for (const op of ops) {
    if (names.has(op.name)) throw new Error(`registerOperations: '${op.name}' is already registered`);
    names.add(op.name);
  }
  registry.push(...ops);
  invalidateOpCache();
}
