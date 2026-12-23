// What the host tells the always-on operations about itself: its name and
// module tree (explore, search), per-operation guidance and examples
// (describe_tool), and who the caller is and what time it is (getContext).
// Everything is optional; set it once at startup, before alwaysOnOperations().

import { configureRoles, type Role } from "./roles.js";
import type { OperationContext } from "./types.js";

/** One node of the module tree explore() walks: "reservation", "reservation.booking". */
export interface ModuleNode {
  path: string;
  title: string;
  description: string;
}

/** What describe_tool says about using an operation beyond its schemas. One short line each. */
export interface OpGuide {
  /** What the call changes. Every write should have one; reads change nothing. */
  sideEffects?: string;
  /** What must be true before calling it. */
  preconditions?: string;
  /** Likely next calls, as "operation: what to pass". */
  nextSteps?: string[];
  /** The operation that undoes it, where one exists. */
  compensatedBy?: string;
}

/** One example call, shown by describe_tool({ examples: true }). */
export interface OpExample {
  input: Record<string, unknown>;
  output: unknown;
}

export interface ServerConfig {
  /** The role ladder, lowest first. Default customer, support, admin. */
  roles?: readonly Role[];
  /** explore()'s overview: the platform's name and what it does. */
  platform: { name: string; description: string };
  /** The module tree. An operation's `module` is one of these paths. */
  modules: readonly ModuleNode[];
  /** describe_tool guidance, by operation name. */
  guides: Readonly<Record<string, OpGuide>>;
  /** describe_tool examples, by operation name. Loaded on first use, so a
   *  browser bundle that carries the registry needn't carry them. */
  examples?: () => Promise<Readonly<Record<string, OpExample>>>;
  /** getContext: BCP 47 locale for user-facing text. Default "en-US". */
  locale: string;
  /** getContext: the IANA timezone every date on the platform is in. Default "UTC". */
  timezone: string;
  /** getContext: the caller's id and display name, or null when unknown. */
  user?: (ctx: OperationContext) => { id: string; displayName: string } | null | undefined;
}

const DEFAULTS: ServerConfig = {
  platform: { name: "NavWebMcp server", description: "Use explore() to navigate the module tree and discover available functions." },
  modules: [],
  guides: {},
  locale: "en-US",
  timezone: "UTC",
};

declare global {
  // eslint-disable-next-line no-var
  var __navwebmcpConfig: ServerConfig | undefined;
}

/** Sets (merges) the server's configuration. */
export function configure(config: Partial<ServerConfig>): void {
  if (config.roles) configureRoles(config.roles);
  globalThis.__navwebmcpConfig = { ...serverConfig(), ...config };
}

export function serverConfig(): ServerConfig {
  return globalThis.__navwebmcpConfig ?? DEFAULTS;
}
