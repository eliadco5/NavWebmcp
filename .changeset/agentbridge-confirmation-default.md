---
"@navwebmcp/server": minor
---

AgentBridge: without an `onConfirmation` handler, a write the server wants confirmed is now refused (`CONFIRMATION_DENIED`) instead of approved, and the bridge warns once in the console. Pass `onConfirmation: "auto-approve"` to approve everything on purpose (tests, scripted pages).
