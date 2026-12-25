---
"@navwebmcp/server": patch
---

Confirmations and approvals (security P6, protocol 3.12.1). An in-page agent (`webmcp` channel) no longer skips a site approval: `AgentBridge` opens the site's approval page through its secure-input handler and re-sends the call with the token, instead of asking in the page's own dialog. The approvals port dedupes a service's identical waiting request (`reused`) and may throw `ApprovalQueueFull` past `SERVICE_MAX_PENDING_APPROVALS`; a service's dry run queues nothing. `checkRedeem` treats a secure-input session that already has an outcome as used.
