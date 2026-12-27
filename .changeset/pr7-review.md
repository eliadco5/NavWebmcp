---
"@navwebmcp/server": minor
"@navwebmcp/bug-reporter": patch
"@navwebmcp/bug-reporter-server": minor
---

The review of the 3.13.2 sync (protocol 3.13.3). Server: `CallMeta.elicitation.siteDeclined` (the tokens whose approval page the user declined to open) replaces `siteAccepted`; a batch holding a dispatching operation that succeeded isn't sent to the client for approval; multi-select answers keep their number and boolean types (`coerce` is exported); `registerOperations` validates the whole batch before changing the registry, and changing the registry clears the discovery caches. Bug reporter: JWTs are found by a linear scan (also right after `-` or `_`); app patterns are used as given. Bug reporter server: `ReportStore.addAttachment` may return false (the report is gone or finalized), answered 409; an inline screenshot to a full attachment store answers 507.
