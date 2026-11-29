// Skills over MCP (NavWebMcp 2.9.0, io.modelcontextprotocol/skills): serves
// skills/navwebmcp-agent as skill://navwebmcp-agent/SKILL.md, through the MCP
// SDK's own Skills extension. skills/list and skills/get return the manifest
// (every file's SHA-256 and size), and resources/read serves the bytes the
// manifest was computed from. Server only.
import { SkillsExtension, memorySkillFiles, type SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import type { McpServer } from "@modelcontextprotocol/server";
import { SKILL_FILES } from "./files.generated";

export const SKILLS_EXTENSION_ID = "io.modelcontextprotocol/skills";
export const AGENT_SKILL_URI = "skill://navwebmcp-agent/SKILL.md";

/** Skill entries and files may be cached and shared for 5 minutes: they change only with a deploy. */
const CACHE = { ttlMs: 5 * 60_000, cacheScope: "public" as const };

let catalog: Promise<SkillCatalog> | undefined;

/** The catalog, built once per process from the files compiled into the bundle. */
export function skillCatalog(): Promise<SkillCatalog> {
  catalog ??= SkillsExtension.load(memorySkillFiles(SKILL_FILES), { cacheHint: CACHE, strict: true }).catch((err) => {
    catalog = undefined; // let the next request try again
    throw err;
  });
  return catalog;
}

/** Serve the skills on this (per-request) server. Must run before it connects. */
export async function attachSkills(server: McpServer): Promise<void> {
  (await skillCatalog()).attach(server);
}
