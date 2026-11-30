import type { OperationContext } from "@navwebmcp/server";

export type Role = "customer" | "support" | "admin";

export const adminCtx: OperationContext = {
  userId: "u_bob",
  role: "admin",
  token: "tok_admin",
};

export const supportCtx: OperationContext = {
  userId: "u_carol",
  role: "support",
  token: "tok_support",
};

export const customerCtx: OperationContext = {
  userId: "u_alice",
  role: "customer",
  token: "tok_customer",
};

// The always-on operations live in @navwebmcp/server; tests reach them by
// their old module names, through the filled registry.
const ALWAYS_ON = {
  explore: 'explore', search: 'search', describeTool: 'describe_tool', invoke: 'invoke',
  loadTools: 'load_tools', unloadTools: 'unload_tools', getContext: 'getContext', getCapabilities: 'getCapabilities',
} as const

/** `{ [name]: op }` for one always-on operation, like the module that used to export it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function alwaysOnOp<K extends keyof typeof ALWAYS_ON>(name: K): Promise<Record<K, any>> {
  const { registry } = await import('@/lib/operations/index')
  const op = registry.find((o) => o.name === ALWAYS_ON[name])
  if (!op) throw new Error(`no always-on operation ${ALWAYS_ON[name]}`)
  return { [name]: op } as Record<K, typeof op>
}
