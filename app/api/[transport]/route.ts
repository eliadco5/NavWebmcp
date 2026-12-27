import { auditDoorRefusal, auditTokenRejection } from "@/lib/audit/refusals";
import { claimsForToken, inspectRejectedToken } from "@/lib/auth-tokens";
import { createMcpHandler, withMcpAuth } from "mcp-handler";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { formatFromRequest, formatText, getMcpContext, registerMcpTools, setAppsHost, setSiteOrigin, withMcpAuthRole } from "@/lib/adapters/mcp";
import { appOrigin } from "@/lib/access/signin";
import { registerAppsResources, appsDeclared, isAppsHost, noteInitialize, APPS_EXTENSION_ID } from "@navwebmcp/server/mcp";
import { meterResourceRead, registerEvents } from "@/lib/adapters/mcp-events";
import { drainDue } from "@/lib/events/webhooks/deliver";
import { inBackground } from "@/lib/events/webhooks/background";
import { EMA_EXTENSION_ID, emaEnabled } from "@/lib/oauth/id-jag";
import { CLIENT_CREDENTIALS_EXTENSION_ID, clientCredentialsEnabled } from "@/lib/oauth/client-credentials";
import { SERVICE_TOKEN_PREFIX, claimsForServiceToken } from "@/lib/auth-tokens";
import { serviceTokenRevoked } from "@/lib/management/service-tokens";
import { serviceMaxCallsPerHour } from "@/lib/services/auth";
import { publicOperations } from "@/lib/services/grant";
import { roles, type ServiceIdentity } from "@navwebmcp/server";
import { attachSkills } from "@/lib/skills";
import { scopesForRole } from "@/lib/auth";
import type { Role } from "@/lib/auth";
import type { TokenScope } from "@navwebmcp/server";
import type { Principal } from "@navwebmcp/server";
import { authenticateAgentToken, requestInfo } from "@/lib/management/auth";
import { PROTOCOL_VERSION } from "@navwebmcp/server";
import { AGENT_INSTRUCTIONS } from "@/lib/agent-instructions";
import { withSharedState } from "@/lib/shared-state";
import { declaredTooLarge, readTextCapped } from "@/lib/http-limits";
import { gateHint, withResponseGate } from "@/lib/credits/gate";
import { personFrozen, quickRefusal } from "@/lib/credits";
import { fail } from "@navwebmcp/server";
import { cancelStream } from "@/lib/events/stream";

// mcp-handler needs the Node runtime (lib/adapters/mcp.ts uses AsyncLocalStorage
// from async_hooks) — don't let this get inferred to edge.
export const runtime = "nodejs";
// Vercel's own function timeout.
export const maxDuration = 60;

// mcp-handler 2.x on the MCP SDK v2: serves the 2026-07-28 revision natively
// (stateless; per-request `_meta` envelope; `server/discover`) and 2025-era
// Streamable HTTP clients from the same handler, through the SDK's stateless
// fallback. A new server is built per request, so registerMcpTools sees this
// request's caller and loaded tools. The old HTTP+SSE transport is gone.
// Since 2.9.0 it also serves two MCP extensions, advertised in server/discover:
// Events (events/list, events/poll) and Skills (skills/list, skills/get and the
// skill's files through resources/read). Since 3.1.0, MCP Apps: views as ui://
// resources, and on hosts that render them, the tools that show one.
const mcpHandler = createMcpHandler(
  async (server) => {
    registerMcpTools(server);
    registerEvents(server);
    await attachSkills(server);
    registerAppsResources(server, { origin: getMcpContext()?.siteOrigin, meter: meterResourceRead });
    server.server.registerCapabilities({ extensions: { [APPS_EXTENSION_ID]: {} } });
    // 2.13.0: tokens can come from the organisation's IdP (an ID-JAG at /api/oauth/token).
    if (emaEnabled()) server.server.registerCapabilities({ extensions: { [EMA_EXTENSION_ID]: {} } });
    // 3.11.0: services connect with tokens from the client credentials grant.
    if (clientCredentialsEnabled()) server.server.registerCapabilities({ extensions: { [CLIENT_CREDENTIALS_EXTENSION_ID]: {} } });
  },
  {
    serverInfo: {
      name: "agentbridge-booking",
      version: PROTOCOL_VERSION,
    },
    instructions: AGENT_INSTRUCTIONS,
    // No subscriptions/listen streams: a held-open stream would pin a serverless
    // function for its lifetime. (Events push, events/stream, is separate and
    // bounded on its own: lib/events/stream.ts.)
    maxSubscriptions: 0,
  }
);

// Rejects expired/forged tokens AND revoked agent clients (or tokens whose
// authorising session an admin revoked) — see lib/management/auth.ts.
async function verifyToken(req: Request, bearer?: string): Promise<AuthInfo | undefined> {
  if (!bearer) return undefined;
  if (bearer.startsWith(`${SERVICE_TOKEN_PREFIX}.`)) return verifyServiceToken(bearer, () => requestInfo(req.headers));
  const claims = await authenticateAgentToken(bearer, requestInfo(req.headers));
  if (!claims) {
    // 3.13.1 (security P10): a token that doesn't verify is on the record (why,
    // and whose when its signature checks out; never the token). A revoked or
    // deprovisioned one was recorded by authenticateAgentToken.
    if (!claimsForToken(bearer)) await auditTokenRejection({ surface: "mcp", rejection: inspectRejectedToken(bearer), ...requestInfo(req.headers) });
    return undefined;
  }
  const { user, scope } = claims;
  // A read-only token (2.10.0) doesn't carry the write OAuth scope.
  const scopes = scope?.permissions && !scope.permissions.includes("write")
    ? scopesForRole(user.role).filter((s) => s !== "booking:write")
    : scopesForRole(user.role);
  return {
    token: bearer,
    clientId: claims.clientId,
    scopes,
    expiresAt: Math.floor(claims.exp / 1000),
    extra: {
      userId: user.id, role: user.role, sid: claims.sid, ...(scope && { scope }),
      ...(user.principal && { principal: user.principal }),
      // 2.11.0: the IdP user's permissions platform is unreachable; gatedMcp
      // refuses the call as retryable instead of guessing.
      ...(claims.unavailable && { unavailable: claims.unavailable }),
    },
  };
}

// 3.11.0: another service, with its service token (from client credentials at
// /api/oauth/token, or minted by an admin): signature, audience, expiry and the
// service's revocation, as on /api/service/call. Over MCP it reaches only the
// public operations on its list; internal ones stay on /api/service/call.
async function verifyServiceToken(bearer: string, seenOf?: () => { ip?: string; userAgent?: string }): Promise<AuthInfo | undefined> {
  const claims = claimsForServiceToken(bearer);
  // 3.12.2 (security P7): a revocation that can't be read refuses the token.
  if (!claims) {
    await auditTokenRejection({ surface: "mcp", rejection: inspectRejectedToken(bearer), ...seenOf?.() });
    return undefined;
  }
  if (await serviceTokenRevoked(claims).catch(() => true)) {
    await auditTokenRejection({ surface: "mcp", rejection: { kind: "service", reason: "revoked", serviceId: claims.id }, ...seenOf?.() });
    return undefined;
  }
  const service: ServiceIdentity = {
    id: claims.id,
    operations: publicOperations(claims.operations),
    maxCallsPerHour: serviceMaxCallsPerHour(),
    ...(claims.owner && { owner: claims.owner }),
  };
  return {
    token: bearer,
    clientId: `service:${claims.id}`,
    scopes: [],
    expiresAt: Math.floor(claims.exp / 1000),
    extra: { userId: `service:${claims.id}`, role: roles()[0], service },
  };
}

function getService(req: Request): ServiceIdentity | undefined {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (req as any).auth?.extra?.service as ServiceIdentity | undefined;
}

// Correct wrapping order:
// 1. withMcpAuthRole wraps mcpHandler — reads req.auth (set by step 2 before this is called)
// 2. withMcpAuth wraps mcpHandlerWithRole — sets req.auth FIRST, then calls the inner handler
// This guarantees req.auth.extra.role is available when roleContext.run() is called.
function getRole(req: Request): Role | undefined {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (req as any).auth?.extra?.role as Role | undefined;
}

function getToken(req: Request): string | undefined {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (req as any).auth?.token as string | undefined;
}

function getPrincipal(req: Request): Principal | undefined {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (req as any).auth?.extra?.principal as Principal | undefined;
}

function getScope(req: Request): TokenScope | undefined {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (req as any).auth?.extra?.scope as TokenScope | undefined;
}

// withSharedState wraps mcpHandler specifically (not withMcpAuthRole as a
// whole): mcpHandler is what runs registerMcpTools (which reads getLoaded(token)
// — needs Redis-backed state hydrated first) and op.handler (which writes it) —
// see lib/adapters/mcp.ts. createMcpHandler awaits its initializer before
// touching the transport, so hydrate-before/flush-after here brackets the
// entire per-request lifecycle correctly with no change to lib/adapters/mcp.ts.
const lockedMcp = withSharedState(mcpHandler);

// Request gate (lib/credits/gate.ts): one agent client may only hold a few
// places on this instance at once, and a caller already out of credits is
// refused at the door — before the transport builds a server for the request,
// which is the expensive part. Both are answered in-band (a tool result with
// isError), so the model reads why instead of seeing a transport error.
async function gatedMcp(req: Request): Promise<Response> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const auth = (req as any).auth as AuthInfo | undefined;
  // 3.11.0: a service shares its in-flight limit with /api/service/call (SERVICE_MAX_INFLIGHT).
  const service = auth?.extra?.service as ServiceIdentity | undefined;
  const key = service ? `s:${service.id}` : `a:${auth?.clientId ?? (auth?.extra?.userId as string | undefined) ?? "anonymous"}`;
  const first = await bodyMessages(req);
  // 3.13.1 (security P10): refusals at the door are on the record (bounded per caller).
  const door = () => auditDoorRefusal({
    principalKey: key,
    actor: {
      type: "agent", userId: (auth?.extra?.userId as string | undefined) ?? "anonymous", role: (auth?.extra?.role as Role | undefined) ?? "customer",
      assurance: "verified", ...(auth?.extra?.sid ? { sessionId: auth.extra.sid as string } : {}), agent: { clientId: auth?.clientId ?? "" },
      // Scan 2026-12-27 (S4, A2): a service refused here is a service event.
      ...(service && { service: { id: service.id } }),
    },
    channel: "mcp",
    operation: first.find((m) => m.method === "tools/call") ? String((first.find((m) => m.method === "tools/call")!.params as { name?: unknown } | undefined)?.name ?? "tools/call") : String(first[0]?.method ?? "mcp"),
    ...requestInfo(req.headers),
  });
  // 3.13.2 (scan 2026-12-25): a person's freeze holds for every method of
  // every one of their agent clients, events/stream included (checked first).
  const frozenPerson = !service && auth?.extra?.userId ? await personFrozen(auth.extra.userId as string) : false;
  if (first.some((m) => m.method === "events/stream")) {
    if (frozenPerson) {
      await door();
      return refusal(first, "An admin has paused this account's access; nothing was run.", undefined, formatFromRequest(req));
    }
    return streamMcp(req, first, key, auth, door);
  }
  // A 2025-era client cancels a push stream with notifications/cancelled, on a
  // request of its own: stop that stream if it is open on this instance.
  for (const m of first) {
    const requestId = (m.params as { requestId?: unknown } | undefined)?.requestId;
    if (m.method === "notifications/cancelled" && (typeof requestId === "string" || typeof requestId === "number")) {
      cancelStream(auth?.clientId ?? (auth?.extra?.userId as string | undefined) ?? "", requestId);
    }
  }
  // 3.11.4: a person's agents share one bound too, however many agent clients
  // they made: in-flight requests per person, and an admin's freeze of the person.
  const personKey = !service && auth?.extra?.userId ? `u:${auth.extra.userId as string}` : undefined;
  const run = (fn: () => Promise<Response>) => personKey
    ? withResponseGate(personKey, "person", fn, async (limit) => { await door(); return refusal(await bodyMessages(req), gateHint(limit), 1000, formatFromRequest(req)); })
    : fn();
  if (personKey && frozenPerson) {
    await door();
    return refusal(first, "An admin has paused this account's access; nothing was run.", undefined, formatFromRequest(req));
  }
  return run(() => withResponseGate(
    key,
    service ? "service" : "agent",
    async () => {
      // 3.4.0: every MCP request also retries a few webhook deliveries that are due,
      // after the response. On a host whose Cron runs once a day (Vercel Hobby),
      // this is what keeps retries within the spec's 15-minute window.
      inBackground(() => drainDue(3));
      const messages = await bodyMessages(req);
      // 3.1.0: does this client render MCP Apps views? (@navwebmcp/server/mcp)
      const apps = appsDeclared(messages);
      const token = auth?.token ?? "";
      if (apps.initialize !== undefined) noteInitialize(token, apps.initialize);
      setAppsHost(isAppsHost(token, apps.request ?? apps.initialize));
      setSiteOrigin(appOrigin(req));
      // 2.11.0: whose permissions can't be worked out right now get a
      // retryable refusal, never a guess (UNAUTHENTICATED, retryable).
      const unavailable = auth?.extra?.unavailable as string | undefined;
      if (unavailable) return refusal(messages, unavailable, 5000, formatFromRequest(req), "UNAUTHENTICATED");
      // Services aren't metered (3.9.0).
      // 3.11.3: every request that asks for something (not only tools/call), so
      // a frozen or out-of-credit caller can't keep reading resources either.
      if (!service && messages.some((m) => m.id !== undefined && m.id !== null && typeof m.method === "string" && m.method !== "initialize")) {
        const refused = await quickRefusal(key, "agent");
        if (refused) {
          await door();
          return refusal(messages, refused.hint ?? "Out of credits; retry later.", refused.retryAfterMs, formatFromRequest(req));
        }
      }
      return lockedMcp(req);
    },
    async (limit) => { await door(); return refusal(await bodyMessages(req), gateHint(limit), 1000, formatFromRequest(req)); }
  ));
}

// 3.5.0: events/stream holds its request open for up to ~50 s. The spec exempts
// it from general caps on concurrent requests, so it skips the response gate (it
// has its own stream slots, lib/events/stream.ts), and it skips the shared-state
// lock and hydrate: it reads only the event log, and must not hold this
// instance's state lock for its lifetime. Credits still refuse it at the door.
async function streamMcp(req: Request, messages: RpcMessage[], key: string, auth: AuthInfo | undefined, door: () => Promise<void>): Promise<Response> {
  const format = formatFromRequest(req);
  if (messages.length !== 1) {
    return Response.json(messages.filter((m) => m.id !== undefined && m.id !== null).map((m) => ({
      jsonrpc: "2.0", id: m.id,
      error: m.method === "events/stream"
        ? { code: -32602, message: "Send events/stream on its own, not in a batch.", data: { field: "batch" } }
        : { code: -32600, message: "This batch was refused: it holds an events/stream request, which must be sent on its own." },
    })), { status: 200 });
  }
  const unavailable = auth?.extra?.unavailable as string | undefined;
  if (unavailable) return refusal(messages, unavailable, 5000, format, "UNAUTHENTICATED");
  const refused = await quickRefusal(key, "agent");
  if (refused) {
    // 3.13.2: on the record, like every other refusal at the door.
    await door();
    return refusal(messages, refused.hint ?? "Out of credits; retry later.", refused.retryAfterMs, format);
  }
  setSiteOrigin(appOrigin(req));
  return mcpHandler(req);
}

type RpcMessage = { id?: unknown; method?: unknown; params?: unknown };

async function bodyMessages(req: Request): Promise<RpcMessage[]> {
  // 3.11.3: only a POST has messages, and its body was already read under the cap.
  if (req.method !== "POST") return [];
  try {
    const text = await readTextCapped(req.clone());
    if (text instanceof Response) return [];
    const parsed = JSON.parse(text);
    return (Array.isArray(parsed) ? parsed : [parsed]).filter((m) => m && typeof m === "object");
  } catch {
    return [];
  }
}

function refusal(
  messages: RpcMessage[],
  message: string,
  retryAfterMs?: number,
  format: "pretty" | "compact" = "pretty",
  code: "INSUFFICIENT_CREDITS" | "UNAUTHENTICATED" = "INSUFFICIENT_CREDITS"
): Response {
  const answer = (msg: RpcMessage) => {
    if (msg.id === undefined || msg.id === null) return null; // a notification: nothing to answer
    if (msg.method === "tools/call") {
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: formatText(fail(code, message, code === "UNAUTHENTICATED" ? { retryable: true } : {}).error, format) }],
          isError: true,
          ...(code === "INSUFFICIENT_CREDITS" && { _meta: { "navwebmcp/credits": { ...(retryAfterMs !== undefined && { retryAfterMs }), hint: message } } }),
        },
      };
    }
    // events/poll and events/stream: the Events extension's ResourceExhausted, which clients back off on.
    if ((msg.method === "events/poll" || msg.method === "events/stream") && code === "INSUFFICIENT_CREDITS") {
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32025, message, data: { limit: "credits", ...(retryAfterMs !== undefined && { retryAfterMs }) } } };
    }
    return { jsonrpc: "2.0", id: msg.id, error: { code: -32000, message } };
  };
  const out = messages.map(answer).filter(Boolean);
  if (out.length === 0) return new Response(null, { status: 202 });
  const retryS = String(Math.max(1, Math.ceil((retryAfterMs ?? 1000) / 1000)));
  return Response.json(out.length === 1 ? out[0] : out, { status: 200, headers: { "Retry-After": retryS } });
}

const mcpHandlerWithRole = withMcpAuthRole(gatedMcp, getRole, getToken, getScope, getPrincipal, getService);

// No resourceUrl here: mcp-handler builds the metadata URL as `${resourceUrl}${path}`,
// so passing the full MCP_RESOURCE (".../api/mcp") produces a malformed
// ".../api/mcp/.well-known/oauth-protected-resource". Omitting it lets mcp-handler
// derive the origin from Vercel's own x-forwarded-host/x-forwarded-proto headers,
// which is correct with zero config on every deployment (preview or production).
const authed = withMcpAuth(mcpHandlerWithRole, verifyToken, {
  required: true,
});

// Body cap before anything is parsed (lib/http-limits.ts). A declared
// Content-Length is checked for free; without one, a clone is read up to the
// cap — the original request goes on to the transport untouched.
//
// The body must also be valid JSON before it reaches the transport: a
// malformed body makes mcp-handler throw an unhandled rejection and never
// answer — and since that request holds the per-instance state lock
// (withSharedState above), every later request on the instance would wait
// behind it forever. One 10-byte request took the whole app down that way.
function parseError(): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: the body must be valid JSON-RPC." } }, { status: 400 });
}

// mcp-handler 2.x serves every request it is given, whatever the path, so this
// dynamic route checks it: only /api/mcp is MCP. The 1.x HTTP+SSE endpoints
// (/api/sse, /api/message) are gone in 2.x; they answer 404 instead.
const MCP_TRANSPORT = "mcp";
/** 3.11.3: the most JSON-RPC messages one POST may carry. */
const MAX_BATCH = 20;

async function handler(req: Request, route: { params: Promise<{ transport: string }> }): Promise<Response> {
  if ((await route.params).transport !== MCP_TRANSPORT) {
    return Response.json({ error: "Not found. The MCP endpoint is /api/mcp (Streamable HTTP)." }, { status: 404 });
  }
  // 3.11.3: no method reads more than the cap. Only a POST carries an MCP
  // message; any other method's body is never read at all.
  const declared = declaredTooLarge(req);
  if (declared) return declared;
  if (req.method !== "POST") return authed(req);
  {
    const probe = await readTextCapped(req.clone());
    if (probe instanceof Response) return probe;
    let parsed: unknown;
    try {
      parsed = JSON.parse(probe);
    } catch {
      return parseError();
    }
    // A JSON-RPC message is an object, or a batch: a non-empty array of objects.
    const isMsg = (m: unknown) => !!m && typeof m === "object" && !Array.isArray(m);
    if (!(isMsg(parsed) || (Array.isArray(parsed) && parsed.length > 0 && parsed.every(isMsg)))) return parseError();
    // 3.11.3: a batch is a handful of messages, not a way around every
    // per-request limit in front of the transport.
    if (Array.isArray(parsed) && parsed.length > MAX_BATCH) {
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: `A batch may hold at most ${MAX_BATCH} messages; send the rest in another request.` } }, { status: 400 });
    }
  }
  return authed(req);
}

export { handler as GET, handler as POST, handler as DELETE };
