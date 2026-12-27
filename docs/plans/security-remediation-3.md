# Security remediation 3: the 2026-12-27 scan and the PR 9 review

The 2026-12-27 scan lists 14 open findings: 1 High, 4 Medium and 9 Low. Copilot's review of the
3.13.4 sync (priority-hospitality/NavWebmcp PR 9) adds 8 comments, which were marked "won't fix"
so the sync could merge. All 22 were checked against `master` at 3.13.4 (`c0c6996`): every one is
still present there. Five of the PR 9 comments are the same defect as a finding, or are fixed by
its fix.

The fixes come in six groups (the plan: `.claude/fix-plan-2026-12-27.md`). 3.13.5 holds S1–S4,
the state lock, webhook delivery, revocation reads and the audit trail. S5 (shared-state size and
pruning) and S6 (approvals list, UI relay, payBill, preview summaries, two PR 9 comments) follow in
the next pull request. Each item is tested first: the test was run red on the 3.13.4 code, then
the fix made it pass. `tests/unit/security-ledger.test.ts` keeps this table whole.

## The scan

| Row | Severity | Finding | Group | Status | Test |
|---|---|---|---|---|---|
| F1 | High | MCP approval and payment waits in a JSON-RPC batch still hold the instance-wide state lock for 20 seconds | S1 | Fixed in 3.13.5 | scan3-lock: "L1 (High): the waits of a JSON-RPC batch never hold the lock" |
| F2 | Medium | Re-taken state lock is never released when an MCP response finishes before the wait | S1 | Fixed in 3.13.5 | scan3-lock: "L2 (Medium, PR 9 #4): a lock taken again after a wait is always released" |
| F3 | Medium | Malformed Unicode in a booking name wedges webhook subscriptions and stalls everyone's retries | S2 | Fixed in 3.13.5 | redis-live: "W1: a record with a lone surrogate…" (both); scan3-webhooks: "W1 a subscription whose pass keeps failing does not hold the front of the due queue" |
| F4 | Medium | Audit masking of caller-written text reveals hidden internal operation names to admin agents | S4 | Fixed in 3.13.5 | scan3-audit: "A1 caller-written text never decides how a control event is shown to an agent" |
| F5 | Medium | Whole-state sections bounded per section at 2 MiB, but combined size unbounded by timeout; guests cannot be pruned | S5 | Open (S5) | — |
| F6 | Low | Rewritten audit redaction leaves emails and phone fragments that were previously masked | S4 | Fixed in 3.13.5 | scan3-audit: "A3 nothing of a contact the patterns did not see whole is stored" |
| F7 | Low | Undated remembered revocation record lets revoked service tokens through while Redis is unreadable | S3 | Fixed in 3.13.5 | scan3-records: "R1 an old remembered revocation never lets a newer token through an outage" |
| F8 | Low | A write that meets a held webhook lease can lose its delivery signal | S2 | Fixed in 3.13.5 | scan3-webhooks: "W2 a write that meets a held lease keeps its delivery signal"; redis-live: "W2: a pass's last word on its due marker…" |
| F9 | Low | Admin agents can see service ids in unmarked MCP-door and suppressed-summary audit events | S4 | Fixed in 3.13.5 | scan3-audit: "A2 every event about a service is hidden from an admin's agent" |
| F10 | Low | Approvals list drops requests silently when a per-record read times out | S6 | Open (S6) | — |
| F11 | Low | Scoped agent token can still enqueue UI commands for a component missing from the page snapshot | S6 | Open (S6) | — |
| F12 | Low | Timed-out payBill charge is never settled; a retry with a new payment method can charge the bill twice | S6 | Open (S6) | — |
| F13 | Low | Audit trail rollback undetected: head and high-water mark can be removed or reset | S4 | Fixed in 3.13.5 | scan3-audit: "A4 a trail whose marks were removed fails verification" |
| F14 | Low | Confirmation preview summaries put guests' free text in agents' view without the untrusted wrapper | S6 | Open (S6) | — |

F13: verification now fails on an unsigned head, and on a head above zero with no high-water mark.
Someone who can wipe every audit key in Redis at once still leaves nothing to compare against.
Only a copy kept outside the store covers that (`AUDIT_WEBHOOK_URL`, the off-platform sink).
`docs/management.md` and `docs/management-soc2.md` now say so, instead of promising that any
truncation is detected.

## The PR 9 review

| Row | Comment | Same as | Status | Test |
|---|---|---|---|---|
| P1 | A pass's retry copies its progress onto a new subscription with the same id | — | Fixed in 3.13.5 | scan3-webhooks: "W3 (PR 9 #1) a pass never carries its progress onto a new subscription with the same id" |
| P2 | `access-cap` remembers a broader cap without a limit during an outage | F7 | Fixed in 3.13.5 | scan3-records: "R2 (PR 9 #2) a remembered access cap grants nothing past the grace window" |
| P3 | The sibling count is checked before the save, during which a sibling can start | F1 | Fixed in 3.13.5 | scan3-lock: "L3 (PR 9 #3): the tool calls of one request run one at a time" |
| P4 | A slot taken again after a wait outlives the route's response with no release | F2 | Fixed in 3.13.5 | scan3-lock: "L2 (Medium, PR 9 #4): a lock taken again after a wait is always released" |
| P5 | Pruning reports success when hydration or the save failed | — | Open (S5) | — |
| P6 | Pending entries from 3.13.1 have no owner, so they are dropped silently | — | Fixed in 3.13.5 | scan3-webhooks: "W4 (PR 9 #6) a queued event from 3.13.1 that can no longer be placed is reported as a gap" |
| P7 | An inline screenshot stays stored when its report is refused | — | Open (S6) | — |
| P8 | A nested invoke that committed a write loses its result to the fanout budget | — | Open (S6) | — |
