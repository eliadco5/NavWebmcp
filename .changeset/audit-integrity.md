---
"@navwebmcp/server": patch
"@navwebmcp/bug-reporter-server": minor
---

Audit completeness (security P10, protocol 3.13.1). Server: `execute()` records `invoke`'s targets' secure fields as `[SECURE]` at every depth, single, batch and nested. Bug reporter server: an optional `onAccess({ req, reportId, kind, allowed })` hook is told of every attachment download, allowed or refused, so the host can audit it; leaving it unset changes nothing.
