// Client-safe: used by the browser capture (components) and the server handler.
import { AGENT_TOKEN_PREFIX } from "@/lib/constants";

/** 3.13.0 (security P9): this app's credential formats (agent, service and
 *  refresh tokens), removed from every report field by the server too. */
export const APP_SECRET_PATTERNS: readonly RegExp[] = [
  new RegExp(`\\b${AGENT_TOKEN_PREFIX}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_.-]{16,}`, "g"),
  /\bsvc\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_.-]{16,}/g,
  /\brt1\.[A-Za-z0-9]+\.[A-Za-z0-9_-]{16,}/g,
  /\bsec_[0-9a-f]{32}\b/g,
];

