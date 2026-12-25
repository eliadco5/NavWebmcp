---
"@navwebmcp/server": minor
"@navwebmcp/bug-reporter": minor
"@navwebmcp/bug-reporter-server": minor
---

Untrusted content (security P9, protocol 3.13.0). Server: `UntrustedAny()` marks a field of any shape; `wrapOutput` descends into `invoke` at every depth and wraps previews (`wrapError`, `wrapPreview`, an operation's `previewSchema`); the WebMCP `untrustedContentHint` follows marked fields; `OperationAudit` carries server-set `internal`, `internalOutput` and `service` markers; `ui_set_state`/`ui_action` keep only their declared output. Bug reporter: `data-bug-reporter-secret` elements are left out of every capture, `setSecretPatterns`/`scrubSecretText`/`scrubSecretValue` filter credentials, and `resetDiagnostics()` drops captured data and unfinished recordings. Bug reporter server: `secretPatterns` scrubs every report field before storing; `filterCalls` keeps only the derived calls the reporter could make.
