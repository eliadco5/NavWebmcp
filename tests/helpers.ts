import type { OperationContext } from "@/lib/operations/types";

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
  const ask = (await execute(name, args, ctx)) as { success: boolean; error?: { code?: string; confirmation?: { token?: string } } }
  if (ask.success || ask.error?.code !== 'CONFIRMATION_REQUIRED' || !ask.error.confirmation?.token) return ask
  return execute(name, { ...args, confirmationToken: ask.error.confirmation.token }, ctx)
}
