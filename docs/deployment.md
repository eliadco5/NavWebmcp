# Deploying and configuring

What changes between `npm run dev` and a real deployment: shared state, sign-in, the secrets and limits you can set, and the security controls that are on either way. For an auditable (SOC 2) configuration, also read [management-soc2.md](management-soc2.md#running-it-in-an-auditable-configuration).

## Shared state on Vercel (optional)

By default every store (reservations, CRM, tasks, housekeeping, finance, the audit log) is in-memory per process — fine for `npm run dev`, but on Vercel each serverless instance has its own memory, so an MCP-driven write and a browser's poll can land on different instances and never see each other's data.

To fix this on a real deployment, add a Redis database via the Vercel Marketplace (Project → Storage → Marketplace Database Providers) and connect it to Production/Preview/Development. That injects a `REDIS_URL` connection string, which `lib/shared-state/` (built on `node-redis`) picks up automatically — no code changes needed. Without it, the app transparently falls back to today's in-memory behavior; this is why `npm test` and local dev need zero setup. `vercel env pull .env.development.local` will only pick this up if the integration is also connected to the Development environment, not just Production.

If Redis is configured but unreachable, the app degrades to the same in-memory behaviour instead of hanging: the first connection attempt gives up after `REDIS_CONNECT_TIMEOUT_MS` (default 1500), after which requests skip Redis for `REDIS_RETRY_COOLDOWN_MS` (default 30000) while the client reconnects in the background. Commands on a dropped connection fail immediately rather than queueing (`lib/shared-state/redis.ts`). Keys are namespaced by `VERCEL_ENV`, so a preview deployment and production never share data even on the same Redis.

What Redis holds: the business stores, the audit trail, metrics, sessions and agent clients, credit ledgers, idempotency records and which tools each token has loaded. To test against a real Redis locally, see [development.md](development.md#testing-against-a-real-redis-locally).

## Demo mode

Sign-in is required: opening the app without a session takes you to `/login`.

The demo shortcuts are the built-in accounts (alice, bob, carol) with the password published in the README, the role switcher, "Reset demo data" and the simulated payment gateway. Since 3.11.1 they are **opt-in**: a production deployment has none of them unless you choose demo mode.

| `DEMO_MODE` | Behaviour |
|---|---|
| unset | Production (`next start`, Vercel): **no demo shortcuts**, so with `AUTH_MODE=local` nobody can sign in; use `AUTH_MODE=idp`. `next dev` and the tests: as `on`. |
| `on` | The demo shortcuts. Login required. |
| `true` | The demo shortcuts, and no login: a first-time visitor lands signed in as alice (customer). |
| `false` | No demo shortcuts, anywhere. |

`AUTH_MODE=idp` always turns the demo shortcuts off, whatever `DEMO_MODE` says. Turning them off also ends every existing session, agent token and OAuth grant of a built-in account. `GET /api/admin/health` reports the mode (`deployment`), and the server logs a warning at startup while demo mode is on in production.

A public demo deployment sets `DEMO_MODE=on` (or `true`) and its own `AUTH_SECRET`. Locally, `npm run start:demo` runs the production build that way.

## Configuration reference

Every environment variable the app reads. In `npm run dev` all are optional: with none set, the app runs with in-memory state, the demo accounts and built-in development keys. In production (`NODE_ENV=production`) the built-in keys are never used (3.11.1).

**Secrets and identity.** Set the first two on every deployment.

| Variable | Default | What it does |
|---|---|---|
| `AUTH_SECRET` | development: a built-in key; production: **none** | Signs session cookies, agent tokens, OAuth codes, sign-in state and service tokens. In production without it nothing is issued or accepted, so nobody can sign in; the startup log and `/api/admin/health` say so |
| `AUDIT_HMAC_KEY` | `AUTH_SECRET`; development: a built-in key; production: none (the chain is unkeyed) | Key for the audit hash chain. Keep it apart from `AUTH_SECRET` |
| `CONFIRMATION_SECRET` | `AUTH_SECRET`; development: a built-in key; production: none (confirmations refused) | Signs confirmation tokens and paging cursors |
| `EVENTS_WEBHOOK_KEY` | `AUTH_SECRET`; development: a built-in key; production: none (no webhooks) | Seals webhook signing secrets at rest |
| `MCP_RESOURCE_URL` | `https://$VERCEL_PROJECT_PRODUCTION_URL/api/mcp`, else `http://localhost:3000/api/mcp` | The audience agent tokens are bound to (RFC 8707). Must match the URL agents connect to |
| `DEMO_MODE` | unset | `on`, `true` or `false`; see [Demo mode](#demo-mode) |

**Payments** (3.8.0; 3.11.1: the simulated gateway only when chosen). `payBill` takes the card on this site's own page.

| Variable | Default | What it does |
|---|---|---|
| `STRIPE_SECRET_KEY`, `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` | unset | Both set: payments go through Stripe. Only one set is a configuration error: every payment is refused, even in demo mode |
| `PAYMENTS_GATEWAY` | unset | `simulated`: the simulated gateway outside demo mode (a test deployment). It approves Stripe's test cards and moves no money |
| `PAYMENTS_CURRENCY` | `USD` | The currency bills are charged in |
| `PAYMENTS_MERCHANT_NAME` | `AgentBridge Hospitality` | Shown on the payment page and to wallets |

Without Stripe, the simulated gateway runs only in demo mode or with `PAYMENTS_GATEWAY=simulated`. Otherwise there is none: `payBill` answers `GATEWAY_ERROR` before a payment page opens. Each payment names its `gateway` and `chargeId`, and `/api/admin/health` warns while payments are simulated.

**OAuth for MCP clients** (2.12.0). The app is its own OAuth 2.1 authorization server: an MCP client that connects without a token discovers it, registers, signs the person in in a browser and gets its tokens. Pasted tokens from the Agent tab keep working.

| Variable | Default | What it does |
|---|---|---|
| `OAUTH_ENABLED` | on | `false`: no authorization server (the protected resource metadata lists none), pasted tokens only |
| `OAUTH_ISSUER` | the origin of `MCP_RESOURCE_URL` | The issuer identifier. Keep it stable: clients bind their registration to it |
| `OAUTH_ACCESS_TOKEN_TTL_SECONDS` | `3600` | Access token lifetime, 900 to 28800 |
| `OAUTH_REFRESH_TOKENS` | on | `false`: no refresh tokens; clients sign the person in again when the access token expires |
| `OAUTH_REFRESH_TOKEN_TTL_SECONDS` | `2592000` (30 days) | How long a refresh token lives unused, 1 hour to 90 days. Each use issues a new one; reusing an old one revokes the connection |
| `OAUTH_REFRESH_CHAIN_MAX_SECONDS` | `7776000` (90 days) | 3.11.2: how long a connection lives at most, from its consent, however often it refreshes; then the person signs in again. 1 hour to 365 days |
| `OAUTH_TRUSTED_CLIENT_HOSTS` | unset (any public https host) | Comma-separated hosts allowed as Client ID Metadata Document client_ids. 3.11.2: an authorization error is redirected back to the client only for these (and loopback redirects); otherwise it is shown on this server's page |

**Enterprise-managed authorization** (2.13.0). An MCP client that signed the person in at the organisation's IdP sends an ID-JAG (an identity assertion the IdP issues for this app, after applying its own policy) to `/api/oauth/token` with the JWT bearer grant, and gets an access token with no browser and no consent screen here. On when at least one IdP is trusted and OAuth is on.

| Variable | Default | What it does |
|---|---|---|
| `EMA_ENABLED` | on | `false`: the ID-JAG grant is refused and not advertised |
| `EMA_TRUSTED_ISSUERS` | unset | JSON array of extra ID-JAG issuers: a string, or `{ "issuer", "jwks_uri"?, "algorithms"?, "groups_claim"?, "tenant"?, "link_email_domains"? }`. Without `jwks_uri` the keys come from the issuer's discovery document. Asymmetric algorithms only. The sign-in IdP (`IDP_ISSUER`) is always trusted; list it here to set its `link_email_domains` |

The person's role and grants come from the same `IDP_ROLE_MAP`, `IDP_PERMISSION_MAP` or permissions platform as SSO sign-in. A new identity is linked to an existing SSO account by email only when (3.11.2) the ID-JAG says `email_verified: true`, the email's domain is in that issuer's `link_email_domains`, and the account belongs to another issuer; otherwise it is a new person. When the ID-JAG carries groups, the token never does more than those groups give, also for a linked account, on every request; an empty groups claim is `access_denied`. Only confidential OAuth clients (registered with a client secret) may use the grant. Each ID-JAG is accepted once and may live at most 15 minutes; no refresh token is issued, so the client asks the IdP for a new ID-JAG when its access token expires.

**Organisation sign-in** (2.11.0). With `AUTH_MODE=idp`, people sign in with the organisation's IdP and there are no app passwords or role switcher. Configure OIDC, SAML or both; the login page offers whichever is set.

| Variable | Default | What it does |
|---|---|---|
| `AUTH_MODE` | `local` | `local`: the built-in users and passwords, as before. `idp`: SSO sign-in |
| `APP_BASE_URL` | the request's host | This app's public origin, for the OIDC callback and SAML ACS URLs |
| `IDP_ISSUER`, `IDP_CLIENT_ID`, `IDP_CLIENT_SECRET` | unset | OIDC: the issuer (discovery), and this app's client. Register `<APP_BASE_URL>/api/auth/oidc/callback` as the redirect URI |
| `IDP_SCOPES` | `openid email profile` | Scopes asked for at sign-in |
| `IDP_ROLES_CLAIM` | `groups` | The ID token (or userinfo) claim holding the person's groups |
| `IDP_ALLOW_HTTP` | off | Allow a plain-http issuer other than localhost (never in production) |
| `SAML_ENTRY_POINT`, `SAML_IDP_CERT` | unset | SAML: the IdP's single sign-on URL, and its signing certificate (PEM or base64; several separated by commas). Assertions must be signed |
| `SAML_IDP_ISSUER` | `SAML_ENTRY_POINT` | The IdP's entity id, recorded as the identity's issuer |
| `SAML_SP_ENTITY_ID` | `<APP_BASE_URL>/api/auth/saml/metadata` | This app's entity id. Its metadata (with the ACS URL `/api/auth/saml/acs`) is served at `/api/auth/saml/metadata` |
| `SAML_GROUPS_ATTRIBUTE`, `SAML_EMAIL_ATTRIBUTE` | `groups`, `email` | Assertion attributes holding the groups and the email |
| `IDP_ROLE_MAP` | `{}` | Group → role, e.g. `{"hotel-front-desk":"support","hotel-managers":"admin"}`. Several groups give the highest role; none mapped means no access |
| `IDP_PERMISSION_MAP` | `{}` | Group → per-operation `grant` and `deny` lists, e.g. `{"finance-readers":{"grant":["listPayments"]},"contractors":{"deny":["issueRefund"]}}`. A deny always wins |
| `IDP_PERMISSIONS_SOURCE` | `claims` | `claims`: the groups the IdP sent at the last sign-in. `platform`: ask `IDP_PERMISSIONS_URL` on every request (cached) |
| `IDP_PERMISSIONS_URL`, `IDP_PERMISSIONS_TOKEN` | unset | The organisation's permissions service and its bearer token: `GET ?issuer=&subject=&email=` → `{ active, groups }` or `{ active, role, grants, denies }`; 404 or `active: false` deprovisions the person |
| `IDP_PERMISSIONS_CACHE_SECONDS`, `IDP_PERMISSIONS_TIMEOUT_MS` | `60`, `2000` | How long an answer is reused, and how long to wait for one. Unreachable: the call is refused as retryable, never widened |
| `IDP_CLAIMS_MAX_AGE_SECONDS` | `604800` (7 days) | 3.11.2, `claims` source: an OAuth refresh needs an SSO sign-in no older than this, so a person removed at the IdP keeps an agent connection at most this long (plus one access token lifetime). 1 hour to 90 days |

**Shared state.**

| Variable | Default | What it does |
|---|---|---|
| `REDIS_URL` | unset (in-memory, per process) | Shared state across instances |
| `REDIS_CONNECT_TIMEOUT_MS` | `1500` | Give up on the first connection after this |
| `REDIS_RETRY_COOLDOWN_MS` | `30000` | Skip Redis this long after a failure |
| `REDIS_COMMAND_TIMEOUT_MS`, `REDIS_SOCKET_TIMEOUT_MS`, `REDIS_PING_INTERVAL_MS` | `1000`, `3000`, `1000` | Detect a hung Redis and skip it instead of waiting |
| `STATE_LOCK_MAX_MS` | `30000` | Watchdog on the per-instance state lock |
| `VERCEL_ENV` | `dev` | Redis key namespace (set by Vercel) |

**Protocol limits.**

| Variable | Default | What it does |
|---|---|---|
| `OP_DEADLINE_MS` | `15000` | Handler deadline before `HANDLER_TIMEOUT` (an operation may set its own `deadlineMs`) |
| `MAX_BODY_BYTES` | `65536` | JSON request body cap |
| `IDEMPOTENCY_TTL_SECONDS` | `86400` | How long an idempotent result is kept for replay |
| `CONFIRMATION_SECRET` | `AUTH_SECRET`, then an insecure built-in default | Signs confirmation tokens (2.6.0), list cursors (2.7.0) and event cursors (2.9.0). Must be the same on every instance |
| `CONFIRMATION_TTL_SECONDS` | `300` | How long a confirmation token stays valid |
| `REQUIRE_CONFIRMATION_TOKEN` | on (3.0.0) | An agent's bare `confirm: true` is refused; it must use the preview's token (or MCP elicitation). `false` accepts it, audited as `asserted`, as 2.x did |
| `IDEMPOTENCY_PENDING_TTL_MS` | `300000` | How long a claim for a call still running blocks its key (covers an instance that died) |
| `IDEMPOTENCY_REDIS_TIMEOUT_MS` | `500` | Longest an idempotency check waits on Redis before using memory |
| `EVENTS_RETENTION_SECONDS` | `259200` (3 days) | How far back an `events/poll` cursor may resume (2.9.0); older cursors get `truncated: true`. Longer keeps more in Redis |
| `EVENTS_MAX_PER_TYPE` | `10000` | Most events kept per event type, whatever their age |
| `EVENTS_POLL_MS` | `5000` | The `nextPollMs` an `events/poll` recommends (at least 1000) |
| `EVENTS_REDIS_TIMEOUT_MS` | `500` | Longest an event read or write waits on Redis before using memory |
| `LOGIN_MAX_ATTEMPTS`, `LOGIN_WINDOW_S` | `10`, `300` | Sign-in throttle: failed attempts per IP and username per window |

**Credits.** `CREDITS_ENABLED` (default on), the per-profile `CREDITS_AGENT_<FIELD>` and `CREDITS_HUMAN_<FIELD>` overrides, `CREDITS_MAX_INFLIGHT_AGENT` / `_HUMAN`, `CREDITS_CAPACITY`, `CREDITS_LAG_HIGH_MS` / `_LOW_MS`, `CREDITS_HOLD_STALE_MS`, `CREDITS_MEMORY_MAX_LEDGERS` and `CREDITS_REDIS_TIMEOUT_MS`: see [credits.md § 15](credits.md#15-configuration).

**Audit and telemetry export.**

| Variable | Default | What it does |
|---|---|---|
| `AUDIT_RETENTION_DAYS` | `365` | In-store audit retention |
| `AUDIT_WEBHOOK_URL`, `AUDIT_WEBHOOK_SECRET` | unset | Audit export webhook, and its HMAC signing secret |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset | OpenTelemetry collector: audit logs, traces and metrics |
| `OTEL_EXPORTER_OTLP_HEADERS` | unset | `k1=v1,k2=v2` sent with every OTLP request |
| `OTEL_SERVICE_NAME` | `navwebmcp` | OTLP `service.name` |
| `OTEL_TRACES_EXPORTER`, `OTEL_METRICS_EXPORTER` | unset | Set to `none` to switch either off |

**Bug reports to Jira** (the in-app "Report a bug" inspector). All four of the first variables must be set, or reports are only stored in the app.

| Variable | Default | What it does |
|---|---|---|
| `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN`, `JIRA_PROJECT_KEY` | unset | Where and as whom to file the issue |
| `JIRA_ISSUE_TYPE` | `Bug` | Issue type to create |

**Scripts only.** `BENCH_BASE` (default `http://localhost:3000`) points `scripts/bench.mjs` and `scripts/speedbase.mjs` at another server; `REDIS_LIVE_URL` points `npm run test:redis` at an existing Redis.

## Security model

| Control | Implementation |
|---|---|
| Browser authentication | HMAC-signed session cookie carrying a session id; ended server-side on logout or admin revocation |
| Cross-site requests (3.11.2) | Every cookie-authenticated `POST`/`PUT`/`PATCH`/`DELETE` refuses an `Origin` other than the app's (403) and a JSON body not sent as `application/json` (415). `/api/admin/*` also refuses a missing `Origin`, and `/api/call` requires `x-navwebmcp-channel: ui` or `webmcp` (400 otherwise): only `ui` is a person |
| SSO sign-in binding (3.11.2) | A SAML sign-in finishes only in the browser that started it (a nonce cookie bound to the RelayState), and each assertion is remembered for as long as it could be accepted (refused outright beyond 24 h). Each OIDC and SAML transaction finishes once |
| MCP HTTP authentication | RFC 8707 audience-bound Bearer token, 8-hour TTL, naming an agent client that can be revoked on its own |
| Single execution path | `execute()` — every call from every surface gets the same RBAC, validation, audit and metrics |
| Input validation | Zod schema on every call |
| RBAC | Per-operation `roles` array, checked at every call boundary |
| Destructive confirmations | `requiresConfirmation: true` — preview + one-use token, MCP elicitation, UI dialog; an agent's bare `confirm: true` is refused (`REQUIRE_CONFIRMATION_TOKEN=false` to allow) |
| Actor attribution | Every call and every created/changed record says whether a person, an agent (which one) or the system acted, and on whose behalf |
| Audit trail | Append-only, HMAC hash-chained, redacted, 365-day retention, exportable to a SIEM; denials and sign-in events included |
| Admin access | `/api/admin/*` and `admin.*` operations behind one guard; denied attempts are audited |
| Activity feed scoping | `/api/audit` shows non-admins only their own calls in full |
| Flow control | SMB-style credits per agent client and per person: charged by op type, size and run time, granted back under server control; plain-language hints in results ([Credits](credits.md)) |
| Request shape limits | Nesting ≤ 3 levels, ≤ 200 operations and ≤ 4 MB of results per request (`FANOUT_LIMIT`), `$ref` arguments ≤ 64 KB once filled in, ≤ 20 messages per JSON-RPC batch, 15 s handler deadline, 64 KB JSON bodies counted as received on every route (16 KB OAuth, 256 KB SAML ACS), operation names ≤ 128 characters, search globs matched in linear time (3.11.3) |
| Shared-state bounds (3.11.4) | Per customer at most `MAX_ACTIVE_RESERVATIONS` (10) active reservations; slots only from today to `BOOKING_HORIZON_DAYS` (180) ahead; staff collections capped (`MAX_GUESTS` 5,000, `MAX_TASKS` 2,000, `MAX_SHIFT_NOTES` 1,000, `MAX_COMMUNICATIONS` 5,000, `MAX_INSPECTIONS` 2,000, `MAX_ADJUSTMENTS` 5,000, `MAX_RESERVATIONS` 5,000; `LIMIT_REACHED` past them); at most `MAX_AGENT_CLIENTS_PER_USER` (20) live agents per person, `MAX_AGENT_CLIENTS_PER_HOUR` (30) new; 50 bug reports of at most 512 kB, 10 submissions an hour per person; 16 UI tabs per person. Section sizes on `/api/admin/health` |
| Approvals and payments (3.12.1) | A service may have at most `SERVICE_MAX_PENDING_APPROVALS` (20) requests waiting for its owner (`RATE_LIMITED` past it); an identical request returns the waiting one. A bill is claimed for 15 minutes while its payment runs; a gateway timeout leaves it claimed (the outcome is unknown), so check the gateway before paying again |
| Redis fails closed (3.12.2) | With `REDIS_URL` set, revocations, credit policies and used confirmation tokens need Redis: a revocation or policy Redis didn't take answers `503`; a credential not checked within `REVOCATION_GRACE_SECONDS` (60) is refused while Redis can't be read; a token's first use is refused (retryable) until Redis confirms it. Service webhook secrets are sealed at rest with a key derived from `AUTH_SECRET` (rotating it means registering the webhooks again) |
| Anonymous outbound fetches (3.11.3) | Client metadata documents: at most 20 uncached lookups per address per 5 minutes, a cache of at most 1,000 clients, each URI ≤ 500 characters |
| Sign-in throttle | 10 failed sign-ins per IP per 5 minutes, then HTTP 429 |
| Capability versioning | DJB2 hash over each operation's full schemas, flags and cost — agents detect registry changes |
| Idempotent writes | A keyed write runs at most once per user, operation and key, across instances ([protocol § 5](protocol.md#5-execute)) |
| Token audience binding | RFC 8707 — a token minted for this server cannot be replayed elsewhere |
