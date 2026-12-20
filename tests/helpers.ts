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

/** Runs a destructive operation the way an agent must since 3.0.0: the call
 *  without approval answers CONFIRMATION_REQUIRED with a token, and the same
 *  call with that token runs. Any other first answer is returned as is. */
export async function executeApproved(
  execute: (name: string, args: Record<string, unknown>, ctx: OperationContext) => Promise<unknown>,
  name: string,
  args: Record<string, unknown>,
  ctx: OperationContext,
): Promise<any> {
  const ask = (await execute(name, args, ctx)) as { success: boolean; error?: { code?: string; confirmation?: { token?: string; approvalUrl?: string } } }
  if (ask.success || ask.error?.code !== 'CONFIRMATION_REQUIRED' || !ask.error.confirmation?.token) return ask
  // 3.6.0: a write approved on the site: the user approves it on its page first.
  const approvalId = ask.error.confirmation.approvalUrl?.match(/\/approve\/([0-9a-f]{32})$/)?.[1]
  if (approvalId) {
    const { approvalsPort } = await import('@navwebmcp/server')
    await approvalsPort().decide(approvalId, { userId: ctx.userId }, 'approved')
  }
  return execute(name, { ...args, confirmationToken: ask.error.confirmation.token }, ctx)
}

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
