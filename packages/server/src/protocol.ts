/**
 * The NavWebMcp wire protocol contract. Hand-maintained semver.
 *
 * NavWebMcp layers progressive tool disclosure, RBAC, and composite operations on
 * top of the W3C WebMCP draft. This package implements it.
 *
 * Not the package version, not the capability hash (capabilities.ts).
 * Versions the observable protocol surface only: the capability manifest shape, the
 * always-on meta-op signatures (8 navigation ops + 4 ui_* ops since 1.3.0), the UI
 * component kinds, the Result envelope, and the error-code vocabulary.
 * Adding, removing, or changing a business operation is NOT a protocol change — that
 * only moves the capability hash.
 *
 * Bump rules and history: the NavWebMcp CHANGELOG.md.
 */
export const PROTOCOL_NAME = "NavWebMcp";
export const PROTOCOL_VERSION = "2.14.0";

/** The normative spec this server conforms to (2.14.0): spec/SPEC.md, served at
 *  SPEC_PATH with its JSON Schemas under /spec/schemas/. Its version is the
 *  protocol version it describes. */
export const SPEC_VERSION = PROTOCOL_VERSION;
export const SPEC_PATH = "/spec/SPEC.md";

// How MCP tool results are written in their text block (NavWebMcp >= 2.3.0):
// "pretty" (2-space indented JSON, the default) or "compact" (no whitespace,
// fewer tokens). Chosen per connection with this header or `?format=` on the
// MCP URL, or per call with _meta["navwebmcp/format"]. structuredContent and
// _meta are the same either way.
export const FORMAT_HEADER = "x-navwebmcp-format";
export const TEXT_FORMATS = ["pretty", "compact"] as const;
export type TextFormat = (typeof TEXT_FORMATS)[number];
