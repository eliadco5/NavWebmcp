# GHCP review comments — PR #6

PR: https://github.com/priority-hospitality/NavWebmcp/pull/6 (`sync/eliad-3.13.1` → `main`)
Reviewer: Copilot. 16 inline comments (7 high, 9 medium).

| # | Sev | File | Issue | Fix |
|---|-----|------|-------|-----|
| 1 | high | `app/api/bug-report/[id]/attachments/[kind]/route.ts:13` | Parallel attachment uploads overwrite each other's metadata (read-modify-write on Redis SET). | Serialize per-report metadata update. |
| 2 | high | `app/api/cron/webhooks/route.ts:6` | Cold cron instance: registry empty, event log in memory, random cursor key. | Restore server initializer imports. |
| 3 | high | `lib/payments/claim-server.ts:7` | `markOnce()` falls back to process memory when Redis fails → double claim. | With REDIS_URL set, require confirmed SET NX; refuse payment otherwise. |
| 4 | high | `packages/bug-reporter/src/index.ts:32` | `resetDiagnostics` doesn't invalidate in-flight captures. | Capture generation; drop stale completions. |
| 5 | high | `packages/bug-reporter/src/scenario.ts:100` | `closest()` only; marked descendants and labels leak. | Mask marked elements + descendants for text and labels. |
| 6 | high | `packages/bug-reporter/src/secrets.ts:49` | Depth limit returns original subtree unredacted. | Replace over-depth subtree with marker. |
| 7 | high | `packages/bug-reporter/src/secrets.ts:52` | Secret keys case-sensitive (`Authorization`, `Cookie`). | Case-insensitive key match. |
| 8 | medium | `app/api/bug-report/route.ts:37` | Clone tee + capped read → hang instead of 413. | Read original once; pass buffered request. |
| 9 | medium | `app/api/cron/webhooks/route.ts:22` | Time budget checked only after drain. | Pass absolute deadline into drain. |
| 10 | medium | `app/login/page.tsx:24` | Signed-but-revoked cookie → redirect loop with `/approve/[id]`. | Use live-session check. |
| 11 | medium | `lib/audit/bounded.ts:52` | Summary draining ignores write budget. | Bound summary drain under budget. |
| 12 | medium | `lib/audit/redact.ts:57` | Phone regex eats ISO date + phone → leak. | Preserve date, redact phone in rest. |
| 13 | medium | `lib/events/index.ts:94` | Trim watermark can move backwards across instances. | Atomic monotonic update (Lua). |
| 14 | medium | `lib/events/webhooks/verify.ts:22` | 3 s lease < 5 s POST timeout. | Lease outlasts POST + cleanup. |
| 15 | medium | `lib/management/client-quota.ts:24` | Live-client check not atomic with creation. | Atomic slot reservation. |
| 16 | medium | `lib/rate-limit.ts:46` | INCR then PEXPIRE not atomic → immortal keys. | Atomic incr+expire. |

(7 high, 9 medium.)

## Full comment text

See each thread on the PR. Original bodies:

1. **Attachments route** — Removing serialization lets the reporter's normal parallel attachment uploads overwrite each other's metadata. `sendBugReport` uploads with `Promise.all`, while `addAttachment` reads a whole report and `updateBugReport` writes it back with Redis SET. Two uploads can both read the old attachment list, return success, and leave only the last attachment listed. Make the per-report metadata update atomic or serialize it across instances without holding a lock while reading upload bodies.
2. **Cron webhooks (init)** — On a cold cron instance, the removed initialization imports leave the operation registry empty, `eventLog()` using memory instead of Redis, and cursor signing using a process-local random key. Delivery reauthorization then rejects valid subscriptions because their reader operations are missing; any emitted cursors also cannot verify on the MCP instance. Restore these server initializers before draining.
3. **Payment claim** — `markOnce()` returns true from process-local memory when Redis is unreachable or its SET fails. If Redis fails after requests have hydrated shared state, two instances can therefore both claim the same bill and enter `payBill`'s charge/recording path, defeating the new per-bill exclusion. With REDIS_URL configured, require a confirmed shared SET NX and refuse the payment when that cannot be obtained.
4. **resetDiagnostics** — Clearing the buffers does not invalidate in-flight captures. A fetch started before logout can finish afterward, and capture.ts's response-clone callback will repopulate both the network log and lastData with the previous user's response. Track a capture generation and discard completions from before the reset so the next user's report cannot contain that data.
5. **Scenario target** — Checking only `closest()` still captures secrets in marked descendants when a parent button is clicked; target labels are also copied without masking. Arbitrary secrets that do not match a configured pattern can therefore enter the scenario and generated reproduction. Mask marked elements and descendants when collecting both text and labels, before truncating them.
6. **Secrets depth** — At the depth limit this returns the original object, including any password or token fields beneath it. The reusable bug-report server accepts unknown nested params/API values, so a report deeper than 40 levels bypasses secret redaction even though the app's separate route has a shallower limit. Replace over-depth subtrees with a redaction marker instead of returning them unchanged.
7. **Secrets case** — Secret-key matching is case-sensitive, so standard header names such as `Authorization` and `Cookie` are not redacted. For example, an `Authorization` value using Basic authentication is preserved because the text patterns only recognize Bearer, JWT and webhook credentials. Match secret keys case-insensitively before recursively scrubbing values.
8. **Bug-report route** — Reading a clone tees the body. For a chunked upload over the cap, `readTextCapped` awaits cancellation of that tee branch, but cancellation cannot settle until the original branch is consumed or cancelled. The original is not read until this await returns, so the request hangs instead of returning 413. Read the original once and pass a buffered replacement request to the handler.
9. **Cron time budget** — The time budget is checked only after `drainDue(20)` finishes. That function drains subscriptions sequentially, and even one subscription can perform 25 POSTs with five-second timeouts, exceeding this route's 60-second maximum before delivery state is saved. Propagate an absolute deadline into the drain and stop starting POSTs early enough to persist state before the function is terminated.
10. **Login page** — A signed cookie is not necessarily a live session. After revocation, `/approve/[id]` rejects it through `readSession()` and redirects here, but `userForSession()` still accepts its signature and redirects back, creating a redirect loop that prevents signing in again. Keep the live-session check used by the approval page.
11. **Audit bounded** — An allowed request drains every expired suppression entry without applying the global write budget to those summaries. After a flood from many sources, this can synchronously append thousands of audit events on one request despite the 300-per-minute limit, making the limiter itself amplify audit writes and delay authentication. Bound summary draining under the same write budget, or combine outstanding sources into a bounded summary.
12. **Audit redact** — The phone regex can consume a date and the phone number following it as one match. For example, `2026-12-25 212-555-1234` is returned unchanged because the match starts with an ISO date, leaking the phone number into the audit trail. Preserve only the date itself, then redact phone numbers in the remaining text.
13. **Events trim watermark** — The trim watermark can move backwards across instances: one writer can read an older `last`, pause, and overwrite a newer watermark after another writer has already trimmed further. Polling and webhook delivery compare cursors against this marker, so the lost events can go unreported. Compute the count trim and update a monotonically increasing watermark atomically, for example in Lua.
14. **Webhook verify lease** — This lease expires after three seconds, but `postSigned()` permits the verification POST to run for five seconds. A second subscription for the same principal and URL can therefore acquire the lease and send another challenge while the first is still running. Make the lease outlast the POST timeout plus cleanup time.
15. **Client quota** — The live-client check is separate from client creation. With 19 live clients and the default limit of 20, several parallel POSTs can all read 19, pass the hourly limit, and each create another client. Reserve a quota slot atomically with creation (and release it on failure), shared across the Agent tab and OAuth issuance paths; the hourly counter alone does not enforce the live-client cap.
16. **Rate limit** — If Redis accepts the first INCR but PEXPIRE fails (or the process exits between them), this window's key never expires. Later hits have counts greater than one and never retry expiration, while every new window creates another key. Set the expiration atomically with the increment to keep this shared rate-limit store bounded.

## Resolution status

See "Resolution" section appended after fixes.

## Resolution

All 16 addressed in the follow-up commit; regression tests in `tests/unit/pr6-review-fixes.test.ts`.

| # | Fix |
|---|-----|
| 1 | `ReportStore.withLock` (optional); `addAttachment` re-reads and updates the report under it. App: `withBugReportLock` (`lib/bugreports.ts`), in-process queue + Redis SET NX lease. Lock held only for get/update, not body read. |
| 2 | Restored `@/lib/operations`, `@/lib/events`, `@/lib/confirmation`, `@/lib/events/webhooks/install` imports in cron route. |
| 3 | `markOnce(..., { strict: true })`: with `REDIS_URL` set, no confirmed SET NX → refuse (local mark released). `payBill` claim uses it. |
| 4 | `generation` counter in capture state, bumped by `resetCapture`; stale fetch completions dropped. |
| 5 | `maskedText()` in `scenario.ts`: marked elements and descendants → `[redacted]` for text and labels, before truncation. |
| 6 | Over-depth subtree → `[redacted]`. |
| 7 | `isSecretKey()` lowercases keys. |
| 8 | Read original body once; handler gets a buffered `NextRequest`. |
| 9 | `drainDue`/`drainSubscription` take a deadline; no POST starts unless it can finish (5 s) before it. Cron budget 45 s. |
| 10 | Login uses `readSession` (live-session check). |
| 11 | At most 3 other-source summaries per request, each charged to the total audit budget. |
| 12 | Date kept, phone after it scrubbed on its own. |
| 13 | Lua script: count trim + watermark that only moves forward. |
| 14 | Verify lease 3 s → 10 s. |
| 15 | `recordClientWithinQuota` (`lib/management/client-quota.ts`): per-user lock (`lib/shared-lock.ts`), live count re-checked around creation. Used by Agent tab, OAuth code, ID-JAG. |
| 16 | INCR + PEXPIRE in one Lua script; also fixes keys that lost their expiry. |

Verification: `tsc --noEmit` clean; vitest 1850+ pass. `tests/unit/packages.test.ts` fails on a clean checkout too (`npm pack` output in this environment), unrelated.
