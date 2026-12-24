# Security remediation: the 2026-12-24 scan

A security scan on 2026-12-24 reported 93 open findings: 3 Critical, 24 High, 38 Medium and
28 Low. It ran against a mirror at commit `8527d9a`, and every finding was confirmed again
on master `2ffd8ab` (3.11.0). This page tracks each one to the phase that fixes it and the
test that proves it. `tests/unit/security-ledger.test.ts` keeps the table whole.

Each phase is one branch and one PR, cut from the latest master and merged before the next
starts, with the full definition of done of the [roadmap](agent-protocol-roadmap.md#how-every-day-runs).
Every fix comes with a regression test that reproduces the report's attack and fails
without the fix.

| Phase | Theme | Findings | Status |
|---|---|---|---|
| P1 | Deployment posture: demo mode opt-in, no repository keys in production | 6 | Fixed in 3.11.1 |
| P2 | Identity, sign-in and CSRF | 8 | Fixed in 3.11.2 |
| P3 | Request bounds and amplification | 11 | Fixed in 3.11.3 |
| P4 | Shared state: quotas, growth, locking, merge | 19 | Fixed in 3.11.4 |
| P5 | Object-level authorization and deny enforcement | 9 | Fixed in 3.12.0 |
| P6 | Confirmations, approvals and the payment workflow | 5 | Fixed in 3.12.1 |
| P7 | Failing closed on Redis errors; secrets at rest | 5 | Fixed in 3.12.2 |
| P8 | Events and service lifecycle | 6 | Fixed in 3.12.3 |
| P9 | Untrusted content reaching agents | 12 | Fixed in 3.13.0 |
| P10 | Audit completeness and integrity | 12 | Fixed in 3.13.1 |

## Findings

In the report's order (severity, then as found).

| # | Severity | Finding | Category | Phase | Status | Test |
|---|---|---|---|---|---|---|
| 1 | Critical | SAML one-use record expires after 10 minutes while the assertion can still be valid | Capture-replay · CWE-294 | P2 | Fixed | identity-csrf: "SAML: an assertion is remembered as long as it could be accepted" |
| 2 | Critical | Seeded admin account with a published password still signs in when DEMO_MODE=false | Default credentials · CWE-1392 | P1 | Fixed | deployment-posture: "the published bob/password signs in only in demo mode" |
| 3 | Critical | Session and token signing falls back to a published secret in production without AUTH_SECRET | Hard-coded Cryptographic Key · CWE-321 | P1 | Fixed | deployment-posture: "no key from the repository in production" |
| 4 | High | One customer can book every slot; createReservation has no per-user limit | Missing booking limit · CWE-799 | P4 | Fixed | shared-state-bounds: "booking is bounded" |
| 5 | High | createReservation accepts impossible and unlimited dates, growing shared booking state for everyone | Uncontrolled resource consumption · CWE-770 | P4 | Fixed | shared-state-bounds: "past, impossible and beyond-horizon dates" |
| 6 | High | Support role can grow communications, shift notes, tasks and guests in shared state without limit | Uncontrolled resource consumption · CWE-770 | P4 | Fixed | shared-state-bounds: "the staff collections are bounded" |
| 7 | High | Forged same-site POST to admin routes registers an attacker-controlled service client | Cross-site request forgery · CWE-352 | P2 | Fixed | identity-csrf: "admin routes refuse forged same-site requests" |
| 8 | High | Unlimited self-service agent clients multiply every per-client gate, credit and stream limit | Uncontrolled resource consumption · CWE-770 | P4 | Fixed | shared-state-bounds: "agent clients per person" |
| 9 | High | Repeated wildcard paths in explore multiply one small request into a huge response | Resource amplification · CWE-405 | P3 | Fixed | request-bounds: "one request, one copy of the tree" |
| 10 | High | OAuth token, OAuth revoke and SAML ACS routes buffer request bodies of any size | Uncontrolled resource consumption · CWE-770 | P3 | Fixed | request-bounds: "bodies are capped by the bytes actually received" |
| 11 | High | Uncapped MCP client name is stamped into shared records and stalls every request | Uncontrolled resource consumption · CWE-770 | P3 | Fixed | request-bounds: "caller-supplied labels are capped where they are stored" |
| 12 | High | Uncapped JSON-RPC batches amplify unmetered resource reads on the MCP endpoint | Resource exhaustion · CWE-770 | P3 | Fixed | request-bounds: "MCP: … a batch of 21 is refused" |
| 13 | High | Unbounded load_tools state keyed by raw bearer token slows every request for all users | Uncontrolled resource consumption · CWE-770 | P4 | Fixed | shared-state-bounds: "per-token state" |
| 14 | High | In-page agent self-approves site-approval writes such as refunds by replaying confirmation tokens | Client-side enforcement · CWE-602 | P6 | Fixed | approvals-payments: #14 (and agentbridge: site approval opens the site's page) |
| 15 | High | updateGuestPreferences stores records for nonexistent guests, growing shared state without limit | Uncontrolled resource allocation · CWE-770 | P4 | Fixed | shared-state-bounds: "logCommunication and updateGuestPreferences refuse a guest that does not exist" |
| 16 | High | ID-JAG grant links a new IdP identity to another person's account by unverified email | Authentication bypass · CWE-290 | P2 | Fixed | ema: "account linking is earned" |
| 17 | High | UI relay wait inside /api/call holds the instance-wide state lock for seconds | Denial of service · CWE-412 | P4 | Fixed | shared-state-bounds: "no tab wait under the state lock" |
| 18 | High | ID-JAG groups are ignored for email-linked people, so revoked roles stay in force | Incorrect authorization · CWE-863 | P2 | Fixed | ema: "a linked account's token never exceeds the ID-JAG's groups" |
| 19 | High | $ref expansion lets a small batch serialise gigabytes of repeated results | Resource amplification · CWE-405 | P3 | Fixed | request-bounds: "$ref expansion has a budget", "logging does bounded work" |
| 20 | High | Attachment upload buffers an unbounded request body before checking the upload token | Uncontrolled Resource Consumption · CWE-770 | P3 | Fixed | bug-reporter-server: "attachment upload bounds" |
| 21 | High | Bug reports capture live agent bearer tokens shown on the Agent tab | Sensitive Data Exposure · CWE-200 | P9 | Fixed | bugreport/capture-secrets + untrusted-content: #21 |
| 22 | High | search glob pattern compiles to a catastrophically backtracking regular expression | Regular expression DoS · CWE-1333 | P3 | Fixed | request-bounds: "search globs match in bounded time" |
| 23 | High | Unauthenticated slow attachment upload holds the global shared-state lock | Improper Locking · CWE-667 | P4 | Fixed | bug routes take no state lock; shared-state-bounds: "bug reports" |
| 24 | High | updateGuestPreferences lets a customer overwrite any guest's allergy and preference record | Missing object-level authorization · CWE-639 | P5 | Fixed | object-authz: "updateGuestPreferences: another guest's record is refused" |
| 25 | High | Built-in demo accounts keep minting admin tokens by refresh after switching to SSO | Insufficient session expiration · CWE-613 | P1 | Fixed | oauth: "a built-in user's refresh and access token are refused once …" |
| 26 | High | Unauthenticated bench reset wipes business data when AUTH_MODE=idp and DEMO_MODE is unset | Missing Authentication · CWE-306 | P1 | Fixed | deployment-posture: "POST /api/bench/reset" |
| 27 | High | OAuth refresh chains never hit an absolute lifetime, so removed SSO users keep access | Insufficient session expiration · CWE-613 | P2 | Fixed | oauth: "a chain refreshed regularly stops at OAUTH_REFRESH_CHAIN_MAX_SECONDS", "claims source: … IDP_CLAIMS_MAX_AGE_SECONDS" |
| 28 | Medium | Agent audit view trusts caller-written text, hiding events and revealing internal operations | Reliance on untrusted input · CWE-807 | P9 | Fixed | untrusted-content: #28 |
| 29 | Medium | Downloads of bug report screenshots, replays and video are not audited | Insufficient logging · CWE-778 | P10 | Fixed | audit-integrity: #29 |
| 30 | Medium | Frozen or out-of-credit callers are refused at the door without an audit event | Insufficient logging · CWE-778 | P10 | Fixed | audit-integrity: #30 |
| 31 | Medium | Rejected bearer tokens at the MCP and service endpoints leave no audit event | Insufficient logging · CWE-778 | P10 | Fixed | audit-integrity: #31 |
| 32 | Medium | OAuth refresh, revocation and failed client authentication write no audit event | Insufficient logging · CWE-778 | P10 | Fixed | audit-integrity: #32 |
| 33 | Medium | Refused approvals, payments and role changes are unrecorded or audited as failures | Insufficient logging · CWE-778 | P10 | Fixed | audit-integrity: #33 |
| 34 | Medium | Anonymous sign-in failures append year-long audit events with no effective rate limit | Excessive logging · CWE-779 | P10 | Fixed | audit-integrity: #34 |
| 35 | Medium | Anonymous dynamic client registrations accumulate in Redis without expiry or cap | Uncontrolled resource consumption · CWE-770 | P4 | Fixed | shared-state-bounds: "dynamic client registration" |
| 36 | Medium | One service can flood its owner's approvals queue until pending requests disappear | Uncontrolled resource consumption · CWE-770 | P6 | Fixed | approvals-payments: #36; redis-live: approvals store dedupes and caps |
| 37 | Medium | AgentBridge approves confirmed writes automatically when onConfirmation is not supplied | Insecure default · CWE-1188 | P1 | Fixed | agentbridge: "without onConfirmation a confirmed write is refused" |
| 38 | Medium | Unregistered operation names with `\|` forge usage-metric dimensions and multiply metric fields | Improper input neutralization · CWE-140 | P3 | Fixed | request-bounds: "a | in an unregistered name forges no metric dimension" |
| 39 | Medium | MCP tool writes are lost when another request reloads shared state before their flush | Race condition · CWE-362 | P4 | Fixed | shared-state-bounds: "MCP: each tool call runs through the host runCall hook" |
| 40 | Medium | Audit queries return attacker-supplied text to admin agents without the untrusted wrapper | Prompt injection · CWE-1427 | P9 | Fixed | untrusted-content: #40 |
| 41 | Medium | Unlimited operation name is broadcast to all users' activity feed and kept in audit and metrics | Uncontrolled resource consumption · CWE-770 | P3 | Fixed | request-bounds: "a 60 KB operation name" |
| 42 | Medium | review_action and show_dashboard reveal hidden internal operations to public callers | Information disclosure · CWE-204 | P5 | Fixed | object-authz: "Apps tools answer a hidden operation like a made-up one" |
| 43 | Medium | getEntityHistory names whoever first touched a record id as its creator | Audit attribution spoofing · CWE-345 | P9 | Fixed | untrusted-content: #43 |
| 44 | Medium | /api/call accepts same-site cross-origin requests and treats them as a person's confirmed action | Cross-site request forgery · CWE-352 | P2 | Fixed | identity-csrf: "/api/call: only the site, and only its own UI is a person" |
| 45 | Medium | Concurrent agent call can replace the open confirmation dialog, redirecting the user's approval | Race condition · CWE-362 | P6 | Fixed | approvals-payments: #45 |
| 46 | Medium | UI snapshots are stored without a per-user limit and never evicted from memory | Uncontrolled resource consumption · CWE-770 | P4 | Fixed | shared-state-bounds: "a person keeps at most MAX_TABS_PER_USER snapshots" |
| 47 | Medium | In-page audit reports can be attached to arbitrary business records' history | Insufficient data authenticity · CWE-345 | P9 | Fixed | untrusted-content: #47 |
| 48 | Medium | SAML sign-in is not bound to the browser that started it, allowing login CSRF | Login CSRF · CWE-352 | P2 | Fixed | identity-csrf: "SAML: bound to the browser that started it" |
| 49 | Medium | queryAudit paging cursor reveals internal operation and service activity hidden from agents | Observable discrepancy · CWE-203 | P5 | Fixed | object-authz: "an agent's audit query is shaped only by what it may see" |
| 50 | Medium | Webhook event subscriptions keep delivering after the authorising agent token expires | Insufficient session expiration · CWE-613 | P8 | Fixed | events-lifecycle: #50 (both control paths) |
| 51 | Medium | Attacker-written repro.invoke calls are presented to admin agents as ready to run | Confused Deputy · CWE-441 | P9 | Fixed | untrusted-content: #51 |
| 52 | Medium | Deeply nested bug report data makes shared-state hydration fail for every request | Uncontrolled Recursion · CWE-674 | P4 | Fixed | shared-state-bounds: "a deeply nested report is refused"; shared-state isolation in hydrate/flush |
| 53 | Medium | Bug report bundles bloat the shared state loaded by every request | Uncontrolled Resource Consumption · CWE-770 | P4 | Fixed | bugreport/submit: "is not a shared-state section" |
| 54 | Medium | Bug report text reaches admin agents without the untrusted marking | Prompt Injection · CWE-1427 | P9 | Fixed | untrusted-content: #54 |
| 55 | Medium | Customer-written preference and reservation-name text reaches staff agents without the untrusted wrapper | Prompt injection · CWE-1427 | P9 | Fixed | untrusted-content: #55 |
| 56 | Medium | Any signed-in user can evict all bug reports and flood Jira | Missing Rate Limiting · CWE-799 | P4 | Fixed | shared-state-bounds: "submissions are limited per person" |
| 57 | Medium | getLoyaltyStatus exposes every guest's loyalty account to customers | Missing object-level authorization · CWE-639 | P5 | Fixed | object-authz: "%s: another guest is NOT_FOUND" (getLoyaltyStatus); rbac |
| 58 | Medium | Simulated payment gateway settles real bills when Stripe keys are missing in production | Insecure default · CWE-1188 | P1 | Fixed | deployment-posture: "payments: the simulated gateway only when chosen" |
| 59 | Medium | getGuestPreferences returns any guest's dietary and notes record to customers | Missing object-level authorization · CWE-639 | P5 | Fixed | object-authz: "%s: another guest is NOT_FOUND" (getGuestPreferences); rbac |
| 60 | Medium | Card number sent through invoke is stored unredacted in audit trail and activity feed | Sensitive data in logs · CWE-532 | P10 | Fixed | audit-integrity: #60 |
| 61 | Medium | Audit chain verification does not detect removal of the oldest or all events | Insufficient Integrity Check · CWE-354 | P10 | Fixed | audit-integrity: #61 |
| 62 | Medium | Confirmation previews send guests' free text to agents without the untrusted wrapper | Prompt Injection · CWE-1427 | P9 | Fixed | untrusted-content: #62 |
| 63 | Medium | Event reads and refused subscriptions leave no audit record | Insufficient logging · CWE-778 | P10 | Fixed | audit-integrity: #63 |
| 64 | Medium | Unauthenticated open redirect through /oauth/authorize error responses | Open redirect · CWE-601 | P2 | Fixed | oauth: "a self-registered external redirect gets the error on our page" |
| 65 | Medium | Unbounded client metadata cache lets anonymous callers exhaust server memory | Uncontrolled resource consumption · CWE-770 | P3 | Fixed | request-bounds: "client metadata documents" |
| 66 | Low | Event-log overflow is not reported as truncated, so flooding silently hides others' events | Silent event loss · CWE-223 | P4 | Fixed | shared-state-bounds: "events trimmed by count are reported as truncated" |
| 67 | Low | Guests, tasks and shift notes created on two instances share ids and get overwritten | Identifier collision · CWE-694 | P4 | Fixed | shared-state-bounds: "new guests, tasks, notes … get ids"; "both sides adding a different record" |
| 68 | Low | Merging instances discards other staff's guest communications when both logged one | Race condition · CWE-362 | P4 | Fixed | shared-state-bounds: "crmCommunications merge by commId" |
| 69 | Low | createTask reuses an existing task's id after a deletion and overwrites that task | Identifier collision · CWE-694 | P4 | Fixed | shared-state-bounds: "createTask after deletions never reuses" |
| 70 | Low | Revoking a service does not end its event webhook subscriptions | Insufficient session expiration · CWE-613 | P8 | Fixed | events-lifecycle: #70 |
| 71 | Low | Experimental webhook subscribe skips credits and the admin freeze on agents | Missing authorization · CWE-862 | P8 | Fixed | events-lifecycle: #71 |
| 72 | Low | Service tokens can subscribe to event webhooks on the experimental control path | Incorrect authorization · CWE-863 | P8 | Fixed | events-lifecycle: #72 (both control paths) |
| 73 | Low | CSV audit export neutralizes formulas only at the very start of a cell | CSV injection · CWE-1236 | P10 | Fixed | audit-integrity: #73 |
| 74 | Low | Restricted admins can mint service credentials for operations their organisation denies them | Incorrect authorization · CWE-863 | P5 | Fixed | object-authz: "an admin can't give a service an operation they are denied" |
| 75 | Low | Admin freeze of an agent is not enforced when the credit store answers slowly | Failing open · CWE-636 | P7 | Fixed | redis-fail-closed: #75 |
| 76 | Low | Revocations accepted during a Redis outage are never written to Redis and are lost | Failing open · CWE-636 | P7 | Fixed | redis-fail-closed: #76 |
| 77 | Low | Audit redaction leaves guest email addresses in error messages and search queries | Sensitive data in logs · CWE-532 | P10 | Fixed | audit-integrity: #77 |
| 78 | Low | Live bearer tokens are stored in clear text in shared Redis state | Cleartext credential storage · CWE-312 | P4 | Fixed | shared-state-bounds: "load_tools and Apps state are stored under a hash" |
| 79 | Low | Audit events are silently dropped from the durable trail under append contention | Insufficient logging · CWE-778 | P10 | Fixed | audit-integrity: #79 |
| 80 | Low | Used confirmation token is accepted again when its Redis one-use check times out | Fail-open error handling · CWE-636 | P7 | Fixed | redis-fail-closed: #80 |
| 81 | Low | MCP endpoint buffers DELETE request bodies without the size limit | Uncontrolled resource consumption · CWE-770 | P3 | Fixed | request-bounds: "MCP: a DELETE never has its body read" |
| 82 | Low | WebMCP tools advertise no untrusted content while returning guest-written comments | Prompt injection · CWE-1427 | P9 | Fixed | untrusted-content: #82 |
| 83 | Low | Module-limited agent token can query task counts through the user's open Tasks table | Incorrect authorization · CWE-863 | P5 | Fixed | object-authz: "a token limited to finance sees no tasks table" |
| 84 | Low | Captured network responses stay in the page after logout for the next user | Insufficient Session Cleanup · CWE-212 | P9 | Fixed | bugreport/capture-secrets: #84 |
| 85 | Low | Nested invoke returns guest and staff text unwrapped on wrapping MCP connections | Prompt injection · CWE-1427 | P9 | Fixed | untrusted-content: #85 |
| 86 | Low | Concurrent payBill calls charge the same bill twice | Race condition · CWE-367 | P6 | Fixed | approvals-payments: #86 |
| 87 | Low | Deleted or re-registered service keeps sending outcomes to its previous webhook | Incomplete cleanup · CWE-459 | P8 | Fixed | events-lifecycle: #87 |
| 88 | Low | Service webhook signing secrets are stored in plaintext in Redis | Cleartext storage · CWE-312 | P7 | Fixed | redis-fail-closed: #88 |
| 89 | Low | Admin REST routes ignore the organisation's per-operation denies | Incorrect authorization · CWE-863 | P5 | Fixed | object-authz: "admin REST routes follow the organisation's per-operation denies" |
| 90 | Low | Customers can cancel a checked-in or billed reservation, escaping the bill and locking the table | Improper Workflow Enforcement · CWE-841 | P5 | Fixed | object-authz: "cancelling follows the reservation life cycle" |
| 91 | Low | Revoked sessions and agent tokens are accepted again when the Redis read fails | Fail-open access control · CWE-636 | P7 | Fixed | redis-fail-closed: #91; credits-stress S12 |
| 92 | Low | Payment reported as failed on the page stays redeemable and can still be charged | Improper workflow enforcement · CWE-841 | P6 | Fixed | approvals-payments: #92 |
| 93 | Low | Events delivery ignores the IdP per-operation denies of the caller | Missing authorization · CWE-862 | P8 | Fixed | events-lifecycle: #93 |
