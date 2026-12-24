---
"@navwebmcp/server": patch
---

Fail closed when the shared store fails (security P7, protocol 3.12.2). `ConfirmationPort.consumeOnce` may answer `"unavailable"`, and `redeemConfirmationToken` then returns `"unavailable"`: `execute()` runs nothing and answers a retryable `HANDLER_ERROR`. Every approved site record is claimed through `claimRun` before it runs, whether or not it carries a recorded call.
