# Security remediation 2: the 2026-12-25 scan and the PR 6 review

The 2026-12-25 scan lists 70 open findings: 0 Critical, 2 High, 25 Medium and 43 Low. Of these:

- **21 are new**, found on the 3.13.1 code (the mirror's commit `405d4f7`).
- **5 are 2026-12-24 findings the scan checked again on 3.13.1 and found still open.**
- **44 are 2026-12-24 findings it did not check again.** Their evidence still points at the old
  commit `8527d9a`. Each was fixed in P1–P10 with a regression test
  ([the first ledger](security-remediation.md)); they are listed at the end with that test.

Copilot's review of PR 6 (`sync/eliad-3.13.1` → `main` on the mirror) adds 16 comments: 7 high and
9 medium.

All 42 open items (21 + 5 + 16) are fixed in 3.13.2, on one branch, in three commits by severity:
S1 for the Highs, S2 for the Mediums, S3 for the Lows. Each item has a regression test, written and
run red before its fix. `tests/unit/security-ledger.test.ts` keeps this table whole.

Most Redis-only behaviour is unit-tested against an in-memory Redis (`tests/helpers/fake-redis.ts`).
The Lua scripts run against a real Redis in `tests/integration/redis-live.test.ts`
(`npm run test:redis`): the trim watermark, the bug-report insert, webhook compare-and-set, and the
rate-limit expiry.

## The scan: open on 3.13.1

S rows are the scan's Highs and Mediums, L rows its Lows. Each row number is the finding's position
in the scan's severity order. S11, S14, L40, L42 and L65 are the five 2026-12-24 findings the scan
checked again.

| Row | Severity | Finding | Found | Status | Test |
|---|---|---|---|---|---|
| S1 | High | Audit redaction scans unlimited caller text, letting one user freeze the server or skip auditing | 2026-12-25 | Fixed in 3.13.2 | scan2-high: "S1 audit redaction is bounded whatever the caller sends" |
| S2 | High | MCP approval and payment waits now hold the instance-wide state lock for 20 seconds | 2026-12-25 | Fixed in 3.13.2 | scan2-high: "S2 MCP approval waits do not hold the instance-wide state lock" |
| S3 | Medium | Truncated argument preview lets callers tell hidden internal operations from made-up names | 2026-12-25 | Fixed in 3.13.2 | scan2-medium: "S3 a hidden internal operation is indistinguishable from a made-up name" |
| S4 | Medium | Retention pass signs a new floor over audit events deleted without authority | 2026-12-25 | Fixed in 3.13.2 | scan2-medium: "S4 the retention pass raises the floor only past events it verified as expired" |
| S5 | Medium | Result-size budget records a completed nested write as a failed operation in the audit trail | 2026-12-25 | Fixed in 3.13.2 | scan2-medium: "S5 the result-size budget never records a committed write as failed" |
| S6 | Medium | One anonymous caller can exhaust the global audit budget and hide everyone's denial events | 2026-12-25 | Fixed in 3.13.2 | scan2-medium: "S6 one anonymous source cannot spend everyone's audit budget" |
| S7 | Medium | Nested batch invoke still returns confirmation tokens to the in-page agent | 2026-12-25 | Fixed in 3.13.2 | scan2-medium: "S7 nested batch invoke never returns a confirmation token to the in-page agent" |
| S8 | Medium | Quadratic JWT regex in server-side bug report scrubbing blocks the event loop | 2026-12-25 | Fixed in 3.13.2 | bugreport/scan2-capture: "S8 secret scrubbing is linear on any report that passes the size limits" |
| S9 | Medium | One user can fill the bug report store and lock out all other reporters | 2026-12-25 | Fixed in 3.13.2 | scan2-medium: "S9 one reporter cannot fill the bug report store"; redis-live: "S9/L38" |
| S11 | Medium | Staff collections capped by count only; large whole-state sections can still slow or block all writes | 2026-12-24 | Fixed in 3.13.2 | scan2-medium: "S11 staff collections are bounded in bytes too" |
| S14 | Medium | In-page agent can self-approve client-approval writes by replaying tokens leaked via nested invoke | 2026-12-24 | Fixed in 3.13.2 | scan2-medium: "S7 …" (the server mints none below the top level) |
| L28 | Low | Audit verification reports a partly checked trail as intact, and the REST route cannot continue | 2026-12-25 | Fixed in 3.13.2 | scan2-low: "L28 audit verification: an unfinished check says so" |
| L29 | Low | Admin freeze of a person does not stop their agents opening event streams | 2026-12-25 | Fixed in 3.13.2 | scan2-low: "L29 a frozen person's agents open no event stream" |
| L30 | Low | A slow webhook receiver can hold up other subscribers' event deliveries after a write | 2026-12-25 | Fixed in 3.13.2 | scan2-webhooks: "L30 a slow receiver doesn't hold up other subscribers" |
| L31 | Low | Per-customer reservation limit is bypassed by concurrent requests on different server instances | 2026-12-25 | Fixed in 3.13.2 | scan2-low: "L31 the active-reservation limit is checked against the shared store" |
| L32 | Low | Admin agents can see service activity and internal operation names in unmarked audit events | 2026-12-25 | Fixed in 3.13.2 | scan2-low: "L32 an admin's agent sees no service management event" |
| L33 | Low | Webhook delivery pass overwrites the record, undoing a concurrent unsubscribe, secret rotation or refresh | 2026-12-25 | Fixed in 3.13.2 | scan2-webhooks: "L33 a delivery pass never undoes a concurrent unsubscribe or refresh"; redis-live: "L33" |
| L34 | Low | Same-origin check accepts Origin "null", so sibling-subdomain pages can still forge requests | 2026-12-25 | Fixed in 3.13.2 | scan2-low: "L34 Origin: null is refused on cookie-authenticated writes" |
| L35 | Low | Queued webhook events are sent without re-checking ownership or access after the subscriber loses rights | 2026-12-25 | Fixed in 3.13.2 | scan2-webhooks: "L35 a queued event is re-checked just before it is sent" |
| L36 | Low | Retrying a failed revocation during a Redis outage reports success without storing it | 2026-12-25 | Fixed in 3.13.2 | scan2-low: "L36 retrying a revocation during an outage never reports success" |
| L37 | Low | Revoked credential is accepted during the Redis outage grace window because revoked reads count as good | 2026-12-25 | Fixed in 3.13.2 | scan2-low: "L37 a revocation this instance has read keeps being honoured" |
| L38 | Low | Parallel bug report submissions push other users' reports out of the store | 2026-12-25 | Fixed in 3.13.2 | scan2-low: "L38 parallel bug report submissions…"; redis-live: "S9/L38" |
| L39 | Low | Event streams and webhooks ignore the ID-JAG access cap and use the linked account's role | 2026-12-25 | Fixed in 3.13.2 | scan2-low: "L39 a capped ID-JAG client is held to its groups" |
| L40 | Low | Frozen or out-of-credit callers refused on events/stream leave no audit event | 2026-12-24 | Fixed in 3.13.2 | scan2-low: "L29 …": "a frozen client on events/stream: the door refusal is audited too" |
| L42 | Low | Anonymous dynamic client registrations can be kept 30 days by one unauthenticated token request | 2026-12-24 | Fixed in 3.13.2 | scan2-low: "L42 naming a registered client at the token endpoint does not keep it" |
| L65 | Low | One user can evict others' bug-report attachments from the in-memory store | 2026-12-24 | Fixed in 3.13.2 | scan2-low: "L65 the in-memory attachment store never evicts other reports' attachments" |

## The PR 6 review (Copilot)

| Row | Severity | Comment | Status | Test |
|---|---|---|---|---|
| C1 | high | Parallel attachment uploads overwrite each other's metadata | Fixed in 3.13.2 | scan2-high: "C1 parallel attachment uploads…"; redis-live: "C1" |
| C2 | high | Cold cron instance: empty registry, in-memory event log, random cursor key | Fixed in 3.13.2 | scan2-high: "C2 /api/cron/webhooks on a cold instance" |
| C3 | high | `markOnce()` falls back to process memory when Redis fails: double payment claim | Fixed in 3.13.2 | scan2-high: "C3 payBill's per-bill claim fails closed…" |
| C4 | high | `resetDiagnostics` doesn't invalidate in-flight captures | Fixed in 3.13.2 | bugreport/scan2-capture: "C4 resetDiagnostics also drops captures still in flight" |
| C5 | high | Scenario target: marked descendants and labels leak | Fixed in 3.13.2 | bugreport/scan2-capture: "C5 a scenario step masks marked descendants and labels" |
| C6 | high | Secret scrub depth limit returns the subtree unredacted | Fixed in 3.13.2 | bugreport/scan2-capture: "C6 over-depth values are replaced" |
| C7 | high | Secret keys matched case-sensitively | Fixed in 3.13.2 | bugreport/scan2-capture: "C7 secret keys match whatever their case or separator" |
| C8 | medium | Bug-report route: clone tee plus capped read hangs instead of 413 | Fixed in 3.13.2 | scan2-medium: "C8 POST /api/bug-report with a chunked body over the cap" |
| C9 | medium | Cron time budget checked only after the drain | Fixed in 3.13.2 | scan2-medium: "C9 drainDue honours an absolute deadline"; scan2-webhooks: "C9 …" |
| C10 | medium | Signed-but-revoked cookie: redirect loop between /login and /approve | Fixed in 3.13.2 | scan2-medium: "C10 /login with a signed-but-revoked session cookie" |
| C11 | medium | Audit summary drain ignores the write budget | Fixed in 3.13.2 | scan2-medium: "C11 draining the suppression summaries is bounded" |
| C12 | medium | Phone regex: an ISO date before a phone hides the phone | Fixed in 3.13.2 | scan2-high: "C12 a date before a phone number does not hide the phone" |
| C13 | medium | Event trim watermark can move backwards across instances | Fixed in 3.13.2 | redis-live: "C13: the event trim watermark never moves backwards" |
| C14 | medium | Verification lease (3 s) shorter than the POST timeout (5 s) | Fixed in 3.13.2 | scan2-medium: "C14 one verification challenge per (principal, url) at a time" |
| C15 | medium | Live-client check not atomic with creation | Fixed in 3.13.2 | scan2-medium: "C15 agent-client creation reserves a slot atomically" |
| C16 | medium | Rate limit: INCR then PEXPIRE not atomic | Fixed in 3.13.2 | scan2-medium: "C16 INCR and the expiry are one atomic step"; redis-live: "C16" |

## Not checked again: fixed in P1–P10

These 44 findings are still listed as open by the 2026-12-25 scan, but only with evidence from the
old commit. Each row gives its row in the first ledger, the phase that fixed it, and its test.

| Severity | Finding | 2026-12-24 row | Fixed in | Test |
|---|---|---|---|---|
| Medium | Rejected bearer tokens at the MCP and service endpoints leave no audit event | #31 | P10 | audit-integrity: #31 |
| Medium | One service can flood its owner's approvals queue until pending requests disappear | #36 | P6 | approvals-payments: #36; redis-live: approvals store dedupes and caps |
| Medium | Unregistered operation names with `\|` forge usage-metric dimensions and multiply metric fields | #38 | Improper input neutralization · CWE-140 | Fixed |
| Medium | review_action and show_dashboard reveal hidden internal operations to public callers | #42 | P5 | object-authz: "Apps tools answer a hidden operation like a made-up one" |
| Medium | /api/call accepts same-site cross-origin requests and treats them as a person's confirmed action | #44 | P2 | identity-csrf: "/api/call: only the site, and only its own UI is a person" |
| Medium | UI snapshots are stored without a per-user limit and never evicted from memory | #46 | P4 | shared-state-bounds: "a person keeps at most MAX_TABS_PER_USER snapshots" |
| Medium | In-page audit reports can be attached to arbitrary business records' history | #47 | P9 | untrusted-content: #47 |
| Medium | queryAudit paging cursor reveals internal operation and service activity hidden from agents | #49 | P5 | object-authz: "an agent's audit query is shaped only by what it may see" |
| Medium | Attacker-written repro.invoke calls are presented to admin agents as ready to run | #51 | P9 | untrusted-content: #51 |
| Medium | Bug report bundles bloat the shared state loaded by every request | #53 | P4 | bugreport/submit: "is not a shared-state section" |
| Medium | Bug report text reaches admin agents without the untrusted marking | #54 | P9 | untrusted-content: #54 |
| Medium | Customer-written preference and reservation-name text reaches staff agents without the untrusted wrapper | #55 | P9 | untrusted-content: #55 |
| Medium | getLoyaltyStatus exposes every guest's loyalty account to customers | #57 | P5 | object-authz: "%s: another guest is NOT_FOUND" (getLoyaltyStatus); rbac |
| Medium | getGuestPreferences returns any guest's dietary and notes record to customers | #59 | P5 | object-authz: "%s: another guest is NOT_FOUND" (getGuestPreferences); rbac |
| Medium | Audit chain verification does not detect removal of the oldest or all events | #61 | P10 | audit-integrity: #61 |
| Medium | Confirmation previews send guests' free text to agents without the untrusted wrapper | #62 | P9 | untrusted-content: #62 |
| Low | Event-log overflow is not reported as truncated, so flooding silently hides others' events | #66 | P4 | shared-state-bounds: "events trimmed by count are reported as truncated" |
| Low | Guests, tasks and shift notes created on two instances share ids and get overwritten | #67 | P4 | shared-state-bounds: "new guests, tasks, notes … get ids"; "both sides adding a different record" |
| Low | Merging instances discards other staff's guest communications when both logged one | #68 | P4 | shared-state-bounds: "crmCommunications merge by commId" |
| Low | createTask reuses an existing task's id after a deletion and overwrites that task | #69 | P4 | shared-state-bounds: "createTask after deletions never reuses" |
| Low | Revoking a service does not end its event webhook subscriptions | #70 | P8 | events-lifecycle: #70 |
| Low | Experimental webhook subscribe skips credits and the admin freeze on agents | #71 | P8 | events-lifecycle: #71 |
| Low | Service tokens can subscribe to event webhooks on the experimental control path | #72 | P8 | events-lifecycle: #72 (both control paths) |
| Low | CSV audit export neutralizes formulas only at the very start of a cell | #73 | P10 | audit-integrity: #73 |
| Low | Restricted admins can mint service credentials for operations their organisation denies them | #74 | P5 | object-authz: "an admin can't give a service an operation they are denied" |
| Low | Admin freeze of an agent is not enforced when the credit store answers slowly | #75 | P7 | redis-fail-closed: #75 |
| Low | Revocations accepted during a Redis outage are never written to Redis and are lost | #76 | P7 | redis-fail-closed: #76 |
| Low | Audit redaction leaves guest email addresses in error messages and search queries | #77 | P10 | audit-integrity: #77 |
| Low | Live bearer tokens are stored in clear text in shared Redis state | #78 | P4 | shared-state-bounds: "load_tools and Apps state are stored under a hash" |
| Low | Audit events are silently dropped from the durable trail under append contention | #79 | P10 | audit-integrity: #79 |
| Low | Used confirmation token is accepted again when its Redis one-use check times out | #80 | P7 | redis-fail-closed: #80 |
| Low | MCP endpoint buffers DELETE request bodies without the size limit | #81 | P3 | request-bounds: "MCP: a DELETE never has its body read" |
| Low | WebMCP tools advertise no untrusted content while returning guest-written comments | #82 | P9 | untrusted-content: #82 |
| Low | Module-limited agent token can query task counts through the user's open Tasks table | #83 | P5 | object-authz: "a token limited to finance sees no tasks table" |
| Low | Captured network responses stay in the page after logout for the next user | #84 | P9 | bugreport/capture-secrets: #84 |
| Low | Nested invoke returns guest and staff text unwrapped on wrapping MCP connections | #85 | P9 | untrusted-content: #85 |
| Low | Concurrent payBill calls charge the same bill twice | #86 | P6 | approvals-payments: #86 |
| Low | Deleted or re-registered service keeps sending outcomes to its previous webhook | #87 | P8 | events-lifecycle: #87 |
| Low | Service webhook signing secrets are stored in plaintext in Redis | #88 | P7 | redis-fail-closed: #88 |
| Low | Admin REST routes ignore the organisation's per-operation denies | #89 | P5 | object-authz: "admin REST routes follow the organisation's per-operation denies" |
| Low | Customers can cancel a checked-in or billed reservation, escaping the bill and locking the table | #90 | P5 | object-authz: "cancelling follows the reservation life cycle" |
| Low | Revoked sessions and agent tokens are accepted again when the Redis read fails | #91 | P7 | redis-fail-closed: #91; credits-stress S12 |
| Low | Payment reported as failed on the page stays redeemable and can still be charged | #92 | P6 | approvals-payments: #92 |
| Low | Events delivery ignores the IdP per-operation denies of the caller | #93 | P8 | events-lifecycle: #93 |

## The PR 7 review (3.13.3)

The 3.13.2 sync (priority-hospitality/NavWebmcp PR 7) got 20 Copilot comments. Eight came from
the sync itself: it took downstream as a whole and dropped work already on the mirror. 3.13.3
merges the mirror's `main` back in. The other twelve are gaps in the 3.13.2 fixes, each closed
test first. Each test was seen failing on the PR 7 code: R4, R9, R11, R16 and R19 with the
mirror's files put back, and R12, R13 and R17 against a real Redis. R3 needed no test of its own:
the mirror's shared lock, now used, keeps no counter that could go wrong.

| Row | Comment | Source | Status | Test |
|---|---|---|---|---|
| R1 | Retention trims over a broken link and signs a floor past it | 3.13.2 gap | Fixed in 3.13.3 | pr7-review: "R1 retention stops at a broken link instead of trimming over it" |
| R2 | The first queued webhook event skips the fresh re-check after a gap POST | 3.13.2 gap | Fixed in 3.13.3 | pr7-webhooks: "R2 the first queued event is re-checked too, after a gap POST" |
| R3 | Client-quota release can drive the Redis counter below zero | 3.13.2 gap | Fixed in 3.13.3 | scan2-medium: "C15 agent-client creation reserves a slot atomically" (the mirror's shared lock keeps no counter) |
| R4 | IPv6 text checks miss private addresses such as `::ffff:7f00:1` | dropped mirror fix | Fixed in 3.13.3 | pr7-review: "R4 private IPv6 destinations are refused however they are written" |
| R5 | A save that fails is treated as done before yielding, reloading or reporting a booking | 3.13.2 gap | Fixed in 3.13.3 | pr7-review: "R5 nothing reloads over, or reports, changes that were not saved" |
| R6 | The booking lock is released with GET then DEL | 3.13.2 gap | Fixed in 3.13.3 | pr7-review: "R6 the booking lock is released only by its owner, atomically" |
| R7 | The JWT lookbehind and the app-pattern guard miss tokens right after `-` | 3.13.2 gap | Fixed in 3.13.3 | pr7-review: "R7 a JWT or app token right after a hyphen is still redacted" |
| R8 | One declined approval page denies every token in the batch | dropped mirror fix | Fixed in 3.13.3 | approvals: "a batch of two site approvals: declining to open one page does not deny the other" |
| R9 | A batch with a dispatcher that wrote is elicited and replayed | dropped mirror fix | Fixed in 3.13.3 | pr7-review: "R9 a batch holding a nested dispatcher that wrote is not replayed for an approval" |
| R10 | A duplicate later in a batch leaves earlier operations half-registered | dropped mirror fix | Fixed in 3.13.3 | server: "registers nothing when a batch fails halfway" |
| R11 | The approve page sets and deletes cookies while it renders | dropped mirror fix | Fixed in 3.13.3 | pr7-review: "R11 /approve/[id] uses the read-only live-session check" |
| R12 | Expired report ids still count as places in the store | 3.13.2 gap | Fixed in 3.13.3 | redis-live: "R12/R13: expired ids hold no place, and reports from before 3.13.2 get their owner back" |
| R13 | On upgrade, reports from 3.13.1 have no owner, so a full store refuses everyone | 3.13.2 gap | Fixed in 3.13.3 | redis-live: "R12/R13: …" |
| R14 | Displaced reports stay readable from the in-process copy | 3.13.2 gap | Fixed in 3.13.3 | pr7-review: "R14 a report Redis no longer holds is gone, whatever this instance remembers" |
| R15 | An unsubscribe during a pass leaves its due entry for ever | 3.13.2 gap | Fixed in 3.13.3 | pr7-webhooks: "R15 an unsubscribe during a pass leaves nothing due" |
| R16 | An inline screenshot to a full store throws instead of answering 507 | 3.13.2 gap | Fixed in 3.13.3 | pr7-review: "R16 an inline screenshot with the attachment store full is a structured refusal" |
| R17 | An upload that finishes after finalize is still added | 3.13.2 gap | Fixed in 3.13.3 | pr7-review: "R17 an upload that finishes after finalize is refused, not added"; redis-live: "R17" |
| R18 | Multi-select numbers and booleans come back as strings | dropped mirror fix | Fixed in 3.13.3 | approvals: "a multi-select of numbers or booleans gets them back as numbers or booleans" |
| R19 | Search and module discovery go stale after a registration | dropped mirror fix | Fixed in 3.13.3 | pr7-review: "R19 search finds an operation registered after the index was built" |
| R20 | e2e counts the opted-out webhook check as a failure | dropped mirror fix | Fixed in 3.13.3 | e2e: the conformance-kit check (scripts/e2e.mjs) |

Before Copilot saw it, the change got its own code review: 9 findings, 7 fixed and 2 noted. The
booking now checks its own section's save. `LockTimeout` is recognised. A second booking waits
for no lock under the instance's lock. The approve page survives a Redis outage, and a report
only one instance holds stays findable. The Cron stays daily (Vercel Hobby), and the mirror's
notes file is gone. Noted, not changed: the re-check before every webhook POST is the cost of L35's
fix criteria, and the bug-report insert script needs a single, non-cluster Redis.

## The PR 8 review (3.13.4)

The 3.13.3 sync (priority-hospitality/NavWebmcp PR 8) got 11 Copilot comments. All are on the
3.13.2/3.13.3 code; the mirror's `main` was already contained in downstream, so none came from
the sync. Q1–Q10 are fixed in 3.13.4, each test seen failing first. Q11 is answered: the
bug-report server's `withLock` hook existed only on the mirror's unreleased `main`, and never
shipped in a release from this repository.

| Row | Comment | Status | Test |
|---|---|---|---|
| Q1 | A stream's first reader uses the linked account's role for a capped ID-JAG client | Fixed in 3.13.4 | pr8-review: "Q1 a capped ID-JAG client is never given its linked account's role, even before the first re-check" |
| Q2 | A pass that finds the old client revoked deletes a subscription refreshed meanwhile | Fixed in 3.13.4 | pr8-webhooks: "Q2 a refresh during a pass survives the old client failing its re-check" |
| Q3 | A subscription created again with the same id restarts at revision 1, so a stale pass matches it | Fixed in 3.13.4 | pr8-webhooks: "Q3 a pass from an earlier subscription can't write over a new one with the same id" |
| Q4 | An unreadable access cap is treated as revoked and ends a valid subscription | Fixed in 3.13.4 | pr8-review: "Q4 a cap that can't be read right now is unavailable, not a revocation" |
| Q5 | Redis lost after the request loaded its state: the booking runs unguarded | Fixed in 3.13.4 | pr8-review: "Q5 Redis lost after the request loaded its state: the booking is refused" |
| Q6 | The booking lock falls back to this instance's order when SET NX fails | Fixed in 3.13.4 | pr8-review: "Q6 the booking lock must be a confirmed shared lease" |
| Q7 | A failed reload of the bookings is ignored | Fixed in 3.13.4 | pr8-review: "Q7 the booking runs only on a confirmed reload of the shared bookings" |
| Q8 | A wait inside a parallel batch gives up the lock while its siblings write | Fixed in 3.13.4 | pr8-review: "Q8 a wait inside a batch (siblings may be running) keeps the state lock" |
| Q9 | The record of local-only reports grows without bound and keeps removed ids | Fixed in 3.13.4 | pr8-review: "Q9/Q10 reports kept only on this instance" |
| Q10 | A report accepted while Redis was fully down is hidden once it is back | Fixed in 3.13.4 | pr8-review: "Q9/Q10 reports kept only on this instance" |
| Q11 | Removing the optional `withLock` hook breaks shared-store integrations | Answered | never in a release here; `addAttachment` (3.13.2) is the store hook |

Before Copilot saw it, the change got its own code review, which found 4 issues, all fixed. The
tool calls of one JSON-RPC batch share a lock token, so a wait gives the lock up only when it is
the request's only run. An unreadable cap in a deferred run is a retryable refusal. A stream
whose re-check can't be done right now ends as at its deadline. `terminate()` deletes first,
and tells the receiver only once that held.

