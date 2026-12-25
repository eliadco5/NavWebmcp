---
"@navwebmcp/server": minor
"@navwebmcp/bug-reporter-server": patch
---

Shared-state bounds (security P4). `@navwebmcp/server`: per-token state (`load_tools`, the Apps host answer) is stored under a one-way hash of the token (`tokenKey`, `sha256Sync`), never the token, and bounded; `registerMcpTools` takes `runCall` to run each tool call under the host's state lock; `EventLog.trimmedUpTo` lets a log report what its count limit removed. `@navwebmcp/bug-reporter-server`: Jira requests have a 10 s deadline.
