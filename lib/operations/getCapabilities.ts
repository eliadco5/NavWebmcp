import { defineOperation } from "./types";
import { ok } from "@/lib/result";
import { registry } from "./registry";
import { capabilityManifest } from "@/lib/capabilities";
import { z } from "zod";
import { CapabilityToolSchema } from "./schemas";
import { TokenScopeSchema, accessOf } from "@/lib/scope";
import { SPEC_PATH, SPEC_VERSION } from "@/lib/protocol";

export const getCapabilities = defineOperation({
  name: "getCapabilities",
  title: "Get Capabilities",
  description:
    "The tools this role may call, with protocolVersion (the contract) and capabilityHash (this role's tool set). " +
    "Cache on both; re-fetch when either changes.",
  permission: "read",
  roles: ["customer", "support", "admin"],
  alwaysOn: true,
  tags: ["meta"],
  inputSchema: {},
  outputSchema: {
    protocolVersion: z.string().describe("Semver of the NavWebMcp protocol contract"),
    capabilityHash: z.string().describe("8-hex content hash of this role's tool set"),
    count: z.number().int(),
    tools: z.array(CapabilityToolSchema),
    scope: TokenScopeSchema.optional().describe("This agent token's scope and limits, when it has one (2.10.0)"),
    spec: z.object({ version: z.string(), path: z.string() })
      .describe("The NavWebMcp spec this server conforms to, served at path on this origin (2.14.0)"),
  },
  async handler(_input, ctx) {
    return ok({ ...capabilityManifest(accessOf(ctx), registry), spec: { version: SPEC_VERSION, path: SPEC_PATH } });
  },
});
