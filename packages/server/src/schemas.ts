// Zod schemas of the always-on operations' inputs and outputs. The ones that
// name roles are factories: they read the role ladder when the operations
// are built (alwaysOnOperations()), after the host has configured it.

import { z } from "zod";
import { roles } from "./roles.js";
import { CREDIT_COST_DESCRIPTION } from "./credits-cost.js";
import type { ModuleNode } from "./config.js";
import type { FnSummary, ExploreNode } from "./modules.js";
import type { CapabilityManifestTool } from "./capabilities.js";

/** A bounded string. A factory, so every field gets its own instance (a shared
 *  instance would be emitted as a $ref by the MCP SDK's converter). */
export const ShortText = (max = 200) => z.string().max(max);

export const RoleSchema = () => z.enum(roles() as unknown as [string, ...string[]]);
export const PermissionSchema = z.enum(["read", "write"]);

export const ModuleNodeSchema = z.object({
  path: z.string().describe("Dot-path of the module, e.g. reservation.booking"),
  title: z.string(),
  description: z.string(),
});

export const FnSummarySchema = z.object({
  name: z.string(),
  title: z.string(),
  description: z.string(),
  permission: PermissionSchema,
  parallelSafe: z.boolean(),
  requiresConfirmation: z.boolean().optional(),
  credits: z.number().describe(CREDIT_COST_DESCRIPTION),
});

export const ExploreNodeSchema = z.object({
  path: z.string(),
  title: z.string(),
  description: z.string(),
  submodules: z.array(ModuleNodeSchema),
  functions: z.array(FnSummarySchema),
});

export const SearchFnSchema = FnSummarySchema.extend({
  module: z.string(),
  path: z.string().describe("Synthesized module/path/functionName"),
  score: z.number().optional().describe("With query: relevance, higher is better"),
  matchedOn: z.array(z.enum(["name", "title", "tags", "description", "module"])).optional()
    .describe("With query: the fields the words matched"),
});

export const CapabilityToolSchema = () => z.object({
  name: z.string(),
  title: z.string(),
  permission: PermissionSchema,
  roles: z.array(RoleSchema()),
  requiresConfirmation: z.boolean(),
  approval: z.enum(["client", "site"]).optional().describe("On a write that requires confirmation: client = the user approves through you (a form, a confirmationToken); site = only on this server's approval page (approvalUrl)"),
  idempotent: z.literal(true).optional().describe("Present on writes that accept idempotencyKey: retrying with the same key never writes twice"),
  credits: z.number().describe(CREDIT_COST_DESCRIPTION),
});

/** One entry of describe_tool's output. Errors are reported inline. */
export const DescribedToolSchema = () => z.object({
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  permission: PermissionSchema.optional(),
  roles: z.array(RoleSchema()).optional(),
  module: z.string().optional(),
  requiresConfirmation: z.boolean().optional(),
  approval: z.enum(["client", "site"]).optional().describe("On a write that requires confirmation: client = the user approves through you (a form, a confirmationToken); site = only on this server's approval page (approvalUrl)"),
  parallelSafe: z.boolean().optional(),
  idempotent: z.literal(true).optional().describe("Present on writes that accept idempotencyKey: retrying with the same key never writes twice"),
  credits: z.number().optional().describe(CREDIT_COST_DESCRIPTION),
  asks: z.array(z.string()).optional().describe("Fields you may leave out: the server asks for them (INPUT_REQUIRED, NavWebMcp >= 3.3.0)"),
  offers: z.array(z.string()).optional().describe("Optional fields the server shows the user once if you leave them out (INPUT_REQUIRED input.offer, NavWebMcp >= 3.7.0)"),
  inputSchema: z.record(z.string(), z.unknown()).optional().describe("JSON Schema of the function's input"),
  outputSchema: z.record(z.string(), z.unknown()).optional().describe("JSON Schema of the function's success data"),
  sideEffects: z.string().optional().describe("What it changes"),
  preconditions: z.string().optional().describe("Needed first"),
  nextSteps: z.array(z.string()).optional().describe("'operation: what to pass'"),
  compensatedBy: z.string().optional().describe("Undo operation"),
  examples: z.array(z.object({ input: z.record(z.string(), z.unknown()), output: z.unknown() })).optional()
    .describe("With examples: true"),
  error: z.enum(["UNKNOWN_TOOL", "FORBIDDEN"]).optional(),
  message: z.string().optional(),
  suggestions: z.array(z.string()).optional().describe("Did-you-mean names, for UNKNOWN_TOOL"),
});

// ── Compile-time drift guard: each schema must match its type ────────────────

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;
export type MetaSchemaTypeChecks = [
  Assert<Same<z.infer<typeof ModuleNodeSchema>, ModuleNode>>,
  Assert<Same<z.infer<typeof FnSummarySchema>, FnSummary>>,
  Assert<Same<z.infer<typeof ExploreNodeSchema>, ExploreNode>>,
  Assert<Same<Omit<z.infer<ReturnType<typeof CapabilityToolSchema>>, "roles">, Omit<CapabilityManifestTool, "roles">>>,
];
