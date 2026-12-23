import { canAccess, type Access } from "./scope.js";
import type { Operation } from "./types.js";
import { creditCost } from "./credits-cost.js";
import { buildIndex, rank, type SearchIndex } from "./search/rank.js";
import { serverConfig, type ModuleNode } from "./config.js";

export type { ModuleNode };

/** search({ query }) ranks by these fields (NavWebMcp 2.8.0), in the order `matchedOn`
 *  lists them: a word in an operation's name says more than one in a sentence. */
const SEARCH_WEIGHTS = { name: 3, title: 2.5, tags: 2, description: 1, module: 0.75 } as const;
export type SearchField = keyof typeof SEARCH_WEIGHTS;

export interface FnSummary {
  name: string;
  title: string;
  description: string;
  permission: "read" | "write";
  parallelSafe: boolean;
  requiresConfirmation?: boolean;
  /** Credit cost of one call on its own (creditCost in credits-cost.ts). */
  credits: number;
}
export interface ExploreNode {
  path: string;
  title: string;
  description: string;
  submodules: ModuleNode[];
  functions: FnSummary[];
}
export interface PlatformManifest {
  app: string;
  description: string;
  modules: ModuleNode[];
}

// The module tree comes from the host: configure({ modules, platform }).
const defs = (): readonly ModuleNode[] => serverConfig().modules;

const byPathCache = new WeakMap<readonly ModuleNode[], Map<string, ModuleNode>>();
function moduleByPath(path: string): ModuleNode | undefined {
  const list = defs();
  let map = byPathCache.get(list);
  if (!map) { map = new Map(list.map((m) => [m.path, m])); byPathCache.set(list, map); }
  return map.get(path);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function effectiveParallelSafe(op: Operation<any, any>): boolean {
  if (op.parallelSafe !== undefined) return op.parallelSafe;
  return op.permission === "read";
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function fnSummary(op: Operation<any, any>): FnSummary {
  return {
    name: op.name, title: op.title, description: op.description,
    permission: op.permission, parallelSafe: effectiveParallelSafe(op),
    requiresConfirmation: op.requiresConfirmation,
    credits: creditCost(op),
  };
}

function isChildOf(childPath: string, parentPath: string): boolean {
  return childPath === parentPath || childPath.startsWith(parentPath + ".");
}

function directChildrenOf(parentPath: string): ModuleNode[] {
  return defs().filter((m) => {
    if (m.path === parentPath) return false;
    if (!isChildOf(m.path, parentPath)) return false;
    const rest = m.path.slice(parentPath.length + 1);
    return !rest.includes(".");
  });
}

function topLevelModules(): ModuleNode[] {
  return defs().filter((m) => !m.path.includes("."));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyOp = Operation<any, any>;
// Keyed by the ops array reference — self-clears between test realms without
// explicit invalidation. Not used for the dispatch name cache (that cache would
// see an empty Map because registry.push mutates the array in place).
let opsByModuleCache = new WeakMap<AnyOp[], Map<string, AnyOp[]>>();

function groupByModule(ops: AnyOp[]): Map<string, AnyOp[]> {
  const cached = opsByModuleCache.get(ops);
  if (cached) return cached;
  const map = new Map<string, AnyOp[]>();
  for (const op of ops) {
    if (op.alwaysOn || !op.module) continue;
    let bucket = map.get(op.module);
    if (!bucket) { bucket = []; map.set(op.module, bucket); }
    bucket.push(op);
  }
  opsByModuleCache.set(ops, map);
  return map;
}

function fnsForModule(path: string, access: Access, ops: AnyOp[]): FnSummary[] {
  return (groupByModule(ops).get(path) ?? [])
    .filter((op) => canAccess(access, op))
    .map(fnSummary);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function getNode(path: string, access: Access, ops: Operation<any, any>[]): ExploreNode | null {
  const mod = moduleByPath(path);
  if (!mod) return null;
  return {
    path: mod.path, title: mod.title, description: mod.description,
    submodules: directChildrenOf(path),
    functions: fnsForModule(path, access, ops),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function expandWildcard(pattern: string, access: Access, ops: Operation<any, any>[]): ExploreNode[] {
  if (pattern === "*") {
    return defs().map((m) => ({
      path: m.path, title: m.title, description: m.description,
      submodules: directChildrenOf(m.path),
      functions: fnsForModule(m.path, access, ops),
    }));
  }
  const base = pattern.slice(0, -2);
  return defs()
    .filter((m) => m.path !== base && isChildOf(m.path, base))
    .map((m) => ({
      path: m.path, title: m.title, description: m.description,
      submodules: directChildrenOf(m.path),
      functions: fnsForModule(m.path, access, ops),
    }));
}

export function globToRegExp(pattern: string): RegExp {
  // No slash: match against the function name (last segment) at any depth
  if (!pattern.includes("/")) {
    if (!/[*?]/.test(pattern)) {
      pattern = `**/*${pattern}*`; // bare keyword → **/*keyword*
    } else {
      pattern = `**/${pattern}`;   // e.g. *refund* → **/*refund*
    }
  }
  const segments = pattern.split("/");
  const parts: string[] = [];
  for (const seg of segments) {
    if (seg === "**") {
      parts.push(".*");
    } else {
      // Escape regex metachars except * and ?, which we handle ourselves
      const escaped = seg.replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]");
      parts.push(escaped);
    }
  }
  // When ** appears it already matches zero or more path segments including slashes,
  // so join with "/" but collapse any ".*/" or "/.*" boundary artifacts.
  const joined = parts.join("/")
    .replace(/\/\.\*\//g, "(?:/.*)?/")   // mid-path **
    .replace(/^\.\*\//,  "(?:.*/)?")     // leading **
    .replace(/\/\.\*$/, "(?:/.*)?");     // trailing **
  return new RegExp(`^${joined}$`, "i");
}

export interface SearchResult {
  functions: (FnSummary & { module: string; path: string; score?: number; matchedOn?: SearchField[] })[];
  modules: ModuleNode[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function searchTree(pattern: string, access: Access, ops: Operation<any, any>[]): SearchResult {
  const re = globToRegExp(pattern);
  const grouped = groupByModule(ops);

  const functions = ops
    .filter((op) => !op.alwaysOn && op.module && canAccess(access, op))
    .filter((op) => re.test(`${op.module!.replace(/\./g, "/")}/${op.name}`))
    .map((op) => ({
      ...fnSummary(op),
      module: op.module!,
      path: `${op.module!.replace(/\./g, "/")}/${op.name}`,
    }));

  const modules = defs()
    .filter((m) => re.test(m.path.replace(/\./g, "/")))
    .filter((m) => {
      for (const [modPath, bucket] of grouped) {
        if (isChildOf(modPath, m.path) && bucket.some((op) => canAccess(access, op))) return true;
      }
      return false;
    });

  return { functions, modules };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function platformManifest(access: Access, ops: Operation<any, any>[]): PlatformManifest {
  const visible = topLevelModules().filter((m) =>
    ops.some((op) => op.module && isChildOf(op.module, m.path) && !op.alwaysOn && canAccess(access, op))
  );
  const { name, description } = serverConfig().platform;
  return { app: name, description, modules: visible };
}

/** Drops the module grouping and ranked-search index built from an operations
 *  array. Both are keyed by array identity, which a push() doesn't change, so
 *  the registry calls this whenever it changes. */
export function invalidateDiscoveryCache(): void {
  opsByModuleCache = new WeakMap();
  opIndexCache = new WeakMap();
}

// ── Ranked search (2.8.0) ────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let opIndexCache = new WeakMap<Operation<any, any>[], SearchIndex<SearchField>>();
const moduleIndexCache = new WeakMap<readonly ModuleNode[], SearchIndex<SearchField>>();

/** The text a module contributes to its operations' search document: its own
 *  title and description, and its top-level module's title. */
function moduleText(path: string): string {
  const own = defs().find((m) => m.path === path);
  const top = defs().find((m) => m.path === path.split(".")[0]);
  return [own?.title, own?.description, top && top !== own ? top.title : undefined].filter(Boolean).join(". ");
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function opIndex(ops: Operation<any, any>[]): SearchIndex<SearchField> {
  let idx = opIndexCache.get(ops);
  if (!idx) {
    idx = buildIndex(ops.filter((op) => !op.alwaysOn && op.module).map((op) => ({
      id: op.name,
      fields: {
        name: op.name,
        title: op.title,
        tags: (op.tags ?? []).join(" "),
        description: op.description,
        module: moduleText(op.module!),
      },
    })), SEARCH_WEIGHTS);
    opIndexCache.set(ops, idx);
  }
  return idx;
}

/** search({ query }): operations ranked by how well they match an intent, with
 *  the fields each matched on; only those the role may call. The ranking itself
 *  doesn't depend on the role. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function rankedSearch(query: string, access: Access, ops: Operation<any, any>[], limit = 10): SearchResult {
  const byName = new Map(ops.map((op) => [op.name, op]));
  const visible = (name: string) => {
    const op = byName.get(name);
    return op !== undefined && canAccess(access, op);
  };
  const functions = rank(opIndex(ops), query, Number.MAX_SAFE_INTEGER)
    .filter((h) => visible(h.id))
    .slice(0, limit)
    .map((h) => {
      const op = byName.get(h.id)!;
      return {
        ...fnSummary(op),
        module: op.module!,
        path: `${op.module!.replace(/\./g, "/")}/${op.name}`,
        score: Math.round(h.score * 100) / 100,
        matchedOn: h.matchedOn,
      };
    });
  let moduleIndex = moduleIndexCache.get(defs());
  if (!moduleIndex) {
    moduleIndex = buildIndex(defs().map((m) => ({ id: m.path, fields: { title: m.title, description: m.description } })), SEARCH_WEIGHTS);
    moduleIndexCache.set(defs(), moduleIndex);
  }
  const grouped = groupByModule(ops);
  const modules = rank(moduleIndex, query, defs().length)
    .map((h) => defs().find((m) => m.path === h.id)!)
    .filter((m) => {
      for (const [modPath, bucket] of grouped) {
        if (isChildOf(modPath, m.path) && bucket.some((op) => canAccess(access, op))) return true;
      }
      return false;
    })
    .slice(0, 3);
  return { functions, modules };
}
