# Protocol changelog

Versions the **NavWebMcp wire protocol** (`PROTOCOL_VERSION` in `packages/server/src/protocol.ts`).
Not the app version (`package.json`) — the two are deliberately independent.

## When to bump

The protocol surface is: the capability manifest shape (`packages/server/src/capabilities.ts`), the
always-on meta-op names and input schemas (including the `ui_*` ops), the UI component
kinds and contract (`packages/server/src/ui/contract.ts`), the `Result` envelope
(`packages/server/src/result.ts`), and the error-code vocabulary.

| Bump | Trigger |
|---|---|
| MAJOR | Remove or rename a capability manifest field · remove/rename a meta-op or a required param · change the `Result` envelope · change the meaning of an existing error code · change confirmation semantics |
| MINOR | Add a capability manifest field · add a meta-op · add an *optional* param to a meta-op · add a new error code |
| PATCH | No observable wire change — descriptions, `AGENT_INSTRUCTIONS` wording, docs, internals |

**Not a protocol change:** adding, removing, or changing a *business* operation.
That moves `capabilityHash` only. `capabilityHash` is the registry-drift signal;
`PROTOCOL_VERSION` is the contract signal. Never bump one for the other.

Every `PROTOCOL_VERSION` change requires a heading here — enforced by
`tests/unit/protocol.test.ts`.

## 3.13.5

The 2026-12-27 security scan (14 findings) and the Copilot review of the 3.13.4 sync
([priority-hospitality/NavWebmcp PR 9](https://github.com/priority-hospitality/NavWebmcp/pull/9), 8
comments), groups S1–S4 (`docs/plans/security-remediation-3.md`). S5 and S6 follow. PATCH: no
capability field, meta-op, error code or Result shape changed.

- **The state lock (S1).** The tool calls of one JSON-RPC batch run one at a time under the route's
  lock, so a wait on a person (an approval page, a secure page) always gives the lock up; a batch
  of resent approvals no longer holds the instance (F1, High). A save that fails before a wait
  refuses the wait (`HANDLER_ERROR`, retryable) instead of waiting with the lock. A slot taken
  again after a wait always has an owner that gives it back, also when the route answered first
  (F2; PR 9 #3, #4).
- **Webhook delivery (S2).** Records are stored revision-first, so the Redis scripts never decode
  text a caller wrote (a lone surrogate in a booking name broke them; F3). A pass that throws moves
  its subscription later. A pass never erases a due marker written while it ran (F8). A new
  subscription under the same id keeps its own start and queue (PR 9 #1). A 3.13.1 queued event
  with no owner that is dropped is reported as a gap (PR 9 #6).
- **Revocation reads during an outage (S3).** A record from memory that refuses is honoured
  throughout an outage; one that would let the caller through, only within 30 s of the last
  successful read; of two copies the newer wins. Service revocations and access caps (F7; PR 9 #2).
- **Audit (S4).** Masking for agents reads only the fields where the server names operations,
  never caller text (F4). Every service event is hidden from an admin's agent (F9). Redaction
  drops the value the scan limit cuts through, masks every address of a joined run, and leaves no
  digit of a phone list (F6). Verification fails on an unsigned head or a missing high-water mark
  (F13).

## 3.13.4

The Copilot review of the 3.13.3 sync ([priority-hospitality/NavWebmcp PR 8](https://github.com/priority-hospitality/NavWebmcp/pull/8)),
11 comments (`docs/plans/security-remediation-2.md`, Q1–Q11): all on 3.13.2/3.13.3 code, none
from the sync. PATCH: no capability field, meta-op, error code or Result shape changed.

- **Access.** A capped ID-JAG client keeps its capped role when a stream first reads the log (it
  briefly used the linked account's). An access cap that can't be read right now is "try again",
  never "revoked": event re-checks retry, bearer authentication answers a retryable refusal,
  deferred runs refuse retryably, and a stream ends as at its deadline.
- **The state lock.** A wait gives up the instance's lock only when it is the request's only run:
  never inside a batch (`invoke`) or beside the other tool calls of one JSON-RPC batch, whose
  writes a reload could otherwise overwrite.
- **Bookings with Redis configured.** A customer booking needs Redis, a confirmed shared lock
  (no fallback to this instance alone) and a confirmed reload of the bookings; otherwise it is
  refused, retryably.
- **Webhooks.** A pass that finds the old client revoked ends the subscription only at the
  revision it read, so one refreshed meanwhile is kept, and the receiver is told only after the
  delete held. A subscription created again with the same id starts its revisions past any
  earlier one, so a stale pass can't write over it.
- **Bug reports.** Every report accepted in memory with Redis configured (Redis down or failing)
  is remembered as this instance's, and forgotten again with it.

## 3.13.3

The Copilot review of the 3.13.2 sync ([priority-hospitality/NavWebmcp PR 7](https://github.com/priority-hospitality/NavWebmcp/pull/7)),
20 comments (`docs/plans/security-remediation-2.md`, R1–R20). PATCH: no capability field, meta-op,
error code or Result shape changed.

- **The mirror's own work is merged back.** The 3.13.2 sync took downstream as a whole and dropped
  what had been fixed on the mirror (8 of the 20 comments): IPv6 destinations are classified by
  their bytes (`::ffff:7f00:1` is private); one declined approval page no longer denies the
  batch's others; a batch holding a dispatcher that may have written isn't replayed for an
  approval; typed multi-select answers; registry batches are all-or-nothing and discovery caches
  are cleared when it changes; the approve page reads the session read-only; e2e allows the
  opted-out webhook check; a shared cross-instance lock (`lib/shared-lock.ts`), under which agent
  clients are now created (no counter to go negative).
- **Gaps in the 3.13.2 fixes, closed test first (12 comments).** Retention stops at a broken link
  instead of trimming over it. Every queued webhook event is re-checked before its POST, the first
  too, and an unsubscribe during a pass leaves nothing due. Saves report whether they happened:
  nothing gives up the lock or reloads over unsaved changes, and a customer booking whose own
  save fails is undone and refused (retryable); a second booking for the same person while one is
  in progress is refused at once rather than waiting under the instance's lock. JWTs are found by
  a linear scan, after `-` or `_` too, and app patterns are used as given. The bug-report insert
  drops expired ids and backfills the owners of reports from 3.13.1; Redis's answer stands over an
  instance's copy (except a report Redis never took); an attachment entry is added only to a report
  that still exists and is open; an inline screenshot to a full store gets the same 507 as an
  upload.
- **A review of this change before Copilot's** (the in-repo code review): the booking checks its
  own section's save, `LockTimeout` is recognised, the approve page survives a Redis outage, the
  daily Cron stays daily on Vercel Hobby, and the mirror's notes file isn't kept at the root.

## 3.13.2

The 2026-12-25 security scan and the Copilot review of the 3.13.1 sync
(`docs/plans/security-remediation-2.md`): 2 High, 7 Medium and 12 Low new findings, 5 findings of
the 2026-12-24 scan found still open on 3.13.1, and 16 review comments (7 high, 9 medium). Each has a
regression test written, and seen failing, before its fix. PATCH: no capability field, meta-op,
error code or Result shape changed (`verifyAuditChain`'s `problem` can now be `incomplete`).

- **Nothing a caller sends can stall the instance or skip the audit trail.** Audit redaction cuts
  each string before any pattern runs, the email and phone patterns are linear, and a failure inside
  redaction still records the call with its content omitted. Bug-report secret scrubbing is linear
  too (a JWT, or an app's pattern, can't start inside a run of token characters).
- **No wait on a person holds the state lock.** A retried MCP call waiting for the approval page or
  the secure page, and a call waiting for another request's run, gives the instance's lock up for
  the wait (a new waits port in `@navwebmcp/server`) and reloads the stores after.
- **Confirmations.** The in-page agent gets no confirmation token below the top level or from a dry
  run, decided in `execute()` (the route's own scrub now walks the whole result). A hidden internal
  operation is answered like a made-up name whatever the arguments' size or order.
- **Writes are recorded as they happened.** A committed write past the result-size budget is
  recorded and answered as done; only reads are dropped.
- **Shared stores fail closed and stay consistent across instances.** A payment claim (and every
  one-use mark) needs a confirmed shared `SET NX` when `REDIS_URL` is set. Parallel attachment uploads
  keep every entry (a hash field per kind). Agent-client slots are reserved atomically. A customer's
  bookings are decided on the shared store under a per-person lock. Rate-limit counts and their
  expiry are one `MULTI`. The event trim watermark only moves forward (one script). Webhook records
  are saved only at the version a delivery pass read, so an unsubscribe or a refresh during a pass
  stands. "Already revoked" is answered only from the shared store, and a revocation read once is
  honoured through the outage grace window.
- **Bounded growth.** One reporter holds at most a share of the bug-report store
  (`MAX_REPORTS_PER_REPORTER`, 10), inserted atomically without displacing anyone else's; the
  in-memory attachment store refuses when full instead of evicting. Whole-state collections are
  bounded in bytes (`MAX_SECTION_BYTES`, default 2 MiB), shown in the health check with their
  ceiling, and an admin can prune old communications, notes and inspections
  (`POST /api/admin/records/prune`). Registered OAuth clients are kept only after a grant that
  succeeded.
- **Access is re-checked where it is used.** A webhook event is checked against the subscriber as
  they are just before each POST (owner and audience kept with it); every matching subscription is
  marked due before any POST, so a slow receiver can't hold others up; drains take an absolute
  deadline. A person's freeze refuses `events/stream` (and is audited); an open stream ends at its
  next re-check. ID-JAG access caps apply wherever the person is worked out again. `Origin: null` is
  refused on cookie-authenticated writes. `/login` uses the live-session check (no redirect loop).
- **Audit integrity.** A verification step that stops early answers `ok: false`, `problem:
  "incomplete"`; a continuation proves it links to the step before and checks the head; the REST
  route and the admin UI run to completion. Retention raises the signed floor only past events it
  verified as expired. The bounded audit writer never spends the shared budget on a source's
  refused events, keeps anonymous and known callers apart, and drains summaries as one event.
  Service management events are marked for every writer; details naming internal operations are
  masked for agents.
- **The bug reporter.** In-flight captures are dropped after `resetDiagnostics`; marked descendants
  and labels are masked in scenario steps; over-deep values are replaced; secret keys match
  whatever their case (`Authorization`, `Set-Cookie`, `X-Api-Key`). An oversized chunked report
  gets 413 instead of hanging. The cron sweep sets up the server itself on a cold instance.

## 3.13.1

Security phase P10 (the 2026-12-24 scan, `docs/plans/security-remediation.md`): audit completeness
and integrity, 12 findings. PATCH: no protocol field, code or Result shape changed
(`verifyAuditChain` gains an optional `fromSeq` and the `problem`, `resumeFrom` and `undelivered`
outputs).

- **What wasn't recorded now is.** Refusals at the door for credits or a freeze (MCP and
  `/api/call`; the ledger's refused count now rises once whichever path refused); rejected bearer
  tokens at `/api/mcp` and `/api/service/*` (why, and the agent client or service when the
  signature checks out; never the token); OAuth refreshes, revocations and every refused token or
  revocation request, all with the caller's IP and user agent; route refusals (a non-admin
  deciding a service's request, a role switch while it's off, an SSO session that lost access);
  every events request (poll, stream open and close, subscribe, unsubscribe; webhook host, never
  the secret); and every bug-report attachment download, allowed or refused (the package's new
  `onAccess` hook).
- **Bounded, not flooded.** Anonymous and repeated events (failed sign-ins, forged tokens,
  refusals of one caller, empty polls) are written at most 5 a minute per source and 300 in total;
  the rest are counted into `audit.suppressed` summary events. The first of each window is always
  written. The bound never depends on the submitted username.
- **One outcome mapping.** `DENIAL_CODES` and `outcomeForReason()` decide `denied` vs `failure`
  for every route: someone who may not decide an approval or payment is denied; an expired,
  unknown or decided item is a failure.
- **No card numbers, emails or phone numbers in the trail.** `invoke`'s targets' secure fields are
  `[SECURE]` at every depth; a Luhn-valid card number is masked in any string of the trail and the
  activity feed; email addresses and phone numbers are masked in any string of an event; the guest
  conflict errors name the field, not its value.
- **The trail can't be cut back unnoticed.** The head is signed with its sequence number, a signed
  high-water mark only rises, and a retention trim records a signed floor; verification fails on
  a rolled-back or unsigned head, a deleted stream or a prefix removed outside retention. It runs
  page by page in constant memory and resumes from `resumeFrom`.
- **Contention never drops an event.** Appends retry with backoff far past realistic concurrency;
  events kept in memory while Redis is down are written to the durable chain, in order, once it
  can be, and until then counted in `/api/admin/health` (`audit.undelivered`) and in verification.
- **CSV export:** every cell is quoted and no formula can start at a cell's beginning (after
  whitespace or control characters) or after a comma, semicolon or tab.

## 3.13.0

Security phase P9 (the 2026-12-24 scan, `docs/plans/security-remediation.md`): untrusted content and
the integrity of what agents are shown, 12 findings. MINOR: more output fields arrive as
`{ untrusted }` on wrapping MCP connections (a confirmation preview's data, names, audit inputs, bug
reports), operations may declare a `previewSchema`, and `UntrustedAny` marks a field of any shape
(SPEC 10.3.2). `/api/call`, the UI and `?untrusted=plain` keep plain strings.

- **Wrapped wherever it travels.** `wrapOutput` descends into `invoke` at every depth (single and
  batch, any mix) and wraps errors' and dry runs' `preview.data` through the operation's
  `previewSchema` (all strings when it has none); data the server can't tie to an operation has
  all its strings wrapped. The cancel previews now hold only what a person needs to recognise the
  reservation (no provenance stamps).
- **More fields marked.** Reservation names and front-desk `guestName`, `dietaryRestrictions`,
  `seatingPreference`, task titles, communication subjects, inspection notes and adjustment
  reasons; in the audit trail, `input` and `output` at any depth (`UntrustedAny`), `action`,
  `reason`, `userAgent` and agents' self-declared names; session and client `userAgent`, `label`
  and agent names; and every reporter-sent field of `getBugReport` and `listBugReports`. A
  registry test fails when an output field named like a free-text input is left unmarked.
- **The WebMCP hint follows the marks:** `untrustedContentHint` is true for any operation with a
  marked field in its output, at any depth.
- **The agent view of the audit trail decides on server-set markers** (`internal`,
  `internalOutput`, `service`, recorded by `execute()` and the control-event writers), never on
  names or text a caller wrote. A page's relayed `ui_*` answer is reduced to the operation's
  declared output (or refused) and never sets an event's target.
- **In-page audit reports** must satisfy the named operation's strict input schema (an extra
  record-id key is a 400), get no business target, and are rate-limited (120 a minute).
- **`getEntityHistory` names a creator only from evidence:** the record's own stamp, or a
  server-observed, successful, non-dry-run call of an operation that creates that kind of
  record; otherwise `createdBy` is absent. Client-reported events are kept apart (at most 50)
  so they can't push the server's own out of the 500-event window.
- **Bug reports.** Elements marked `data-bug-reporter-secret` (the agent token and command, a
  new restricted token) are left out of the DOM replay and screenshots and masked in the picked
  element (also through a parent) and in recorded steps; credential-shaped text and secret keys
  are scrubbed from everything captured, in the browser and again on the server
  (`secretPatterns`); the replayable `calls` and `repro.invoke` keep only reads the reporter
  could make (`filterCalls`), and `getBugReport` presents them as the reporter's untrusted data
  for a person to review. The page drops everything captured when the signed-in user or role
  changes, and on sign-out (`resetDiagnostics`). Tokens that may already be in issues filed
  before this release should be revoked.

## 3.12.3

Security phase P8 (the 2026-12-24 scan, `docs/plans/security-remediation.md`): events and the
service life cycle, 6 findings. PATCH: no field, code or Result shape changed (SPEC 13.4.7, 13.4.9,
13.4.10 state what was always meant).

- **A webhook grant never outlives its token.** `refreshBefore` is at most the expiry of the
  token that created or last refreshed the subscription, on both control paths, and that is what
  the client is told; delivery ends a grant whose token has expired. Refreshing with a newer token
  extends it. So no subscription outlasts the agent client its owner sees and can revoke.
- **Services don't hold event subscriptions.** One caller mapping (`lib/events/viewer.ts`) for
  every events method on both control paths: a service token is refused (`-32024`) before any
  slot, verification request or record, and delivery ends a subscription stored for a service.
  Revoking or deleting a service also removes every subscription under its identity, so the admin
  list no longer shows it.
- **The experimental control path is metered.** With `EVENTS_WEBHOOK_CONTROL=experimental`,
  `events/subscribe` and `events/unsubscribe` are admitted by credits and the freeze first
  (`-32025` when refused, nothing sent or stored) and settled after, as on the default path.
- **A deleted or re-minted service gets nothing at its old webhook.** Deleting a service client
  removes its webhook; registering or minting again without `webhook` drops the previous one
  unless `keepWebhook: true`; delivery skips a webhook set before the service was last revoked.
  The admin listing and the register, mint and revoke responses say whether a webhook is active
  and where (origin and path; never the secret or a query).
- **Events follow the organisation's per-operation denies.** Each event type names the read
  operations that expose its data; it is listed, subscribable and delivered only while the
  caller, with their current grants, denies and token scope, may call one of them, scoped token
  or not. Stream re-checks and the check before each webhook delivery re-resolve the person
  (demo mode, SSO groups, the permissions platform), so a deny added later ends both.

## 3.12.2

Security phase P7 (the 2026-12-24 scan, `docs/plans/security-remediation.md`): what happens when
Redis fails, and secrets at rest, 5 findings. PATCH: no field, code or Result shape changed. With
`REDIS_URL` set, a decision every instance must see now fails closed when Redis can't be read or
written; without it, nothing changes.

- **A revoked credential is never accepted because Redis can't be read.** Sessions, agent tokens,
  OAuth codes and refreshes and service tokens are checked against Redis; when it doesn't answer,
  only a credential this instance checked successfully within `REVOCATION_GRACE_SECONDS` (60) is
  accepted, others are refused retryably (`UNAUTHENTICATED` with retry for MCP, as for an
  unreachable permissions platform; `temporarily_unavailable` 503 for OAuth; a signed-out page for
  a session, its cookie kept). A revocation this instance made is always refused here.
- **A revocation Redis didn't take is never reported as done.** The admin routes and the
  `revokeAgentClient`/`revokeSession` operations answer `503`/retryable `HANDLER_ERROR`, the audit
  trail records a failure, and OAuth revocation answers 503 (RFC 7009 §2.2.1); this instance
  refuses the credential meanwhile.
- **A freeze an instance has seen stays in force while Redis is slow.** The last override read
  from Redis is kept and used by the fallback ledger. A policy change Redis didn't take is
  refused (`503`), audited as a failure; a lifted freeze is lifted here only once Redis has it.
- **A used confirmation token is never accepted because Redis timed out.** A token's first use
  needs Redis to confirm it (`SET NX`); a check that fails or is late runs nothing and answers a
  retryable `HANDLER_ERROR`; a token this instance accepted stays refused here whatever Redis
  does. Every approved site record, with a recorded call or not (a dry run's), runs at most once
  through its own claim, which also refuses when the store doesn't answer.
- **Service webhook signing secrets are sealed at rest**, as event-subscription secrets are
  (AES-GCM, key derived from `AUTH_SECRET`); a record stored in clear before is sealed on first
  use, with the same secret, so deliveries keep verifying.
- `scripts/credits-stress.mjs` S12 checks that a credential never checked before an outage is
  refused during it, retryably, without a 5xx.

## 3.12.1

Security phase P6 (the 2026-12-24 scan, `docs/plans/security-remediation.md`): confirmations,
approvals and the payment workflow, 5 findings. PATCH: no field, code or Result shape changed;
an in-page agent's site-approved writes now wait for the site, as SPEC 9.2.5 always meant.

- **An in-page agent can't approve a site-approved write itself.** Only a person's own clicks in
  the UI (`x-navwebmcp-channel: ui`) skip the site's approval page; a call on the `webmcp`
  channel gets `approvalUrl` like an agent on MCP, and its token runs nothing until the person
  approved on the page. The page's bridge opens that page (its secure-input popup) instead of
  its own dialog, then re-sends the call with the token. `/api/call` no longer hands an in-page
  agent a confirmation token inside `invoke` results or dry runs, where no dialog asked the person.
- **A second confirmation can't replace the dialog on screen.** The page queues requests to
  confirm (`lib/confirm-queue.ts`); a click settles exactly the request it was shown for, an
  agent's request says so, and its buttons wait a moment before they take a click.
- **One service can't flood its owner's approvals.** A request identical to one still waiting
  (service, operation, arguments) returns that same approval (`actionId`, `approvalUrl`); past
  `SERVICE_MAX_PENDING_APPROVALS` (default 20) waiting requests, `RATE_LIMITED`; a service's dry
  run queues nothing. Decided requests leave the owner's list and the service's count; the list
  shows the newest 100 and, when the store can't be read, says so instead of "nothing waiting".
- **Two `payBill` calls can't charge twice.** A bill is claimed (on every instance) before the
  gateway is contacted, and the gateway's idempotency key is the bill and attempt, so a second
  call is refused (`INVALID_STATE`) and a retry after a timeout can't charge again. A gateway
  timeout or server error now says the outcome is unknown and the card may have been charged,
  never "nothing was charged"; only a definite refusal frees the bill for a new attempt.
- **A payment shown as failed can't be redeemed later.** A secure-input session with a stored
  outcome is used up: its ref returns that outcome, never a new charge. The server's own run of
  a deferred call resolves the person as every entry point does (demo mode, SSO groups and the
  permissions platform), for the refusal and for the role and principal it runs with.

## 3.12.0

Security phase P5 (the 2026-12-24 scan, `docs/plans/security-remediation.md`): who may see or
change what, 9 findings. MINOR: the UI component contract gains an optional `operation` field
(SPEC 4.5). No error code or Result shape changed.

- **A customer reaches only their own guest record.** `getLoyaltyStatus`, `getGuestPreferences`
  and `updateGuestPreferences` give a customer only the guest linked to them (the one whose id
  is their user id, the link `getBillSummary` and `payBill` already use); any other id is
  `NOT_FOUND`, the same as a guest that doesn't exist, also in a dry run and inside `invoke`.
  Staff, services that list the operation and the `hostVipGuest` composite are unaffected.
- **Cancelling follows the life cycle.** A checked-in, checked-out or billed reservation can't be
  cancelled, by its owner or an admin (`INVALID_STATE`), in the preview and where the store
  changes, so no table or unpaid bill is left pointing at a reservation that no longer exists.
- **`review_action` and `show_dashboard`** answer an operation hidden from the caller (an
  internal one) exactly like a name that doesn't exist, titles included.
- **An agent's audit query** leaves hidden events out inside the query (`AuditQuery.visible`),
  so the page fills with what it may see and `nextBeforeSeq` always points at one of them; a
  query matching only hidden events answers like one matching nothing. `getEntityHistory` too.
- **Admin REST routes follow per-operation denies.** Each is authorised like its operation twin
  (`ADMIN_ROUTE_TWINS` in `lib/management/guard.ts`: role, grants, denies; a deny wins), and so is
  a bug-report attachment download (`getBugReport`). Refusals are audited as before. Routes with
  no twin need the admin role (docs/management.md lists them).
- **An admin can delegate only what they may do.** Minting a service token or registering a
  service client refuses any operation the admin is denied, and audits the refusal.
- **UI components and token scope.** A component may name the `operation` whose data it shows
  (the Tasks table: `searchTasks`). A caller that may not call it (a token scoped to finance,
  say) doesn't see it in `ui_list`, and `ui_get_state`, `ui_set_state` and `ui_action` on it are
  `FORBIDDEN` (`details[].path: "scope"`), with nothing relayed to the page.

## 3.11.4

Security phase P4 (the 2026-12-24 scan, `docs/plans/security-remediation.md`): what callers
can add to the shared stores is bounded, ids are unique across instances, merges keep both
sides, and nothing waits on a person, a tab or a slow body while holding the instance's state
lock. 19 findings. PATCH: no meta-op, manifest field, Result shape or error code changed;
two admin operations are added (`releaseUserReservations`, `deleteBugReport`: `capabilityHash`
moves).

- **Booking.** A customer holds at most `MAX_ACTIVE_RESERVATIONS` (default 10) active
  reservations, counted per user across all their agents and batches (`RESERVATION_LIMIT`).
  A slot exists only for a real calendar date from today (`BOOKING_PAST_DAYS`, default 0) to
  `BOOKING_HORIZON_DAYS` (default 180) ahead, so slot ids can't grow the store; `IsoDate`
  refuses impossible dates. Reservations older than `RESERVATION_RETENTION_DAYS` (30) leave the
  shared section; it holds at most `MAX_RESERVATIONS` (5,000). New admin op
  `releaseUserReservations` cancels one user's pending reservations in one confirmed, audited
  step.
- **Staff collections** (guests, tasks, shift notes, communications, inspections, adjustments)
  each have a maximum (`MAX_*`); past it a write is refused with `LIMIT_REACHED` naming it.
  `logCommunication` and `updateGuestPreferences` refuse a guest that doesn't exist.
  `GET /api/admin/health` shows each shared-state section's size.
- **Ids.** Guests, tasks, shift notes, communications, inspections and adjustments get random
  ids (`g_<12 hex>`…) instead of a count of the collection, which two instances (or a deletion)
  turned into the same id. `createTask` never replaces a task.
- **Merging.** Two instances that both added a different record under one key keep both (the
  other under a new key), instead of mixing them. Arrays of records keyed by another field
  (`crmCommunications` by `commId`) merge record by record, and an array with no key is never
  replaced wholesale.
- **Agent clients.** A person may hold at most `MAX_AGENT_CLIENTS_PER_USER` (20) live agents and
  create `MAX_AGENT_CLIENTS_PER_HOUR` (30), on every path (the Agent tab, an OAuth code, an
  ID-JAG). On MCP, their agents together have one in-flight bound
  (`CREDITS_MAX_INFLIGHT_PERSON`, 24; each agent client keeps its own 8) and at most
  `EVENTS_MAX_STREAMS_USER` (10) open streams, and an admin's freeze of the person (`h:<userId>`)
  stops every one of them.
- **Per-token state** (`load_tools`, which clients are Apps hosts) is stored under a one-way hash
  of the token, never the token, at most 5,000 entries; sections saved before this, which hold
  raw tokens, are not read back. A signed value verifies only in the exact form the server
  issued (base64url decoding was lenient, so one token could be many strings).
- **The state lock.** An MCP tool call runs under its own state lock, reload and save (the
  route's lock could end before the tool ran, and another request's reload then lost its
  write). A `ui_*` call waits on a tab outside the lock, on `/api/call` too; under a held lock a
  relay wait doesn't wait at all; a person waits on at most `UI_RELAY_MAX_WAITS` (3) tabs at once.
  The bug-report routes take no state lock (reports have their own keys now), and Jira requests
  have a 10 s deadline. A section that can't be serialised no longer fails every request.
- **UI snapshots.** At most 16 tabs per person; expired snapshots, queues and results are
  removed from memory and Redis, not just skipped; the snapshot and relay routes are rate
  limited per person.
- **Bug reports** live in their own Redis keys, not in the shared state every request loads. At
  most 50, each at most 512 kB as stored; a new report displaces only its own reporter's oldest,
  and a reporter with none is refused (no one can push out everyone else's). Submitting (10 an
  hour) and finalising (20) are limited per person, a report's data may nest at most 32 levels,
  and each report is finalised (sent to Jira) once. New admin op `deleteBugReport`.
- **Dynamic client registration.** Each registration is its own record: unused, it expires after
  an hour; used, it is kept 30 days more each time. Registrations are counted atomically, per
  address (10 an hour) and overall (500). Service clients are listed apart, and a store that
  can't be read is an error, not a partial list.
- **Events.** The count limit (`EVENTS_MAX_PER_TYPE`) trims exactly and remembers the newest
  position it removed (`EventLog.trimmedUpTo`); a cursor before it gets `truncated: true`, and a
  webhook its gap notice, whatever its age.
- **Running locally:** `npm run start:demo` raises `MAX_ACTIVE_RESERVATIONS` and the agent-client
  limits for the e2e and stress scripts, which book and connect far more as alice than one
  person may; set them to test the limits.

## 3.11.3

Security phase P3 (the 2026-12-24 scan, `docs/plans/security-remediation.md`): what one small
request can make the server do is bounded, 11 findings. PATCH: no meta-op input schema,
manifest field, Result shape or error code changed.

- **`search` globs can't pin the event loop.** They are matched segment by segment with a
  linear wildcard matcher (`globMatcher`), never through a backtracking regular expression; a
  short pattern of many wildcards that can't match used to block the instance. The documented
  globs give the same results. `globToRegExp` is kept and returns the matcher.
- **One request, one copy of the tree.** `explore` with an array answers a repeated path once,
  and a path a wildcard in the same request covers gets `{ path, error: "Already in '*'…" }`
  instead of being expanded again; `describe_tool` describes each name once.
- **A request's results have a budget.** The calls under one top-level call may produce at most
  4 MB of results together (`FANOUT.maxResultBytes`); past it, the rest get `FANOUT_LIMIT`,
  including parallel calls that finish past it. A nested `invoke` is charged up front like the
  same calls sent flat.
- **`$ref` expansion has a budget.** A dependent call's arguments, every repeated reference
  counted, may be at most 64 KB once filled in, measured before anything is built; over it,
  `DEPENDENCY_FAILED`.
- **Logging does bounded work.** The activity feed and error masking measure and preview a
  call's input and output with `jsonSize` / `jsonPreview` (new in `@navwebmcp/server`), which
  stop at their cap and keep a fresh copy: a value that would serialise to hundreds of megabytes
  costs no more than a small one.
- **Caller-supplied labels are capped where they are stored.** An operation name that is not an
  identifier of at most 128 characters is handled, audited and counted as `invalid_operation_name`
  (`UNKNOWN_TOOL`). The MCP client's self-declared name and version are cut to 100 and 50
  characters before the actor, records, the software register or the audit trail see them; every
  audit event caps its action, ids, agent name, user agent and target.
- **Metric labels can't be forged.** Every unregistered name (and an internal one the caller
  can't see) is counted as `unknown`, so a `|` in a name no longer sets the other dimensions,
  and the number of metric fields is bounded by the registry. The memory fallback keeps a
  bounded number of buckets.
- **MCP transport.** A JSON-RPC batch holds at most 20 messages (`-32600` otherwise). No method
  reads a body beyond the cap, and only a POST's is read at all (a DELETE's never). Every request
  that asks for something, not only `tools/call`, meets the credits door; a read of an MCP Apps
  view is charged like a read call (`registerAppsResources({ meter })`), and the view document is built
  once per origin.
- **Bodies are capped by the bytes received**, whatever length is declared: the OAuth token and
  revoke endpoints (16 KB, 413 in OAuth's error shape) and the SAML ACS (256 KB, before the form
  is parsed). An attachment upload checks its token and kind before reading any of the body, then
  reads it incrementally up to the limit (`@navwebmcp/bug-reporter-server`).
- **Client metadata documents (CIMD).** The cache keeps at most 1,000 clients, least recently
  used evicted, expired ones dropped; redirect URIs and `client_uri` are at most 500 characters;
  and one address may cause at most 20 uncached fetches per 5 minutes across `/oauth/authorize`,
  the token and the revoke endpoints (429). A cached client is unaffected. The window is
  counted with a new atomic, cross-instance limiter (`lib/rate-limit.ts`).

## 3.11.2

Security phase P2 (the 2026-12-24 scan, `docs/plans/security-remediation.md`): sign-in and
cross-site requests, 8 findings. PATCH: no meta-op, manifest field, Result shape or error
code changed.

- **SAML assertions can't be replayed once their record lapses.** An assertion id is
  remembered for as long as the assertion itself could be accepted: the later of its
  `Conditions` and bearer `SubjectConfirmationData` `NotOnOrAfter`, plus the skew, and at
  least 10 minutes (it was always 10). One valid for more than 24 hours is refused.
- **SAML sign-in is bound to the browser that started it** (login CSRF). `/api/auth/saml/start`
  sets a random nonce in a `SameSite=None` cookie and its hash in the signed RelayState; the
  ACS finishes the sign-in only when they match, and each RelayState once. Each OIDC
  transaction also finishes once, even if its cookie is replayed.
- **ID-JAG account linking is earned.** A new identity is linked to an existing SSO account by
  email only when the ID-JAG says `email_verified: true`, the email's domain is in that
  issuer's new `link_email_domains` (`EMA_TRUSTED_ISSUERS`; none by default), and the account
  is another issuer's: the same issuer with another subject is another person. Links made
  before 3.11.2 stay (`idpLinks` records, which an operator can review and delete), and are
  capped like new ones whenever the ID-JAG carries groups.
- **An ID-JAG's groups cap the token**, for a linked account too, on every request: the role
  is the lower, grants only those both give, denies all of either. The cap is kept per agent
  client (`accessCaps`). An empty groups claim is `access_denied`.
- **OAuth refresh chains have an absolute lifetime**, `OAUTH_REFRESH_CHAIN_MAX_SECONDS`
  (default 90 days) from the consent, carried through every rotation; a record from before
  this counts from when it was written. With the `claims` permissions source, a refresh needs
  an SSO sign-in within `IDP_CLAIMS_MAX_AGE_SECONDS` (default 7 days).
- **No open redirect from `/oauth/authorize`.** Anyone can register a client, so an
  authorization error goes back to the client automatically only for a loopback redirect or
  a CIMD client under `OAUTH_TRUSTED_CLIENT_HOSTS`; otherwise it is shown on this server's page.
- **Cross-site requests are refused** (`lib/http-origin.ts`). Every cookie-authenticated
  `POST`, `PUT`, `PATCH` and `DELETE` refuses an `Origin` other than the app's (403) and a JSON
  body not sent as `application/json` (415), so a sibling subdomain's page can't forge one.
  `requireAdmin` also refuses a missing `Origin` and audits the refusal (`CROSS_ORIGIN`), so
  no admin route can leave it out. The tab-closing beacon to `/api/ui/snapshot` (text/plain)
  still works from the app's own origin.
- **`/api/call` needs `x-navwebmcp-channel`**: `ui` (the site's own page, a person) or
  `webmcp` (an in-page agent); anything else is 400. A call that doesn't say it is the UI is
  never a person's approval, so a bare `confirm: true` can't come from a forged request. The
  app's pages always sent it; scripts calling `/api/call` must too.
- **A 413 closes the connection** (`Connection: close`): the rest of the body is never read,
  so the connection couldn't carry another request, and a client reusing it waited ~6 s for
  a reset.

## 3.11.1

Security phase P1 (the 2026-12-24 scan, `docs/plans/security-remediation.md`): demo mode is
opt-in, and in production nothing is signed with a key from this repository. PATCH: no
meta-op, manifest field, Result shape or error code changed. `payBill` and the payment record
gain two fields (a business operation: `capabilityHash` moves).

- **Demo mode is a choice now.** The built-in accounts (alice, bob, carol) with the password
  published in the README, the role switcher, "Reset demo data" and the simulated payment
  gateway are on only when `demoEnabled()` (`lib/access/config.ts`) says so:
  `DEMO_MODE=on` (new) or `true`, or `next dev` and the tests with it unset. They are off
  in production with `DEMO_MODE` unset, with `DEMO_MODE=false` anywhere, and always with
  `AUTH_MODE=idp`. `DEMO_MODE=true` still also signs a first-time visitor in as alice.
  - Outside demo mode `POST /api/login` answers 403 `PASSWORD_SIGN_IN_OFF` and the login page
    says no account can sign in. Sessions and agent tokens of built-in users stop verifying,
    and `resolveUser()` refuses them (`NO_ACCESS`), so an OAuth refresh or code redemption
    for one answers `invalid_grant`. In 3.11.0 a built-in user passed `resolveUser()` even
    with `AUTH_MODE=idp`, and `bob` signed in with `DEMO_MODE=false`.
  - `POST /api/bench/reset` follows the same decision (it ignored `AUTH_MODE` before), needs
    an existing session (401 without one, also with `DEMO_MODE=true`), and is audited as
    `demo.reset` with the user who did it.
- **No published keys in production.** `AUTH_SECRET`, `CONFIRMATION_SECRET`,
  `EVENTS_WEBHOOK_KEY` and `AUDIT_HMAC_KEY` (`lib/secrets.ts`) fall back to the built-in
  development keys only outside production. With `NODE_ENV=production` and `AUTH_SECRET`
  missing or empty, no session, agent token, OAuth code or sign-in state is issued
  (`MissingSecretError`; `/api/login` answers 503) or accepted, including one signed with the
  old literal. Without a confirmation key, confirmation tokens and cursors are refused;
  without a webhook key, nothing is sealed. Without an audit key the chain is unkeyed, never
  keyed with a value from the source.
- **The simulated gateway only when chosen.** With both Stripe keys, Stripe. In demo mode or
  with `PAYMENTS_GATEWAY=simulated`, the simulated one. Otherwise none: `payBill` answers
  `GATEWAY_ERROR` (not retryable) before a payment page opens, and the page takes no card.
  Exactly one Stripe key set is a configuration error, never simulation. `payBill`'s result,
  each payment record (`listPayments`) and its audit event name the `gateway` and `chargeId`.
- **Told, not guessed.** `GET /api/admin/health` reports `deployment` (auth mode, demo,
  built-in accounts, where each key comes from, the gateway), and warns about a missing
  `AUTH_SECRET` on its own, demo mode, and a simulated or missing gateway. The same warnings
  are logged once at startup (`instrumentation.ts`).
- **AgentBridge (`@navwebmcp/server/webmcp`):** without `onConfirmation`, a write the server
  wants confirmed is refused (`CONFIRMATION_DENIED`) and the bridge warns once; it used to be
  approved. `onConfirmation: "auto-approve"` approves on purpose. The app always passed a
  handler, so nothing changes here.
- **Running locally:** `npm run start:demo` is `next start` with `DEMO_MODE=on` and a local
  `AUTH_SECRET`; the e2e, stress and bench scripts run against it. A deployment that is a
  public demo sets `DEMO_MODE=on` (or `true`) and `AUTH_SECRET` itself.

## 3.11.0

OAuth client credentials for services (`io.modelcontextprotocol/oauth-client-credentials`).
A service no longer needs an admin to hand it a long-lived token: it is registered once
as an OAuth client and gets its own short-lived service tokens, and it can use them on
the MCP endpoint as well as on `/api/service/call`.

- **Service clients:** `POST /api/admin/service-clients { id, operations, owner?, webhook?,
  jwks? | jwksUri? }` (admin only, audited) registers client `svcc_<id>` with the same rules
  as a minted service token (registered operations, none with a secure field, an admin
  owner). With public keys it authenticates by JWT assertion; without, a client secret is
  returned once and stored hashed. `PATCH { id, rotateSecret: true }` and `PATCH { id, jwks
  | jwksUri }` switch credentials (the old ones stop at once); `DELETE { id }` deletes it
  and revokes every service token issued for the service so far. `GET` lists them.
- **The grant:** `POST /api/oauth/token` with `grant_type=client_credentials`, authenticated
  with `client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer` +
  `client_assertion` (RFC 7523 § 2.2, `private_key_jwt`: iss = sub = client_id, aud = the
  token endpoint or issuer, RS/PS/ES/EdDSA only, at most 5 minutes, each `jti` once) or
  the secret (`client_secret_basic` / `client_secret_post`). Optional `scope`: operation
  names that narrow the list (`invalid_scope` otherwise); optional `resource`: the MCP
  endpoint or the service route (`invalid_target`). The answer is a `svc.` service token
  (3.9.0's, with the same claims, owner, limits and revocation),
  `OAUTH_SERVICE_TOKEN_TTL_SECONDS` long (default 15 min, at most 1 h), with no refresh
  token. A service client may use no other grant, and no other client this one
  (`unauthorized_client`). `OAUTH_CLIENT_CREDENTIALS=false` turns it off. Audited as
  `auth.service_token_issued`, refusals included.
- **Metadata:** `client_credentials` in `grant_types_supported`, `private_key_jwt` in
  `token_endpoint_auth_methods_supported`, `token_endpoint_auth_signing_alg_values_supported`,
  and the extension in `extensions` and in MCP `server/discover`.
- **Services on MCP** (SPEC 3.8): the MCP endpoint accepts a `svc.` token. The service
  sees and calls only the **public** operations on its list (internal ones stay on
  `/api/service/call`), runs as itself (`serviceContext`, no credits, its hourly limit),
  is audited as the service on channel `mcp`, and is never sent an elicitation: a
  confirmed write answers `CONFIRMATION_REQUIRED` for its owner as in 3.10.0. It can't
  read events (its outcomes go to its webhook or `/api/service/actions/<id>`).
- **Package:** `withMcpAuthRole` takes a sixth getter, the `ServiceIdentity`;
  `serviceContext()` takes the surface's `CallMeta`. Whether a write needs the site now
  follows the caller's service identity, not the `service` channel, so a service on MCP
  can't approve its own write with the token it was sent.
- **Conformance:** `oauth.client-credentials` (42 checks), with `--service-client id:secret`.

## 3.10.0

A person approves a service's confirmed writes. In 3.9.0 a service could never call an
operation that needs a person; now it may **ask** for a confirmed write, and the person
its token names approves or declines it on the site.

- **`ServiceIdentity.owner`:** the userId who approves the service's confirmed writes.
  The demo's mint route (`POST /api/admin/service-tokens`) takes `owner` (an admin; by
  default the one minting) and signs it into the token.
- **Asking:** a service may list a `requiresConfirmation` operation (site approval
  included). Called directly, it answers `CONFIRMATION_REQUIRED` with `approvalUrl` and
  `actionId`, always as a site approval, whatever the op's `approval` says, valid for
  `SERVICE_APPROVAL_TTL_SECONDS` (default 24 h; agents keep their 10 minutes). Nothing the
  service sends runs it: not `confirm: true`, not a `dryRun`'s token, not the token
  before the owner approved. Still refused with `FORBIDDEN`: a service without an owner,
  a confirmed step nested in a composite, and every op with a secure field (a payment).
- **Deciding:** the approval record names its `approvers` and `service`; only the owner,
  while still an admin, decides on `/approve/<id>` (`mayDecide()`), and `decidedBy` is
  recorded. Admins see the requests waiting for them on `/approvals`
  (`ApprovalsPort.listPending`).
- **Running:** once approved the server runs it as the service (`DeferredCall.caller.service`),
  checking its list again, audited on channel `service` with `approvedBy: "user-site"`,
  and refuses it if the service was revoked since it asked (`requestedAt`).
- **The outcome**, three ways: re-send the same call with `confirmationToken` (the stored
  outcome, never a second run; `CONFIRMATION_DENIED` once declined); `GET
  /api/service/actions/<actionId>` (`pending`, `approved`, `declined`, `expired`, and the
  outcome); or a webhook given when minting (`webhook: { url }`), which gets each decided
  request's `action.completed`, signed per Standard Webhooks with the `webhookSecret`
  returned once, retried up to 3 times. `installActionObserver()` is the package hook the
  host delivers it with. `DELETE /api/admin/service-tokens { id, webhook: true }` removes it.
- **Fix:** an operation with a secure field (`payBill`) now counts as needing a person.
  In 3.9.0 the check read `secure` as a boolean, so a service token could list it.

## 3.9.0

Public and internal operations. Some APIs are for the platform's own modules and
services to call on each other, and outside agents should never see them. Additive:
every existing operation is public and nothing about it changes.

- **`visibility`** on an operation: `"public"` (default) or `"internal"`. An internal op
  can't also be `alwaysOn` or `runsInPage`, or use `requiresConfirmation`, `asks` or
  `offers`: `defineOperation` throws, because nobody is on the other end to ask.
- **Hidden from every public caller:** an internal op is never in `tools/list`, `explore`,
  `search`, `getCapabilities` or its `capabilityHash` (adding one leaves the hash as it
  was), never suggested, and can't be named in an agent token's scope. `describe_tool`,
  `load_tools` and a call to it (MCP, WebMCP, `/api/call`, `invoke` single or batch)
  answer `UNKNOWN_TOOL` with the same message as a name that doesn't exist; credits admit
  it, and an `invoke` batch schedules it, as an unknown name too.
- **Never named to them either:** a failure going back to a caller that names an internal
  op it can't reach (a composite relaying its internal step's error) is masked:
  `HANDLER_ERROR` (or the same `FORBIDDEN`, `HANDLER_TIMEOUT`, `IDEMPOTENCY_IN_PROGRESS`,
  `RATE_LIMITED`, `FANOUT_LIMIT`) with the message "A step inside '<op>' failed (<code>)."
  and no details, hint or suggestions. A name the caller gave itself (in its arguments, as
  with `invoke`) is left alone, so it answers exactly like a made-up name. The composite
  itself, and the audit trail, see the raw error. The demo's activity feed shows an
  internal call to non-admins only as operation `"internal"`, and its admin audit tools
  (`queryAudit`, `getEntityHistory`, `getUsageMetrics`) leave internal and service calls
  out for an agent caller, and mask an event's output that names an internal op. Usage
  metrics count an internal op's runs as `internal:<name>`. A caller's attempt at an
  internal name is recorded everywhere (feed, trail, metrics) exactly like an attempt at
  a made-up name, so none of them tells an op exists.
- **`uses`:** a composite lists the internal ops it calls (`uses: ["opName"]`), and only
  those are reachable from its handler, with its caller's role checked against the op's
  `roles`. Anything else (`invoke`, which dispatches for its caller, or any op that runs a
  name its caller gave) sees exactly the caller's view. Not allowed on a `dispatchesOps`
  op.
- **Service identity:** `OperationContext.service` (`{ id, operations, maxCallsPerHour? }`,
  built with `serviceContext()`) is another service calling. It may call exactly the
  operations it lists, internal or public, and the steps a listed composite declares in
  `uses`, plus the always-on tools it discovers them with, which list only those. **It
  never calls an op only a person can complete** (`requiresConfirmation`, site approval
  included, or a secure field), listed or not, nested or as a `dryRun`: `FORBIDDEN`, and
  no confirmation token or secure page is ever made for it. No role, grant, deny or token
  scope applies to it. Its calls aren't metered; `maxCallsPerHour` gives `RATE_LIMITED`.
  Its actor is `type: "system"` with `service: { id }`, accountable as `service:<id>`, on
  the new channel `"service"`; `getContext` answers `service: { id }`. Audit, input
  validation, idempotency, dryRun, fan-out limits and deadlines apply as usual.
- **Transport (the demo host):** `POST /api/service/call` with
  `Authorization: Bearer svc.…` and `{ name, params }`. Service tokens are HMAC-signed in
  their own domain, are never accepted as a session or agent token (nor those as a
  service token), last 1 h by default and at most 24 h, and are minted by an admin with
  `POST /api/admin/service-tokens` (`{ id, operations, expiresInS? }`; every name must be
  registered, and none may need a person). `DELETE /api/admin/service-tokens { id }`
  revokes every token issued for that service so far. In production the server issues
  and accepts none without `AUTH_SECRET`. Each service may have `SERVICE_MAX_INFLIGHT`
  requests in progress per instance (default 8; 429) and `SERVICE_MAX_CALLS_PER_HOUR`
  calls per hour (default 6000). Internal ops are registered by `lib/operations/server.ts`,
  never bundled into the browser. The demo has one, `getStoreStats`.

**Upgrading (hosts of `@navwebmcp/server`):** `Channel` gained `"service"`, so an
exhaustive `Record<Channel, …>` or `switch` needs a case. `Actor.service`,
`OperationContext.service`, `Operation.visibility`, `Operation.uses` and
`CallRecord.internal`/`write` are new. `principalRefusal` is unchanged for every caller but
a service; `canAccess` now also checks `hiddenFrom`. Audit readers with a fixed list of
channels must accept `"service"`; service calls count as actor type `system` in metrics.

## 3.8.0

Secure input: payments the model never sees. Additive: ordinary asks are unchanged.

- **Secure asks:** an operation's `asks` entry may be `secure` (a card, a wallet payment).
  Its field is published as a ref only (`^sec_[0-9a-f]{32}$`) and asked last, once every
  other field is known. Left out, the answer is `INPUT_REQUIRED` with an `ask` of
  `mode: "url"`, `url` (`/pay/<id>`), `ref` and `expiresAt`: no schema of the secret, no
  options, no default.
- **The page** `/pay/<id>`: the signed-in user it was made for enters a card, or pays
  with Google Pay (Payment Request API) or, with Stripe, Apple Pay; once, before it
  expires (10 minutes, `SECURE_INPUT_TTL_SECONDS`), from its own origin only. It shows the
  amount the server worked out and which agent asked. Its own CSP, `no-store`, no
  referrer, never framed. The card is tokenized and dropped: the session keeps a gateway
  token, the brand and the last 4.
- **Payments port** (`lib/payments`): a simulated gateway by default (Luhn, expiry, CVC;
  Stripe's test cards), Stripe when `STRIPE_SECRET_KEY` and
  `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` are set (Payment Element: the card goes from the
  browser straight to Stripe).
- **The retry** sends the field as `ref`. execute() redeems it once, for the same user,
  agent client, operation and other arguments, and the handler gets the resolved
  `SecurePaymentMethod` in its place; audited `approvedBy: "user-site"`. New codes:
  `SECURE_INPUT_PENDING` (retryable, the same ask), `SECURE_INPUT_INVALID` (anything but
  the right ref, never echoed: a card number pasted by mistake is refused before
  validation), `SECURE_INPUT_EXPIRED` (used, cancelled or expired).
- **Never logged:** a secure field's value is `[SECURE]` in the audit trail, the activity
  feed and telemetry; audit redaction drops card fields (`cardNumber`, `cvc`, `expMonth`, …)
  instead of masking them.
- **MCP:** a client that declares URL elicitation is sent the page, never a form; the
  server fills in the ref on the retry and waits up to 20 s for the user
  (`SECURE_INPUT_WAIT_MS`). Declining to open it is `INPUT_DECLINED`. Every other client
  gets the `INPUT_REQUIRED` with an absolute `url` for the agent to hand over.
- **In-page agent:** `AgentBridge` opens the page in a popup (`onSecureInput`, default
  `openSecurePopup`), which posts `navwebmcp:secure-input` to its opener when done, and
  re-sends the call with the ref.
- **`payBill`** (new business operation, `frontoffice.checkout`): pays a closed bill, plus
  an optional tip, with a secure `paymentMethod`. The amount comes from the bill, never
  from the agent.
- **The server finishes the call (§ 9.4.12).** A secure payment's session and a site
  approval (refunds, fees, revoking access) record the call that opened them: operation,
  arguments and caller (role, scope, principal, agent client), never a bearer token. When
  the user pays or approves on the page, the page's route runs it right away as that
  agent, after checking the agent client and its session aren't revoked and taking the
  user's role as it is now. `INPUT_REQUIRED`'s secure `ask` and `CONFIRMATION_REQUIRED`'s
  `confirmation` carry `actionId` (a dry run's doesn't: it records no call). The page
  shows the result.
- **`action.completed` event** (MCP Events, poll, push or webhook): `{ actionId, kind:
  "payment" | "approval", operation, status: "succeeded" | "failed" | "declined" |
  "cancelled", clientId, result? | error? }`, for each run, cancel or decline. Private to
  the agent client that made the call, whatever its role (a new `ownerOnly` event type;
  stored events may carry `audience`). Filters: `actionId`, `operation`. The agent needs
  neither the ref nor the confirmation token.
- **Retries still work and never run twice:** one claim per action decides who runs it
  (the page's route or a retry with the ref or token); every other retry gets that run's
  outcome, audited and charged as a replay, waiting up to 10 s while it is running
  (`DEFERRED_WAIT_MS`). A used ref or token used to answer `SECURE_INPUT_EXPIRED` /
  `CONFIRMATION_STALE`; now it answers the outcome.
- **Spec:** § 9.4.11, 9.4.12; conformance check `input.secure` (40 checks, needs `--secure-op`).

## 3.7.0

Offers, roadmap step 3.x A5. `asks` (3.3.0) covers the fields an operation needs; offers
cover the optional ones a person sees on the site's own form but an agent only asks about
if the user brings them up.

- **`offers`** on an operation names optional input fields to show the user.
  `describe_tool` lists them in `offers`; the field's description ends "Omit: offered to
  the user once."; the operation accepts a new control field, `offersShown`.
- **The round:** an agent's call that leaves an offered field out answers `INPUT_REQUIRED`
  once, with `input.offer: [{ field, prompt, schema, default? }]` (`ask` may be empty) and
  `offersShown: true` in `input.known`, so the re-call runs. When asked fields are missing
  too, the offers come in the same round. Nothing runs; it costs a read.
- **Not offered:** a person's calls from the site's UI, a composite's own nested calls,
  `dryRun`, and any call with `offersShown: true`. `invoke` relays the round as for asks.
- **Elicitation:** offered fields join the same form, not required; a field left empty is
  left out.
- **First use:** reservations gain an optional `comment` (free text, `{ untrusted }` in
  results): on `book` (offered) and `createReservation`, in the booking form, the
  reservation lists, and the availability view, which sends `offersShown: true` because the
  user sees the box.
- **Behaviour change for agents:** a complete `book` call without `comment` now takes one
  more round. To skip it, send `offersShown: true` once the user has said there's nothing to
  add.
- **Wording:** the note on asked fields is now "Omit: server asks." (was "Optional: if
  left out, the server asks for it."), and `book`'s descriptions are shorter, so
  `describe_tool(book)` stays inside one 4 KB credit size unit.
- **Spec:** § 5.6.3 and 9.4.8–9.4.10; conformance check `input.offer` (`--offer-op`).

## 3.6.0

Elicitation in both modes, roadmap step 3.x A4. Form mode was used since 2.6.0
(confirmations) and 3.3.0 (missing input); URL mode, where the user approves on the
server's own page outside the chat, is new.

- **Who approves:** every confirmed write says `approval: "client"` or `"site"` in
  `describe_tool` and `getCapabilities`. Cancel and delete are `client`. Money and access
  (`issueRefund`, `applyNoShowFee`, `checkOutGuest`, `revokeAgentClient`,
  `revokeSession`, `setClientCreditPolicy`) are `site`.
- **`client`:** a client that declares form mode gets an "Are you sure?" form ("Yes,
  cancel reservation"). A client that only opens URLs gets the site approval instead.
- **`site`:** a client that declares URL mode is sent to `/approve/<id>` on the server
  (an MCP URL elicitation). The signed-in user approves or declines there; the agent's
  retry waits up to 20 s for the decision (`CONFIRMATION_SITE_WAIT_MS`) and then runs,
  audited `approvedBy: "user-site"`, or answers `CONFIRMATION_DENIED`. Every other client
  gets `CONFIRMATION_REQUIRED` with `confirmation.approvalUrl`, for the agent to give the
  user; the token runs the write only once the user approved there. Tokens for these
  writes live 10 minutes (`CONFIRMATION_SITE_TTL_SECONDS`).
- **Behaviour change for agents:** a `confirmationToken`, a form answer or `confirm: true`
  alone no longer runs a `site` write, even with `REQUIRE_CONFIRMATION_TOKEN=false`.
  People in the UI and the in-page agent's dialog approve as before.
- **The page** checks that the signed-in user is the one the approval was made for,
  takes one decision before it expires, and only from its own origin. With `REDIS_URL`
  approvals are shared, so the page and the retry can be on different instances.
- **Modes:** the server reads `elicitation.form` and `elicitation.url`; an empty object
  is form only, and a URL-only client never gets a form (before, any `elicitation` got one).
- **Forms:** every form says `mode: "form"`; date fields are `format: "date"`; an `ask`
  may carry `default` (`book` offers the signed-in user's name); a list with choices is a
  multi-select.
- `review_action`'s view links to the approval page for a `site` write.
- **Spec:** § 9.2.4–9.2.5 and 9.4.7; conformance check `confirm.modes` (38 checks).

## 3.5.0

Events by push, part B2 of the 3.x line, for hosts that only take a pushed stream
(OpenCode). Additive: poll and webhook delivery are unchanged.

- **`events/stream`** (MCP Events push delivery, SEP-3415): the client holds one request
  open per subscription and gets `notifications/events/active` first (the start `cursor`,
  `truncated`, the granted `heartbeatMs`: 5–30 s, 30 s by default), then
  `notifications/events/event` per match, each with the cursor after it, and
  `notifications/events/heartbeat` with a cursor whenever the stream has been quiet for
  `heartbeatMs`. Every message carries the request id in
  `_meta["io.modelcontextprotocol/subscriptionId"]`. Same log, filters, RBAC and cursors
  as `events/poll`: a cursor from either mode resumes the other.
- **Serverless:** the server ends a stream itself after 50 s (`EVENTS_STREAM_MAX_MS`) with
  the empty final result; the client resumes with its last cursor. Events written on the
  same instance arrive at once; from other instances within 5 s (`EVENTS_STREAM_POLL_MS`).
- **Re-authorised while open** (every 5 s): a revoked agent client or session, or a role
  or scope that no longer allows the type, ends the stream with
  `notifications/events/terminated` (`-32024`, or `-32023` for a removed type).
- **Bounds:** exempt from the request gate, as the spec requires; instead at most 5 open
  streams per agent client per instance (`EVENTS_MAX_STREAMS`) and 200 per instance
  (`-32025`, `data.limit: "streams"`). Charged once when it opens, like a poll; out of
  credits is `-32025`, `data.limit: "credits"`. Not allowed in a JSON-RPC batch (`-32602`).
- **Cancelling:** a 2026-07-28 client aborts the request. A 2025-era client sends
  `notifications/cancelled` and keeps the request open: the stream stops when that
  notification reaches the same instance, and otherwise at its 50 s close.
- `events/list` gives each type `delivery: ["poll", "push", "webhook"]`.
- **Spec:** § 13.5; conformance check `events.push` (37 checks), run by default.

## 3.4.0

Events by webhook, part B1 of the 3.x line, for hosts that don't poll (ChatGPT supports
webhook delivery only). Additive: polling is unchanged.

- **`events/subscribe` and `events/unsubscribe`** (MCP Events webhook delivery, SEP-3415):
  the client gives an `https` callback URL and its own `whsec_` secret. The server
  verifies the endpoint with a signed challenge first (`-32027` and `data.reason` when it
  fails), grants a finite TTL (1 minute to 24 hours, 1 hour by default) that the client
  renews by subscribing again, and returns the subscription `id`, `refreshBefore`, a
  `cursor` and `truncated`. At most 10 per user (`EVENTS_MAX_WEBHOOKS`; `-32025`).
- **Delivery:** every event an RBAC-allowed subscriber may see is POSTed, signed with
  Standard Webhooks headers and `X-MCP-Subscription-Id`, as an `EventOccurrence` whose
  `cursor` is a safe watermark. Each event is retried on its own (5 attempts within 15
  minutes); `410` and `413` aren't retried. The subscriber is re-checked before every
  attempt, and a revoked one gets a signed `terminated` envelope. The event log is the
  queue: deliveries run right after the write, on later requests, and from a daily Cron.
- **SSRF:** callback addresses are checked when connecting, on the very address used; no
  redirects. The same guard now fetches OAuth client metadata documents.
- **`events/list`** lists `delivery: ["poll", "webhook"]`.
- **`listWebhookSubscriptions`** (admin): who receives events by webhook and how delivery
  is going. The admin role's `capabilityHash` changes.
- **Spec 3.4.0:** § 13.4; conformance check `events.webhook`.

## 3.3.0

The server asks for what's missing, part A3 of the 3.x line. Additive: a call that
sends every field behaves as before.

- **`asks` on an operation** (`@navwebmcp/server`'s `defineOperation`): the fields
  the server may ask for. They are optional in every published input schema, their
  description says so, and `describe_tool` lists them in a new optional `asks`.
- **`INPUT_REQUIRED`** (new code, `retryable: false`): a call that leaves out asked
  fields doesn't run. The error carries `input: { known, ask, later }`: the arguments
  it has, the fields to ask the user now (each with a `prompt`, its JSON Schema and,
  where the server can work them out from its own reads, `options`), and the fields
  the next round asks for. No idempotency key is claimed and no token minted, and the
  round is charged as a read. A present-but-invalid field, or a missing field the
  operation doesn't ask for, is still `INVALID_INPUT`.
- **MCP elicitation:** a 2026-07-28 client that declares `elicitation` is shown a form per round
  (choices as a list), and the call continues with the answers. A refusal is
  **`INPUT_DECLINED`** (new code). Inside an `invoke` batch, `INPUT_REQUIRED` is
  returned as is. A 2025-era client gets `INPUT_REQUIRED`, as for confirmation.
- **`book` asks for** `date`, `partySize` and `name`, then offers the free times
  for that date and party size. Every role's `capabilityHash` changes once, because
  `book`'s input schema does.
- **Spec 3.3.0:** rules 5.6.3, 8.1 (`input`) and § 9.4; conformance check
  `input.gather` (`--gather-op`).

## 3.2.0

MCP Apps on the official SDK (`@modelcontextprotocol/ext-apps`), part A2-2 of the 3.x line.
Additive: nothing changes for a client that doesn't declare `io.modelcontextprotocol/ui`.

- **`review_action({ name, args? })`**, on Apps hosts only: shows the user what a write that
  requires confirmation would do, in a new view (`ui://navwebmcp/confirm`), with Approve and
  Keep it. It runs the write as a dry run (the checks and the preview, never the write) and
  returns `{ name, title, args, preview, expiresAt, status }`. The `confirmationToken` is in
  the result's `_meta["io.navwebmcp/confirmationToken"]`, for the view, not in what the
  model reads; Approve runs the write through `invoke` with it. Any other operation is
  `INVALID_INPUT`.
- **The views are React** on the SDK, run on Preact compat, and reuse the site's components
  (`AvailabilityList`, `ReservationList`) and its design tokens (`app/base.css`), so they
  look like the site; they follow the host's theme variables, light or dark.
- **New in every view:** Open in NavWebMcp (the host opens the site, whose address the
  server writes into the view), Full screen where the host offers it, and a placeholder
  while the model is still writing the call (the dashboard shows its title and panels as
  they arrive). After a booking, Ask Claude about it posts a message into the chat.
- **Registered with the SDK's helpers** (`registerAppTool`, `registerAppResource`), which
  add the legacy flat `ui/resourceUri` key as before.
- Each view is one self-contained document of about 260 kB (3.1.0's were about 30 kB),
  within a 300 kB budget that a test enforces.

## 3.1.1

Zod 4 inside (3.x A2-1). PATCH: no schema, operation or error code changed.

- **Every published schema is unchanged.** `tools/list` (each role, both untrusted modes,
  Apps hosts and others), `describe_tool`, `getCapabilities`, `events/list`, the WebMCP tools
  and the UI components' `stateSchema` were compared field by field before and after: no
  difference, and every role's `capabilityHash` is the same. Only key order moved, in a
  few `spec/schemas` files (`minItems` and `maxLength` next to `type`).
- **`INVALID_INPUT` messages use Zod 4's wording:** for example "Too small: expected number
  to be >=1" (was "Number must be greater than or equal to 1") and `Unrecognized key: "x"`.
  `code` and `details[].path` are unchanged. A missing field still says "Required", and a
  union still reports the reason of the option that matched (`describe_tool` given 60
  names: "Too big: expected array to have <=50 items"), not Zod 4's bare "Invalid input".

## 3.1.0

MCP Apps (`io.modelcontextprotocol/ui`, spec 2026-01-26), part A of the 3.x line.
Additive: nothing changes for a client that doesn't declare the extension.

- **Apps hosts are recognised** by the extension in their client capabilities: on each
  request (2026-07-28), or in `initialize` (2025-era clients), remembered per bearer token
  in shared state. The server advertises the extension in `server/discover`.
- **Views as `ui://` resources** (`text/html;profile=mcp-app`), served to every client
  through `resources/read`: `ui://navwebmcp/availability`, `ui://navwebmcp/reservations`
  and `ui://navwebmcp/report`. Each is one self-contained document (no external scripts,
  styles or requests, no `csp` domains), themed from the host's style variables.
- **On an Apps host, `tools/list` also carries** the operations with a view, with
  `_meta.ui.resourceUri` (and the older flat `ui/resourceUri`): `searchAvailability`,
  `listReservations`, `getReservation`, `getDailyRevenueSummary`,
  `getWeeklyRevenueSummary` and `getOccupancy`, each only where the role and token scope
  allow it. `book` and `cancelReservation` are listed app-only (`visibility: ["app"]`),
  for the views to call.
- **`show_dashboard`** (Apps hosts only): 1–6 read operations as panels, run as one
  `invoke` batch with the same checks and audit, rendered as figures, tables and bar
  charts. Writes are refused with `INVALID_INPUT`.
- **A view's clicks are ordinary tool calls** on the user's connection: role, scope,
  credits, confirmation and audit apply, and the view holds no token. Cancelling shows the
  server's preview first and sends the `confirmationToken` only on the user's second
  click. Bookings carry an `idempotencyKey`. After either, the view updates the model's
  context (`ui/update-model-context`).
- **Spec 3.1.0:** rules 13.3.1–13.3.5. The views are built by `npm run gen:apps`; a test
  fails when `lib/apps/views.generated.ts` is stale.

## 3.0.0

Safe by default. The two defaults parked through 2.x change; each has an opt-out, and
nothing else on the wire changes.

- **People's free text is wrapped by default on MCP.** Every `UntrustedText()` field
  (`specialNotes`, `body`, `note`, …) arrives as `{ "untrusted": "..." }` in
  `structuredContent` and the text block, and `tools/list` and `describe_tool` publish the
  wrapped shape. **Breaking:** the field's type changes for clients that didn't opt in.
  `?untrusted=plain` on the MCP URL, or `X-NavWebMcp-Untrusted: plain` (the header wins),
  keeps plain strings. `?untrusted=wrap` is still accepted. `/api/call` and the UI keep
  plain strings, and event payloads stay wrapped, as before.
- **An agent's bare `confirm: true` is refused.** A destructive call needs the preview's
  `confirmationToken` or the user's answer to MCP elicitation; `confirm: true` from an
  agent answers `CONFIRMATION_REQUIRED` with the preview and a token, as a call without
  approval does. **Breaking** for agents that self-approved. A person in the UI is not
  affected, and the in-page WebMCP agent's `confirm: true` now opens the dialog.
  `REQUIRE_CONFIRMATION_TOKEN=false` restores the 2.x behaviour, audited as `asserted`.
- **Spec 3.0.0:** rule 9.2.1a (an agent's approval is the token or elicitation) and
  10.3.1 (wrapped unless the connection opts out). The agent skill (revision 3.0.0) now
  covers `>=2.0.0 <4.0.0` and marks what differs on 3.x.

## 2.14.0

The specification, part 1 of Days 9–10. Additive: one new optional output field.

- **Spec correction (Days 9–10e, no wire change):** role names are the server's own. The
  JSON Schemas of `getContext`, `getCapabilities` and `describe_tool` had published this
  implementation's three (`customer`, `support`, `admin`) as an enum, so a server with
  other role names failed `cap.schema`, `ctx.schema` and `describe.schema`. They now
  accept any non-empty name, and § 1.2 says so. No version bump: no server's output
  changes, and a server that passed before still passes.

- **`spec/SPEC.md`**, the normative definition of the protocol: numbered MUST / SHOULD
  rules (versioning, transport and auth, the twelve always-on operations, discovery,
  invocation and `$ref`, the Result envelope and its MCP mapping, errors, writes, lists,
  access, credits, extensions), each one the kit checks naming its check. Where it and a
  guide disagree, the spec wins.
- **JSON Schemas** in `spec/schemas/`: input and output of each always-on operation, the
  Result, the batch Result, the error object, and the error-code catalogue with each
  code's `retryable`. Generated from the implementation (`npm run gen:spec`); a test fails
  when they drift. Served with the spec at `/spec/` (compiled into the bundle).
- **`getCapabilities` returns `spec: { version, path }`**: the spec version the server
  conforms to, and where it serves it. `capabilityHash` changes once, since
  `getCapabilities`'s own output schema grew.
- **`navwebmcp-conformance`** (`packages/conformance`, the repo's first npm workspace):
  `npx navwebmcp-conformance <url> --token …` runs 34 checks against any server, over
  either MCP era: auth, connect, always-on tools, every always-on schema, the hash,
  the clock, discovery, `invoke` single and batch, `$ref` (resolved, missing, forward),
  errors (shape, `retryable` per the catalogue, did-you-mean), load and unload, and opt-in
  `dryRun`, idempotent replay (`--write-op`, `--allow-write`) and paging (`--list-op`).
  Exit code 1 on a broken MUST; a broken SHOULD only warns. e2e runs it against this server.

## 2.13.0

Enterprise-managed authorization, part 3 of Day 8b. Additive: on only when an IdP is
trusted (the sign-in IdP, or `EMA_TRUSTED_ISSUERS`); `EMA_ENABLED=false` turns it off.

- **The JWT bearer grant with an ID-JAG** at `/api/oauth/token`
  (`io.modelcontextprotocol/enterprise-managed-authorization`,
  draft-ietf-oauth-identity-assertion-authz-grant). An MCP client that signed the person
  in at the organisation's IdP redeems the IdP's ID-JAG for an access token: no browser
  and no consent screen here, the organisation decided.
- **Checks** (draft §4.4.1): `typ`, a trusted issuer, the signature against its keys
  (from discovery or `jwks_uri`, asymmetric algorithms only), `aud`, `client_id` = the
  authenticated client, `exp` and at most 15 minutes of life, `resource`, `tenant`.
  Confidential clients only (a client secret). Each ID-JAG is accepted once, on any
  instance.
- **The person:** by issuer and subject; on first contact, linked by email to an
  existing SSO account. Role and grants from `lib/access`, exactly as for sign-in;
  no access → `access_denied`, audited as `auth.ema_token_issued` denied.
- **Tokens:** the usual agent token for `OAUTH_ACCESS_TOKEN_TTL_SECONDS`, no refresh
  token (the draft's SHOULD NOT; the client gets a new ID-JAG). A `booking:read` scope in
  the ID-JAG makes it read only. One agent client of kind `oauth` per client and person,
  shown on the Agent tab as connected by the organisation.
- **Advertised** in the authorization server metadata (`grant_types_supported`,
  `authorization_grant_profiles_supported`, `extensions`) and in `server/discover`.
- `npm run test:idp` adds the flow against Keycloak: sign-in at Keycloak, a token
  exchange for an ID-JAG, redemption, account linking, replay, a person without access,
  a public client.

## 2.12.0

OAuth for MCP clients, part 2 of Day 8b. Additive: pasted tokens work as before, and
`OAUTH_ENABLED=false` turns the authorization server off.

- **The app is its own OAuth 2.1 authorization server**, per the MCP authorization spec
  (2026-07-28). The protected resource metadata (also at its path-suffixed URL) now names
  it; `/.well-known/oauth-authorization-server` describes it: PKCE S256 only, Client ID
  Metadata Documents, RFC 9207 `iss`, `authorization_code` and `refresh_token`.
- **Client registration:** Client ID Metadata Documents (an https `client_id` URL, fetched
  from public addresses only, without redirects, size- and time-limited, cached;
  `OAUTH_TRUSTED_CLIENT_HOSTS` can restrict it) and Dynamic Client Registration
  (`/api/oauth/register`, deprecated in 2026-07-28, throttled per IP). Redirect URIs:
  https, or http on localhost with any port.
- **Authorization and consent:** `/oauth/authorize` checks the client, the exact redirect
  URI, PKCE and `resource` (errors that can't safely go back to the client stay on our
  page), sends a person who isn't signed in to sign in (password or SSO) and back, then
  shows a consent screen: the client's name and return host, a warning for a
  localhost-only client, and optional narrowing (read only, modules, calls per hour) into
  the token's scope. The approval POST is same-origin only.
- **Tokens:** a signed code, 60 s, one use on any instance, bound to the client, redirect
  URI, PKCE challenge and resource. It creates an agent client of kind `oauth` (listed
  and revocable on the Agent tab) and an access token, the usual audience-bound agent
  token, for `OAUTH_ACCESS_TOKEN_TTL_SECONDS` (1 h). Refresh tokens
  (`OAUTH_REFRESH_TOKENS`, `OAUTH_REFRESH_TOKEN_TTL_SECONDS`, 30 days unused) are stored
  hashed and rotate on every use; a reused one revokes the connection. A revoked
  connection or session ends refresh; an SSO user is re-resolved on every refresh.
- **Revocation** (RFC 7009) at `/api/oauth/revoke`.
- The login page returns to where sign-in was asked for (`returnTo`, same-app paths only).
- e2e drives the MCP SDK client's own OAuth flow (`OAuthClientProvider`, `finishAuth`)
  against the server: registration, consent, PKCE, refresh rotation and reuse, denial.

## 2.11.0

Organisation sign-in, part 1 of Day 8b. Additive: `AUTH_MODE=local` (the default)
behaves exactly as before.

- **`AUTH_MODE=idp`: sign in with the organisation's IdP**, by OIDC (authorization code
  with PKCE, state and nonce, through `openid-client`) or SAML 2.0 (signed assertions,
  through `@node-saml/node-saml`), or both. Routes: `/api/auth/oidc/start` and
  `/callback`, `/api/auth/saml/start`, `/acs` and `/metadata`. The login page offers the
  configured ones; password sign-in (`SSO_REQUIRED`) and the role switcher are off.
- **Groups decide what a person may do.** `IDP_ROLE_MAP` maps groups to the three roles
  (the highest wins; no mapped group means no access), and `IDP_PERMISSION_MAP` grants or
  denies single operations on top (a deny always wins; the always-on tools can't be
  denied). Every RBAC point (`execute()`, `tools/list`, `explore`, `search`,
  `describe_tool`, `load_tools`, `getCapabilities`, token scopes) uses the result, so
  `capabilityHash` is per access set.
- **Re-resolved on every request.** Tokens and cookies carry identity, not permissions.
  `IDP_PERMISSIONS_SOURCE=claims` (default) uses the groups of the last sign-in;
  `platform` asks the organisation's permissions service (`IDP_PERMISSIONS_URL`, cached
  `IDP_PERMISSIONS_CACHE_SECONDS`, default 60). A person it reports gone has every session
  and agent client revoked; an unreachable service refuses the call with
  `UNAUTHENTICATED` (`retryable: true`), never wider access.
- **`getContext`** returns `signIn: { mode: "idp", protocol, issuer, groups, grants?,
  denies? }` for an SSO user.
- **Audit:** every event of an SSO user carries `actor.idp` (protocol, issuer, subject,
  email, groups, grants, denies); sign-ins record the protocol, refusals why.
- SAML hardening: the IdP's POST carries a signed, expiring RelayState instead of a
  cookie; each assertion is accepted once across instances (Redis `SET NX`); every value
  of a multi-valued attribute is read from the signed assertion (Keycloak sends one
  `<Attribute>` per group).
- `npm run test:idp` (`scripts/e2e-idp.mjs`): a real Keycloak in Docker
  (`docker compose --profile idp`, realm in `scripts/keycloak/`), signed in through its
  own login page by OIDC and SAML.

Next in Day 8b: our own OAuth authorization server with refresh tokens (2.12.0), then
Enterprise-Managed Authorization (2.13.0).

## 2.10.0

Least-privilege agent tokens. Additive: a token without a scope behaves exactly as before.

- **Scoped agent tokens.** `POST /api/agent-clients` (and the new *Connect an agent with
  less access* card on the Agent tab) takes `scope` and `expiresIn`:
  `permissions` (`["read"]` for read-only), `modules` (`reservation`, `reservation.*`),
  `operations`, `limits.maxRefundAmount`, `limits.maxCallsPerHour`, and a lifetime of
  15 minutes to 8 hours. A scope only narrows the role: an unknown module or operation, or
  one the role can't call, is `INVALID_INPUT`. The scope is signed into the token (a 7th
  payload field); tokens without one keep the old form and still verify.
- **Enforced in `execute()`**, right after RBAC, for every call including nested ones, so
  `invoke` and composites can't reach past it. A refusal is `FORBIDDEN` with
  `details: [{ path: "scope.permissions" | "scope.modules" | "scope.operations" | "scope" }]`.
  `issueRefund` refuses an amount over `maxRefundAmount` (`scope.limits.maxRefundAmount`),
  in its preview too.
- **`RATE_LIMITED`** (new, retryable): the token's `maxCallsPerHour` is reached. Counted
  per agent client and clock hour, across instances with `REDIS_URL`; one `invoke` batch
  is one call.
- **Discovery follows the scope:** `tools/list`, `explore`, `search`, `describe_tool`,
  `load_tools`, `UNKNOWN_TOOL` suggestions and `getCapabilities`, whose `capabilityHash`
  covers the scoped set and which now returns `scope` for a scoped token. `events/list`
  and `events/poll` offer an event type only when the token can use an operation in its
  modules, checked at subscribe time and on every poll. A read-only token's OAuth scopes
  drop `booking:write`.
- **`reason` on every write** (optional, at most 200 characters), stored in the audit
  trail as `reason`. It never reaches the handler and doesn't change idempotency or
  confirmation bindings. Writes with their own `reason` input (`issueRefund`, …) record
  that one; the writes a composite makes record the composite's.
- `lastModifiedBy` in output schemas no longer repeats the field descriptions of
  `createdBy` next to it: about 37 to 60 tokens less per `describe_tool` of an operation
  returning a record, more than the new `reason` field adds.
- `AGENT_INSTRUCTIONS` and the skill: the token's scope, `RATE_LIMITED`, `reason`.

Refresh tokens moved to Day 8b (2.11.0), with the IdP sign-in that issues them.

## 2.9.0

Events, the agent skill over MCP, and output safety. Additive: nothing changes for a
client that uses none of it.

- **MCP Events (`io.modelcontextprotocol/events`), by polling.** Advertised in
  `server/discover`. `events/list` returns the event types the caller's role may
  subscribe to: `reservation.created`, `reservation.cancelled`, `table.status_changed`,
  `task.assigned`, each with an `inputSchema` (filters) and a `payloadSchema`.
  `events/poll { name, arguments, cursor, maxAgeMs?, maxEvents? }` returns
  `{ events, cursor, truncated, hasMore, nextPollMs }`. A null cursor starts from now.
  Cursors are HMAC'd and bound to the caller, the event type and the arguments.
  Events are emitted by `execute()` after a write succeeds, through whichever surface it
  came (UI, in-page agent, MCP, a composite's nested call); dry runs, failed writes and
  idempotent replays emit nothing. RBAC at subscribe time and on every poll (a customer
  only receives its own reservations). Retention 3 days (`EVENTS_RETENTION_SECONDS`) and
  10,000 events per type (`EVENTS_MAX_PER_TYPE`); an older cursor gets `truncated: true`.
  With `REDIS_URL`, one Redis stream per type, shared by every instance. A poll costs like
  a read. Errors are the extension's codes (`-32602`, `-32023`, `-32024`, `-32025`,
  `-32020`); `events/stream` and `events/subscribe` are `-32601` (not offered).
- **The agent skill over MCP (`io.modelcontextprotocol/skills`).** Through the MCP SDK's
  Skills extension: `skills/list` and `skills/get` return
  `skill://navwebmcp-agent/SKILL.md` with a manifest (SHA-256 and size per file), and
  `resources/read` serves it. The bytes are compiled in (`npm run gen:skills`); a test
  fails when they and `skills/` disagree. Adds the `resources` capability.
- **People's free text, marked field by field.** `specialNotes`, `body` and `note` are
  `UntrustedText()` in their schemas. A connection that sends `?untrusted=wrap` (or
  `X-NavWebMcp-Untrusted: wrap`) gets them as `{ "untrusted": "..." }` in
  `structuredContent` and the text block, and the wrapped shape in `tools/list` and
  `describe_tool`; `invoke` wraps what it relays by each operation's own schema. Opt-in,
  because it changes the field's type: the default output is unchanged, and wrapping by
  default would be 3.0.0. Event payloads are always wrapped (`guestName`, a task's
  `title`).
- **`load_tools` and `unload_tools` return `loaded`**, every operation promoted for the
  token, so an agent no longer re-fetches `tools/list` just to check. The schemas aren't
  repeated (the host gets them from `tools/list`). Their descriptions no longer say to
  re-fetch.
- `AGENT_INSTRUCTIONS` and the skill: untrusted text, events, the new `load_tools` result.

Measured (`scripts/events-measure.mjs`, waiting for a new reservation with 10 quiet polls
before each change): polling `events/poll` reads 72 tokens per detected change, against
6,858 for re-reading `listAllReservations` on the seed data, at the same calls and credits
(22). Connect cost 2,088 → 2,096 tokens.

## 2.8.0

Discovery quality: find the right operation from the task, and call it right the first
time. Additive; `search({ pattern })` and every existing `describe_tool` field are unchanged.

- **`search({ query })`.** Plain words describing the task (`"refund a guest"`) return
  operations ranked by BM25 over their name, title, tags, description and module, best
  first, each with `score` and `matchedOn`. Optional `limit` (default 10, max 50).
  `pattern` keeps working; pass exactly one of the two (neither or both is
  `INVALID_INPUT`). Role-scoped like the rest of discovery.
- **`describe_tool` says how to use an operation**, one line each: `sideEffects` (every
  write), `preconditions`, `nextSteps` (`"operation: what to pass"`) and `compensatedBy`
  (the undo operation), where they apply.
- **`describe_tool({ examples: true })`** adds `examples`: one valid call and its data per
  operation, recorded from a real call against the seed data, arrays cut to one item.
- `describe_tool`'s `inputSchema` and `outputSchema` no longer carry the `$schema` key
  (draft-07 throughout, as in `tools/list`).
- Business operations gain search `tags`; `capabilityHash` changes for every role.
- Measured on the committed intent queries: top-1 97 % (glob 32 %) on the tuned set,
  39 % top-1 / 67 % top-3 (glob 22 % / 33 %) on a held-out set. Connect cost 2,003 → 2,088
  tokens.

## 2.7.0

Optional pagination and field selection on list operations, so a long list no longer has
to fill the agent's context. **Everything is opt-in**: a call that passes none of the new
fields gets exactly the answer it got before.

- **17 list operations** (`listAllReservations`, `listPayments`, `searchTasks`,
  `listUserSessions`, …; the "Paged" column in `docs/operations.md`) accept three new
  optional fields:
  - `limit` (1–200): answer one page. Without it, the full list, as before.
  - `cursor`: the previous page's `nextCursor`. It remembers the page size, so `limit`
    may be left out on later pages. It is signed and bound to the caller, the agent
    client, the operation and the other arguments: a tampered cursor, or one sent with
    other filters, is `INVALID_INPUT` (`details[0].path: "cursor"`).
  - `fields`: only these item properties (the item's id is always kept). An unknown name
    is `INVALID_INPUT`.
- **Output:** the list keeps its name (`reservations`, `tasks`, …), and the existing
  `count` / `total` still counts every match, not the page. `nextCursor` is added when
  another page exists. In the published `outputSchema`, item properties other than the id
  become optional (a projection leaves them out); handlers are still checked against the
  complete item shape.
- **Paging follows items, not positions:** the next page starts right after the last item
  returned, so a booking added or removed meanwhile doesn't make one repeat or go missing.
- **New filters:** `status`, `from`, `to` on `listAllReservations`; `status` on
  `listReservations`. `listFrontDeskReservations` gains `count`.
- `getCreditLedgers` keeps its default of 50 rows; its `limit` is now the shared one and it
  pages with `cursor`. `queryAudit` keeps its own `limit` / `beforeSeq` paging.
- `capabilityHash` changes for these operations (new input fields), as intended.

## 2.6.0

Confirmation that shows what will happen, and can prove it was approved. Until now the
gate only proved the agent had read the schema: it could send `confirm: true` on its own,
and nobody saw what the action would do.

- **Previews.** Destructive operations have a `preview(input, ctx)` that reads but never
  writes. A call without approval answers `CONFIRMATION_REQUIRED` carrying
  `confirmation: { preview: { summary, data }, token, expiresAt }`: the reservation being
  cancelled, the refund amount, the fee. A preview that fails (`NOT_FOUND`,
  `ALREADY_REFUNDED`, …) is the answer instead.
- **Confirmation tokens.** Re-calling with `confirmationToken` (a new optional field on
  every `requiresConfirmation` operation) runs exactly that call. The token is an HMAC over
  the user, the agent client, the operation, the arguments' hash and a 5-minute expiry, and
  works once (shared across instances through Redis).
- **New error code `CONFIRMATION_STALE`**: the arguments changed, or the token expired, was
  used, or isn't for this caller or operation. It carries a new preview and token.
- **`confirm` is optional** on the 9 destructive operations. Omitting it now answers
  `CONFIRMATION_REQUIRED` (it was `INVALID_INPUT`). `confirm: true` keeps
  working as before.
- **Opt-in enforcement:** with `REQUIRE_CONFIRMATION_TOKEN=true`, an agent's bare
  `confirm: true` is refused with `CONFIRMATION_REQUIRED` (preview and token included). A
  person in the UI is not affected. Off by default, which is why this is MINOR: no call that
  worked before is refused.
- **MCP elicitation.** When the client declares `elicitation`, the server asks the user
  itself: on 2026-07-28 the call answers `input_required` with an `elicitation/create` form
  showing the preview, and the tokens as `requestState`; the client re-sends the call with
  the answer. Nothing is held open, so it works on serverless. Declining is
  `CONFIRMATION_DENIED`. One form covers every destructive call of a batch; a batch that
  already wrote something in that round gets the tokens back instead of being re-run.
- **WebMCP:** the in-page confirmation dialog shows the server's preview, and approving
  re-sends the call with the token.
- **`dryRun: true`** on every write that runs on the server (a new optional field): the
  usual gates and the preview, never the handler. Returns `{ dryRun: true, preview,
  confirmation? }`, charged as a read, claims no idempotency key.
- **Audit:** approved destructive calls record `approvedBy` (`human`, `asserted`,
  `confirmation-token` or `user-elicitation`); dry runs record `dryRun: true`.
- `capabilityHash` changes for every role (new input fields, new descriptions).
- New settings: `CONFIRMATION_SECRET` (falls back to `AUTH_SECRET`),
  `CONFIRMATION_TTL_SECONDS` (300), `REQUIRE_CONFIRMATION_TOKEN`.

## 2.5.0

A smaller connect cost. On MCP, `tools/list` for a new connection (the 12 always-on tools)
falls from about **6,600 to about 2,000 tokens** (−70 %, measured as characters ÷ 4).

- **No `outputSchema` for the always-on tools on MCP.** `explore`, `search`,
  `describe_tool`, `invoke`, `load_tools`, `unload_tools`, `getContext`,
  `getCapabilities` and the four `ui_*` tools no longer publish an output schema in
  `tools/list`. Those schemas were most of the connect cost (`explore`'s recursive
  module tree alone was about 1,500 tokens). The tools still return `structuredContent`,
  and `describe_tool` still returns their output schema on request. Business operations
  promoted with `load_tools` keep theirs. In-page WebMCP is unchanged.
- **Shorter descriptions** for the same 12 tools and their parameters. The contract
  is unchanged; the detail lives in `AGENT_INSTRUCTIONS` and the agent skill.
- `capabilityHash` changes for every role, since the descriptions are part of the
  fingerprint.
- `tests/unit/mcp-connect-cost.test.ts` pins the connect cost under a 2,200-token budget.
- What's left is mostly JSON-Schema structure in the input schemas (`type`,
  `additionalProperties`, length limits) and the SDK's per-tool `execution` field.

**Note for clients:** a client that validated an always-on tool's `structuredContent`
against its published `outputSchema` now has none to validate against. That's allowed by
MCP (`outputSchema` is optional), and the data is unchanged.

## 2.4.0

The MCP surface moves to the MCP **2026-07-28** revision (mcp-handler 2.x on the MCP
SDK v2). Clients on that revision connect natively; 2025-era clients keep working
unchanged. Nothing changes for an agent beyond the two points marked **Observable**.

- **Both MCP generations on `/api/mcp`.**
  - 2026-07-28: stateless, with the protocol version, client info and client
    capabilities in each request's `_meta`, and `server/discover` for the server's
    identity, capabilities and instructions. A version the server doesn't speak gets
    `UnsupportedProtocolVersionError`, listing the supported ones.
  - 2025-era Streamable HTTP clients (the `initialize` handshake) are served by the
    SDK's stateless fallback from the same handler. Same tools, schemas and results.
  - `serverInfo.version` is still the NavWebMcp semver, and `AGENT_INSTRUCTIONS` is
    still sent: in `server/discover` on 2026-07-28, in `initialize` before.
- **Observable: native tools answer bad arguments with NavWebMcp's `INVALID_INPUT`.**
  A natively called (promoted) tool used to be checked by the SDK first, which answered
  a bare text line (since 1.1.0) without naming the field. Now `execute()` checks it, so
  the error is `{ code: "INVALID_INPUT", retryable, details, hint, requestId, callId }`,
  the same as on `invoke` and `/api/call`. `INVALID_INPUT` keeps its meaning.
- **Observable: the old HTTP+SSE transport is gone.** `/api/sse` and `/api/message`
  answer 404 (the transport was already switched off in 1.x config). GET on
  `/api/mcp` is 405: serving is stateless, and nothing pushes yet (MCP Events is planned
  for a later release). `subscriptions/listen` is refused.
- **Unchanged:** every tool name, input and output JSON Schema (`tools/list` now
  publishes exactly what `describe_tool` and WebMCP publish, from one converter),
  `capabilityHash`, credits and their `_meta`, idempotency, `$ref` batches, the
  `format` option, bearer-token auth, body limits and the audit trail.
- Not a protocol change, but measured: per-call latency on the MCP lanes of
  `scripts/bench.mjs` is roughly halved, with identical token counts.

## 2.3.0

Compact text blocks on MCP: fewer tokens for the same result. Opt-in; the default is the
indented JSON every client gets today.

- **`format`: `"pretty"` (default) or `"compact"`.** Decides how the JSON in a tool
  result's text block is written: `JSON.stringify(x, null, 2)` or `JSON.stringify(x)`.
  Success data, errors, and the in-band credit refusals at the door all follow it.
- **Chosen per connection** with the `X-NavWebMcp-Format` header or `?format=` on the MCP
  URL (the header wins), so a user can set it once where the server is configured; a model
  can't. **Per call**, `_meta["navwebmcp/format"]` overrides the connection, both ways.
  Unknown values are ignored, never an error.
- **Unchanged:** `structuredContent`, `_meta`, the `[credits]` and `[idempotency]` text
  notes, credit charges (`bytesOf` already measures compact JSON), `/api/call` (already
  compact) and the in-page WebMCP surface (returns objects, not text).
- Why: indentation grows with nesting depth, so batch replies (2.2.0 `$ref` chains) paid
  the most for it.

## 2.2.0

Dependent batches: a multi-step flow in one round trip. Additive; a batch without `$ref`
runs exactly as before.

- **`$ref` in `invoke({ calls })`.** Any argument value, at any depth, may be
  `{ "$ref": "<i>.<path>" }`: a value from earlier call `i`'s Result, e.g.
  `"0.data.slots[0].id"`. The path is `.key` and `[n]` steps only; no filters, wildcards
  or functions. Selection belongs in the operation's own inputs (see `searchAvailability`
  below), which keeps the grammar small for every implementation.
- **Checked first.** A ref that doesn't parse, or points at the same or a later call,
  makes the whole batch `INVALID_INPUT` with one `details` entry per bad ref
  (`calls.<i>.args.<path>`); nothing runs. Refs can't form cycles. `$ref` in the
  single-call form is `INVALID_INPUT`.
- **Order.** A call with a `$ref` waits for the calls it refers to. Otherwise the plain
  batch rules hold: parallel-safe calls run at once; the rest run in request order, after
  the parallel-safe calls that don't depend on them.
- **`DEPENDENCY_FAILED`** (new code, `retryable: false`): the referenced call failed, or
  the path isn't in its result (an empty list, a missing key). The call isn't run; its
  `details` name the ref and the reason. Calls depending on it fail the same way.
- **Nesting.** Refs inside a nested `invoke`'s own `calls` belong to that inner batch.
- **Unchanged:** fan-out limits (skipped calls don't count), the up-front credit charge,
  and idempotency: each write keeps its own `idempotencyKey`, hashed over the resolved
  arguments.
- `invoke`'s description and its `calls[].args` schema document the syntax, so
  `capabilityHash` changes for every role.

Business operation (not a protocol change; it moves `capabilityHash` only):
`searchAvailability` takes an optional `time` (HH:MM) and returns only the slot at that
time, so `"0.data.slots[0].id"` is the slot the guest asked for.

## 2.1.0

Idempotency keys: safe retries of writes. Additive; nothing an agent does today changes
unless it passes a key.

- **`idempotencyKey` on every server-side write.** Each `permission: "write"` operation
  accepts an optional `idempotencyKey` (1–128 chars). It is added centrally (in
  `defineOperation`), so it is published in every input schema (MCP `tools/list`,
  `describe_tool`, WebMCP) and the strict-input rule still holds. Not on reads, `invoke`
  (its nested writes take their own keys) or the in-page `ui_*` ops. `execute()` strips
  the key before the handler runs.
- **Semantics.** A key is scoped to (user, operation, key). The server stores a SHA-256 of
  the canonical arguments and, once the call succeeds, its full Result, for 24 h
  (`IDEMPOTENCY_TTL_SECONDS`).
  - Same key, same arguments: the stored Result, plus `idempotency: { key, replayed: true }`
    on the envelope. The handler does not run.
  - Same key, other arguments: `IDEMPOTENCY_CONFLICT` (new code, `retryable: false`).
  - Same key while the first call still runs: `IDEMPOTENCY_IN_PROGRESS` (new code,
    `retryable: true`).
  - A call that fails (any error, including `CONFIRMATION_REQUIRED` and a thrown
    `HANDLER_ERROR`) frees its key, so the corrected retry runs. Gate failures before the
    handler (input, RBAC, credits) never claim it.
  - `HANDLER_TIMEOUT` with a key keeps the key pending until the handler really finishes,
    then stores its outcome. The error is then `retryable: true`, with a hint to resend the
    same call. Without a key it is unchanged (`retryable: false`). A pending claim expires
    after 5 min (`IDEMPOTENCY_PENDING_TTL_MS`) in case an instance dies.
- **Storage.** Redis when `REDIS_URL` is set: the claim is one Lua script (read, else
  write with a TTL), so exactly one instance runs a key; completion and release only
  touch a claim they own. Per process otherwise, and while Redis is down (fail open, as for
  the rest of shared state).
- **Composites.** A write nested under a keyed call gets a derived key,
  `<key>/<operation>#<n>`, so a retried `book` is idempotent end to end.
- **Credits.** A top-level replay is charged the per-request cost (1) only; so is an
  `invoke` single call that relays a replay.
- **Manifest.** `describe_tool` and `getCapabilities` carry `idempotent: true` on these
  operations (absent otherwise). MCP annotations gain `idempotentHint: true`.
  `capabilityHash` changes for every role, since the write operations' input schemas grew.
- **Surfaces.** MCP: a replay also carries `_meta["navwebmcp/idempotency"]` and an
  `[idempotency] …` text block; `structuredContent` is the op's own data as before.
  `POST /api/call`: a replay is HTTP 200 with `Idempotent-Replayed: true`;
  `IDEMPOTENCY_CONFLICT` and `IDEMPOTENCY_IN_PROGRESS` are HTTP 409.
- **Audit.** SOC2 events carry `idempotencyKey`, and `replayed: true` on a replay, so a
  replayed create isn't mistaken for a second one.
- **Hints.** `HANDLER_ERROR` and `HANDLER_TIMEOUT` now point at `idempotencyKey`.

## 2.0.0

Fixes the contract traps that cost agents the most: the double envelope on `invoke`,
two spellings each for "bad input" and "no such operation", errors with nothing to act
on, a cache key that missed real schema changes, and no notion of "today". **Breaking**;
the migration notes are at the end. Credits (1.4.0) and UI components (1.3.0) are
unchanged.

- **`invoke` single call has no second envelope.** `invoke({ name, args })` now returns
  exactly what the operation returns: its data on success, its own error on failure.
  `success` always means "the operation succeeded".
  - MCP: a failed operation makes the `invoke` call `isError: true` with that
    operation's error. Success data is `structuredContent`, as for a native tool.
    Credits still travel in `_meta` and, when hinted, on the Result.
  - Batch (`{ calls }`) is unchanged: `{ results: [{ success, data | error }, …] }`, in
    request order.
  - Passing both `name` and `calls` is now `INVALID_INPUT`. Before, `calls` was ignored.
- **One set of codes on every surface.** `execute()` no longer takes per-surface codes:
  - Bad input is `INVALID_INPUT` everywhere. `INVALID_ARGS` (invoke, composites,
    `admin.setCreditPolicy`) and the domain code `INVALID_DATE` (`getWeeklyRevenueSummary`)
    are removed.
  - An unknown operation is `UNKNOWN_TOOL` everywhere. `POST /api/call` used to say
    `NOT_FOUND` (still HTTP 404). `NOT_FOUND` now only means a missing entity.
- **Structured errors.** Every operation error now has `{ code, message, retryable }`,
  plus optional fields:
  - `details`: one `{ path, message }` per invalid field (`INVALID_INPUT`)
  - `hint`: a one-line next step
  - `suggestions`: did-you-mean names for `UNKNOWN_TOOL`, only from operations the
    caller's role can see (also on `describe_tool`'s `UNKNOWN_TOOL` entries)
  - `requestId` / `callId`: the request and the call that failed, as recorded in the
    audit trail. When `invoke` relays a failure, `callId` is the inner call's.
  - `retryable` is `true` for `HANDLER_ERROR` and `INSUFFICIENT_CREDITS` (after
    `credits.retryAfterMs`), and `false` for `HANDLER_TIMEOUT`, whose write may have
    landed. The catalogue is `PROTOCOL_ERROR_CODES` in `lib/result.ts`.
  - `execute()` normalises every failure (gates, handlers, credit refusals, timeouts), so
    no operation can return a bare `{code, message}`. The `/api/call` and MCP pre-execute
    refusals (unauthenticated, out of credits, body too large) use the same shape.
- **`getContext` gives agents the platform clock.** New fields: `role`, `now` (ISO 8601),
  `today` (`YYYY-MM-DD`) and `timezone` (`UTC`). Resolve "tomorrow" against these,
  not the agent's own clock. `page` is now `null` on the server. It used to be a
  hardcoded `"booking"` that misled MCP agents.
- **`capabilityHash` covers the full contract.** It hashes each operation's complete
  published input and output JSON Schemas (types, required fields, enums, bounds,
  descriptions), its credit cost, and its `requiresConfirmation` / `untrustedOutput` /
  `alwaysOn` / `runsInPage` flags. Before, it hashed only the schema key names, so
  changing a field's type or making it required left agents on a stale cached schema.
  Expect every hash to change once.

**Migrating from 1.x**
- Drop any `result.data.success` / `result.data.data` unwrapping after a single
  `invoke`: read `result.success` and `result.data` directly.
- Match `INVALID_INPUT` wherever you matched `INVALID_ARGS` or `INVALID_DATE`, and
  `UNKNOWN_TOOL` wherever you matched `NOT_FOUND` for an unknown operation on `/api/call`.
- Errors carry new fields (`retryable` always, the others when they apply). If you
  compare whole error objects, compare `code` instead.
- `getContext().page` is `null` on the server. Use `today` / `timezone` for dates.

## 1.4.0

**Credits: SMB-style flow control.** Every top-level call is metered with credits, so one
agent can't flood the server with many calls, long calls or huge fan-outs. The full spec is
in `docs/credits.md`. All additive, and no client change is required. A client that has never
heard of credits is still paced correctly, and it is told what to do in plain language.

- **Cost of a call.** A fixed per-request cost, plus the operation's weight, plus request and
  response size, plus run time.
  - Only the top-level call pays; nested calls are covered by it.
  - Credits come back with each response, scaled down under server load, and a slow
    trickle refills over time.
  - The caller's window adapts (AIMD).
- **Optional `credits` field on the `Result` envelope:**
  `{ balance, window, charged, granted, retryAfterMs?, heldMs?, hint? }`.
  - It is present only when the caller should change course (low balance, debt, shrunk
    window, held call, refusal).
  - `hint` is one actionable sentence.
- **MCP:**
  - `_meta["navwebmcp/credits"]` carries the state on every metered result;
  - a `[credits] …` text block carries the hint;
  - optional `_meta["navwebmcp/credits"].request` asks for more credits.
- **HTTP:**
  - `X-NavWebMcp-Credits-{Balance,Window,Charged,Granted}` response headers;
  - optional `X-NavWebMcp-Credit-Request` request header;
  - a refusal is `429` with `Retry-After`.
- **`getContext` gains an optional `credits` snapshot.**
- **Every function shows its credit cost before it is called.** The function entries of
  `explore`, `search` and `describe_tool`, and the tools in the `getCapabilities` manifest,
  carry `credits`. That is the cost of one call on its own: 1 per request plus the
  operation's weight. On MCP, each tool in `tools/list` carries
  `_meta["navwebmcp/credits"] = { cost }`. The cost is part of the `capabilityHash`
  fingerprint, so a change in an operation's cost invalidates cached manifests.
- **Refusals at the door.** A caller over its in-progress limit (8 agents / 16 people per
  instance), or already out of credits, gets `INSUFFICIENT_CREDITS` with a hint before its
  request does any work. On MCP this is a tool result with `isError`; on HTTP it is 429.
- **Malformed MCP bodies** (not a JSON-RPC object or batch) get HTTP 400 with JSON-RPC
  `-32700`.
- **New error codes:**
  - `INSUFFICIENT_CREDITS`: refused, nothing ran;
  - `FANOUT_LIMIT`: nesting deeper than 3 levels, or more than 200 operations under one call;
  - `HANDLER_TIMEOUT`: the operation passed its deadline (15 s by default).

## 1.3.0

**Agent-operable UI components.** Agents can now change what the user *sees*, such as a
table's filters and sort or the active tab, without touching the DOM. Components publish a
typed state contract and agents patch it. The full spec is in `docs/ui-components.md`. All
additive.

- **Four new always-on meta-ops:** `ui_list`, `ui_get_state`, `ui_set_state`, `ui_action`.
  - They change only the view, never business data, so they never require confirmation.
  - `ui_set_state` and `ui_action` are `permission: "write"`, but they are not
    destructive or consequential.
- **Component contract:** `{ id, kind, title, stateSchema, state, version, actions, view }`.
  - There are two standard kinds. `table` is `{ filters, sort: [{column, direction}] }`, and
    `tabs` is `{ activeTab }`.
  - `version` supports optimistic concurrency through `expectedVersion`.
- **Patch semantics:** objects merge, arrays and scalars replace, and `null` clears a key.
  The merged state must validate against `stateSchema`.
- **Two reach paths with the same behaviour.**
  - The in-page agent goes straight to the page's component registry.
  - MCP clients go through a server relay to the caller's own open tab. The relay endpoints
    are `POST /api/ui/snapshot` and `POST /api/ui/relay`, and they use Redis when
    `REDIS_URL` is set.
- **New error codes:** `UI_COMPONENT_NOT_FOUND`, `UI_INVALID_PATCH`, `UI_STALE_STATE`,
  `UI_UNKNOWN_ACTION`, `UI_NO_ACTIVE_PAGE`, `UI_TIMEOUT`.
- **New `Operation` field `runsInPage`.** On the in-page surface, ops with this field are
  served by the page, not by `/api/call`.
- **Reference components:**
  - `tasks.table` (Task Search), which also gains a sort control.
  - `app.nav` (the tab bar).
- **Business op change (moves `capabilityHash` only):** `searchTasks` takes optional
  `sortBy` and `sortDir`.

## 1.2.0

Closes the remaining in-page gaps against the WebMCP draft of 13 Nov 2026, and fixes the
composite rollback. All additive.

- **Cancellation.** `execute(input, {signal})` now receives an `AbortSignal`, and the
  polyfill's `executeTool(name, input, {signal})` supports cancelling, as in the spec.
  - Aborting rejects with the caller's reason, aborts the tool's own signal, fires
    `toolcancel`, and ignores any later result.
  - AgentBridge passes the signal on to the server request.
  - **New error code `CANCELLED`:** the caller cancelled while a confirmation dialog was
    open, so the op was never sent to the server.
- **Events.** `toolactivated` (`ToolActivatedEvent`) and `toolcancel` (`ToolCancelEvent`)
  are fired at `modelContext` with `toolName`. The `ontoolactivated` / `ontoolcancel`
  handler attributes work too.
- **Duplicate names.** Registering a duplicate tool name now rejects with
  `InvalidStateError`. Before this, it silently replaced the first tool.
- **`seatGuest` / `hostVipGuest` no longer try to roll back with `checkOutGuest`.** That
  call was missing `confirm`, so it was always rejected and never ran. And checking out
  isn't an undo anyway: it bills the visit and frees the table, which would be the wrong
  result for a guest who really was seated. Both composites now follow `book`:
  - If the check-in isn't visible afterwards, the result is `VALIDATION_FAILED`.
  - `seatGuest` reports a stale occupancy re-check as `validated: false` instead of
    failing.

## 1.1.0

Adopts the WebMCP `outputSchema` member (webmachinelearning/webmcp#254, in the draft of
13 Nov 2026) and the matching MCP `outputSchema` / `structuredContent` pair. All
additive; deliberate differences from the WebMCP spec are listed in
`docs/webmcp-alignment.md`.

- **Every operation declares an output schema** (the shape of its success `data`).
  - MCP `tools/list` publishes it as `outputSchema`. Successful `tools/call` results
    carry `structuredContent` (that same data), and still include the JSON text block.
  - In-page WebMCP tools publish it wrapped in the `Result` envelope, since that is what
    `execute()` resolves to: `{success: true, data} | {success: false, error}`.
  - `describe_tool` returns `outputSchema` next to `inputSchema`.
- **Tool annotations.**
  - WebMCP: `readOnlyHint`, `consequentialHint` (= requiresConfirmation) and
    `untrustedContentHint` (ops returning staff/guest-written text).
  - MCP: `readOnlyHint`, `destructiveHint` and `title`.
  - `invoke` is never marked read-only. It is declared `permission: "read"`, but it can
    dispatch any op, including destructive ones, so its annotations are
    `readOnlyHint: false`, `destructiveHint` / `consequentialHint: true`.
- **Unknown input keys are rejected** with `INVALID_INPUT` / `INVALID_ARGS`. Before this
  they were silently dropped, which contradicted the `additionalProperties: false` every
  published input schema already declared. A misspelt optional field used to "succeed"
  while doing nothing.
- **Tighter input validation.** Every input string now has a length limit or a format.
  `YYYY-MM-DD` dates are validated on the finance ops, `book.time` must be `HH:MM`, ids
  must be non-empty, and money/points fields are capped at 100000.
- **MCP error results** are always `{code, message}` in the text block. The
  `UNAUTHENTICATED` and `FORBIDDEN` paths used to send the whole `Result` envelope there
  instead.
- `capabilityHash` now also changes when an operation's output schema changes.

## 1.0.0

First versioned protocol. Named **NavWebMcp** — the layer of progressive tool
disclosure, RBAC, and composite operations on top of the W3C WebMCP draft standard.

- `getCapabilities` returns `{ protocolVersion, capabilityHash, count, tools }`.
- **Breaking vs. pre-1.0:** the single `version` field is removed. It conflated a
  semver contract with a content hash. `protocolVersion` is global (identical for
  every role); `capabilityHash` is role-scoped (a cache-bust key over the caller's
  visible operations).
- MCP `serverInfo.version` is the semver, not the hash.
- In-page: `document.modelContext.protocolVersion` (declared non-spec extension).
- `agentbridge.describe()` returns `protocol` + `protocolVersion`, replacing a
  hardcoded `"1.0"`.
- Ships alongside `skills/navwebmcp-agent/` — skill revision `1.0.0`, valid for
  protocol range `>=1.0.0 <2.0.0`.
