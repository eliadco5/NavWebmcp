---
"@navwebmcp/server": patch
---

The review of the 3.13.3 sync (protocol 3.13.4). `waitForOutcome(read, { nested })`: a wait inside a batch keeps the host's lock (the waits port is used only by a lone top-level call); `execute()` and the secure-field path pass it.
