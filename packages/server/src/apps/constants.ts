// MCP Apps (io.modelcontextprotocol/ui, spec 2026-01-26), NavWebMcp 3.1.0;
// from the official SDK since 3.2.0.
export {
  /** The extension's identifier in client capabilities. */
  EXTENSION_ID as APPS_EXTENSION_ID,
  /** The MIME type of an Apps view: an HTML document. */
  RESOURCE_MIME_TYPE as APP_MIME_TYPE,
  /** The flat key some hosts still read (deprecated by the spec; the SDK's registerAppTool sends it alongside `_meta.ui`). */
  RESOURCE_URI_META_KEY as LEGACY_RESOURCE_URI_META_KEY,
} from "@modelcontextprotocol/ext-apps/server";
