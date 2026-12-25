---
"@navwebmcp/server": minor
"@navwebmcp/bug-reporter-server": patch
---

Request bounds (security P3). `@navwebmcp/server`: `search` globs are matched by a linear matcher (`globMatcher`; `globToRegExp` now returns it, not a `RegExp`), `explore` and `describe_tool` answer each node once, the calls under one request share a result-size budget (`FANOUT.maxResultBytes`, refused with `FANOUT_LIMIT`), `$ref` substitution is held to 64 KB, MCP client names are capped, an impossible operation name is handled as `invalid_operation_name`, `registerAppsResources` takes a `meter` for view reads, and `jsonSize` / `jsonPreview` measure and preview values with bounded work. `@navwebmcp/bug-reporter-server`: an attachment upload checks its token and kind before reading the body, then reads it incrementally up to the limit (`readBytesCapped`).
