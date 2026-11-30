import { canAccess, type Access } from "@/lib/scope";
import type { Operation } from "@/lib/operations/types";
import { creditCost } from "@/lib/credits/policy";
import { buildIndex, rank, type SearchIndex } from "@/lib/search/rank";

/** search({ query }) ranks by these fields (NavWebMcp 2.8.0), in the order `matchedOn`
 *  lists them: a word in an operation's name says more than one in a sentence. */
const SEARCH_WEIGHTS = { name: 3, title: 2.5, tags: 2, description: 1, module: 0.75 } as const;
export type SearchField = keyof typeof SEARCH_WEIGHTS;

export interface ModuleNode {
  path: string;
  title: string;
  description: string;
}
export interface FnSummary {
  name: string;
  title: string;
  description: string;
  permission: "read" | "write";
  parallelSafe: boolean;
  requiresConfirmation?: boolean;
  /** Credit cost of one call on its own (lib/credits/policy.ts creditCost). */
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

// Flat module registry — add new modules here as the platform grows.
export const MODULE_DEFS: ModuleNode[] = [
  // Reservation
  { path: "reservation", title: "Reservation", description: "Create and manage table reservations, search availability, and handle cancellations." },
  { path: "reservation.availability", title: "Availability", description: "Search for open time slots by date and party size." },
  { path: "reservation.booking", title: "Booking", description: "Create and cancel reservations. Write operations — confirmation required for destructive actions." },
  { path: "reservation.search", title: "Search", description: "Look up existing reservations by ID or list all reservations for the current user." },
  { path: "reservation.admin", title: "Admin", description: "Cross-user reservation management. Available to support and admin roles only." },
  // CRM
  { path: "crm", title: "CRM", description: "Customer relationship management — guest profiles, preferences, loyalty status, and communication history." },
  { path: "crm.guests", title: "Guests", description: "Create and retrieve guest profiles, search by name or email." },
  { path: "crm.preferences", title: "Preferences", description: "Read and update guest dining preferences, dietary restrictions, and special notes." },
  { path: "crm.loyalty", title: "Loyalty", description: "View loyalty tier, point balance, and redemption history." },
  { path: "crm.communications", title: "Communications", description: "Log and retrieve guest communication history (calls, emails, notes). Support and admin only." },
  // Front Office
  { path: "frontoffice", title: "Front Office", description: "Day-of operations — check-in/check-out, current occupancy, shift notes, and walk-in handling." },
  { path: "frontoffice.checkin", title: "Check-In", description: "Process guest arrivals: confirm reservation, assign table, and mark as seated." },
  { path: "frontoffice.checkout", title: "Check-Out", description: "Close a table: generate bill summary and mark table as available." },
  { path: "frontoffice.occupancy", title: "Occupancy", description: "Real-time view of table occupancy and wait times." },
  { path: "frontoffice.shifts", title: "Shifts", description: "Shift handover notes and daily briefings. Support and admin only." },
  // Tasks
  { path: "tasks", title: "Tasks", description: "Operational task tracking — assign, update, and close tasks for staff across departments." },
  { path: "tasks.management", title: "Management", description: "Create, assign, and update tasks. Search open tasks by department or assignee." },
  { path: "tasks.assignments", title: "Assignments", description: "View tasks assigned to the current user; mark tasks as done." },
  // Housekeeping
  { path: "housekeeping", title: "Housekeeping", description: "Venue cleanliness — room/table status, cleaning schedules, and inspection logs." },
  { path: "housekeeping.status", title: "Status", description: "View current cleaning status for all tables and rooms." },
  { path: "housekeeping.schedule", title: "Schedule", description: "View today's cleaning schedule and mark items as completed." },
  { path: "housekeeping.inspections", title: "Inspections", description: "Log and retrieve inspection results. Support and admin only." },
  // Finance
  { path: "finance", title: "Finance", description: "Revenue and billing — daily summaries, payment records, refunds, and no-show fees. Admin only." },
  { path: "finance.revenue", title: "Revenue", description: "Daily and weekly revenue summaries by cover, category, and payment method." },
  { path: "finance.payments", title: "Payments", description: "Look up individual payment records and generate receipts." },
  { path: "finance.adjustments", title: "Adjustments", description: "Issue refunds, apply no-show fees, and log manual adjustments." },
  // Support
  { path: "support", title: "Support", description: "Product support — bug reports users filed from the in-app 'Report a bug' inspector. Admin only." },
  { path: "support.bugs", title: "Bug Reports", description: "List, read, and triage user bug reports, including captured console/network logs and the business calls needed to reproduce." },

  { path: "admin", title: "Admin", description: "Management and compliance — the audit trail, usage metrics, and who is connected (people and agents). Admin only." },
  { path: "admin.audit", title: "Audit", description: "Search the tamper-evident audit trail, get the full history of a record (who created or changed it: a person or an agent), and verify the trail's integrity." },
  { path: "admin.monitoring", title: "Monitoring", description: "Usage metrics: human vs agent activity, adoption, top operations, error rates and latency against the SLO." },
  { path: "admin.access", title: "Access", description: "Sign-in sessions and connected agent clients, and revoking them." },
];

const moduleByPath = new Map<string, ModuleNode>(MODULE_DEFS.map((m) => [m.path, m]));

const APP_INFO = {
  app: "AgentBridge Hospitality",
  description:
    "A full-service hospitality platform covering reservations, CRM, front-office operations, " +
    "task management, housekeeping, and finance. " +
    "Use explore() to navigate the module tree and discover available functions.",
};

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
  return MODULE_DEFS.filter((m) => {
    if (m.path === parentPath) return false;
    if (!isChildOf(m.path, parentPath)) return false;
    const rest = m.path.slice(parentPath.length + 1);
    return !rest.includes(".");
  });
}

function topLevelModules(): ModuleNode[] {
  return MODULE_DEFS.filter((m) => !m.path.includes("."));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyOp = Operation<any, any>;
// Keyed by the ops array reference — self-clears between test realms without
// explicit invalidation. Not used for the dispatch name cache (that cache would
// see an empty Map because registry.push mutates the array in place).
const opsByModuleCache = new WeakMap<AnyOp[], Map<string, AnyOp[]>>();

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
  const mod = moduleByPath.get(path);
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
    return MODULE_DEFS.map((m) => ({
      path: m.path, title: m.title, description: m.description,
      submodules: directChildrenOf(m.path),
      functions: fnsForModule(m.path, access, ops),
    }));
  }
  const base = pattern.slice(0, -2);
  return MODULE_DEFS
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

  const modules = MODULE_DEFS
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
  return { ...APP_INFO, modules: visible };
}

// ── Ranked search (2.8.0) ────────────────────────────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const opIndexCache = new WeakMap<Operation<any, any>[], SearchIndex<SearchField>>();
let moduleIndex: SearchIndex<SearchField> | undefined;

/** The text a module contributes to its operations' search document: its own
 *  title and description, and its top-level module's title. */
function moduleText(path: string): string {
  const own = MODULE_DEFS.find((m) => m.path === path);
  const top = MODULE_DEFS.find((m) => m.path === path.split(".")[0]);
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
  moduleIndex ??= buildIndex(MODULE_DEFS.map((m) => ({ id: m.path, fields: { title: m.title, description: m.description } })), SEARCH_WEIGHTS);
  const grouped = groupByModule(ops);
  const modules = rank(moduleIndex, query, MODULE_DEFS.length)
    .map((h) => MODULE_DEFS.find((m) => m.path === h.id)!)
    .filter((m) => {
      for (const [modPath, bucket] of grouped) {
        if (isChildOf(modPath, m.path) && bucket.some((op) => canAccess(access, op))) return true;
      }
      return false;
    })
    .slice(0, 3);
  return { functions, modules };
}
