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

/** A compiled glob: `test` answers whether a module path matches it. */
export interface GlobMatcher {
  test(path: string): boolean;
}

/** One segment ("*refund*", "?eservation") against one path segment, case-insensitive.
 *  The classic two-pointer wildcard match: linear in practice, at worst the
 *  product of the two lengths, never exponential (3.11.3). */
function segmentMatches(pat: string, text: string): boolean {
  let p = 0, t = 0, star = -1, mark = 0;
  while (t < text.length) {
    if (p < pat.length && (pat[p] === "?" || pat[p] === text[t])) { p++; t++; }
    else if (p < pat.length && pat[p] === "*") { star = p++; mark = t; }
    else if (star !== -1) { p = star + 1; t = ++mark; }
    else return false;
  }
  while (p < pat.length && pat[p] === "*") p++;
  return p === pat.length;
}

/**
 * Compile a glob over "module/path/function": "**" any number of segments
 * (zero included), "*" any run within a segment, "?" one character. A pattern
 * without a slash matches the last segment at any depth; a bare word w means
 * "**\/*w*". Case-insensitive.
 *
 * 3.11.3 (security P3): matched segment by segment, never through a regular
 * expression. The old translation to a backtracking RegExp made a short pattern
 * of many wildcards that can't match pin the event loop.
 */
export function globMatcher(pattern: string): GlobMatcher {
  if (!pattern.includes("/")) pattern = /[*?]/.test(pattern) ? `**/${pattern}` : `**/*${pattern}*`;
  const segs: string[] = [];
  for (const raw of pattern.toLowerCase().split("/")) {
    const seg = raw === "**" ? raw : raw.replace(/\*+/g, "*");
    if (seg === "**" && segs[segs.length - 1] === "**") continue; // "**/**" is "**"
    segs.push(seg);
  }
  return {
    test(path: string): boolean {
      const parts = path.toLowerCase().split("/");
      // reach[j]: the first i pattern segments can match the first j path segments.
      let reach = new Array<boolean>(parts.length + 1).fill(false);
      reach[0] = true;
      for (const seg of segs) {
        const next = new Array<boolean>(parts.length + 1).fill(false);
        if (seg === "**") {
          let any = false;
          for (let j = 0; j <= parts.length; j++) { any = any || reach[j]; next[j] = any; }
        } else {
          for (let j = 0; j < parts.length; j++) if (reach[j] && segmentMatches(seg, parts[j])) next[j + 1] = true;
        }
        reach = next;
      }
      return reach[parts.length];
    },
  };
}

/** @deprecated The name is kept for callers; it returns a GlobMatcher, not a RegExp (3.11.3). */
export function globToRegExp(pattern: string): GlobMatcher {
  return globMatcher(pattern);
}

export interface SearchResult {
  functions: (FnSummary & { module: string; path: string; score?: number; matchedOn?: SearchField[] })[];
  modules: ModuleNode[];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function searchTree(pattern: string, access: Access, ops: Operation<any, any>[]): SearchResult {
  const re = globMatcher(pattern);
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
