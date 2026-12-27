import { AsyncLocalStorage } from "node:async_hooks";
import {
  fromJsonSchema, inputRequired, inputResponse,
  type McpServer, type JsonSchemaValidator, type jsonSchemaValidator,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { registry, getOpByName } from "./registry.js";
import { fail, type InputRequest } from "./result.js";
import { accessOf, canAccess, type Access, type TokenScope } from "./scope.js";
import { idpOf, type Principal, type ServiceIdentity } from "./access.js";
import { getLoaded } from "./loaded-tools.js";
import { inputObject, outputObject, toJsonSchema } from "./schema.js";
import { roles, type Role } from "./roles.js";
import type { Actor, CallMeta, Operation } from "./types.js";
import { executeDetailed, requestMeta, serviceContext } from "./execute.js";
import type { ConfirmationInfo, CreditInfo, IdempotencyInfo, ProtocolError, Result } from "./result.js";
import { FORMAT_HEADER, TEXT_FORMATS, type TextFormat } from "./protocol.js";
import { UNTRUSTED_HEADER, untrustedModeFrom, wrapAllStrings, wrapUntrusted, wrappedShape, type UntrustedMode } from "./untrusted.js";
import { creditCost } from "./credits-cost.js";
import { isIdempotentOp } from "./ports/idempotency.js";
import { approvalsPort } from "./ports/approvals.js";
import { secureInputPort } from "./ports/secure-input.js";
import { waitOutsideLock } from "./ports/waits.js";
import { logCall } from "./ports/call-log.js";
import { auditRecorder } from "./ports/audit.js";
import { telemetryObserver } from "./ports/telemetry.js";
import { appsToolMeta, registerAppsTools } from "./apps/register.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";

// The MCP surface: every registered operation the caller may see becomes an
// MCP tool, called through execute(). Node only (AsyncLocalStorage). Register
// your operations and install your ports (credits, idempotency, confirmation,
// audit...) before the first request.

/** What the host plugs into the MCP surface. All optional. */
export interface McpToolsOptions {
  /** Runs after every tool call, whatever happened: persist state, say. */
  afterCall?: () => Promise<void> | void;
  /** 3.11.4: wraps each tool call (`name` is the operation): run it under the
   *  host's state lock, say, so its reads and writes can't interleave with
   *  another request's reload. */
  runCall?: <T>(name: string, run: () => Promise<T>) => Promise<T>;
  /** The agent software behind a call, once per call: its OAuth client id and
   *  the name and version it gave (unknown when it gave none). */
  onClient?: (clientId: string, name: string | undefined, version: string | undefined) => Promise<void> | void;
  /** The role an unauthenticated connection sees tools/list as. Default: the lowest role. */
  anonymousRole?: Role;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyOp = Operation<any, any>;

const lowestRole = (): Role => roles()[0];

export function mcpAnnotations(op: AnyOp) {
  return {
    title: op.title,
    readOnlyHint: op.permission === "read" && !op.dispatchesOps,
    destructiveHint: op.requiresConfirmation === true || op.dispatchesOps === true,
    // True since 2.1.0: a repeat with the same idempotencyKey has no further effect.
    ...(isIdempotentOp(op) && { idempotentHint: true }),
  };
}

/** The JSON in a result's text block: indented (the default) or compact. Only
 *  whitespace differs; structuredContent and _meta are identical either way. */
export function formatText(value: unknown, format: TextFormat = "pretty"): string {
  return format === "compact" ? JSON.stringify(value) : JSON.stringify(value, null, 2);
}

function asFormat(v: unknown): TextFormat | undefined {
  const s = typeof v === "string" ? v.trim().toLowerCase() : undefined;
  return (TEXT_FORMATS as readonly string[]).includes(s ?? "") ? (s as TextFormat) : undefined;
}

/** A connection's format: the X-NavWebMcp-Format header, else `?format=` on the
 *  MCP URL, else "pretty". An unknown value is ignored, never an error. */
export function formatFromRequest(req: Request): TextFormat {
  let fromUrl: string | null = null;
  try {
    fromUrl = new URL(req.url).searchParams.get("format");
  } catch { /* relative URL in a test: no query */ }
  return asFormat(req.headers.get(FORMAT_HEADER)) ?? asFormat(fromUrl) ?? "pretty";
}

/** A connection's untrusted-field mode (2.9.0): the X-NavWebMcp-Untrusted
 *  header, else `?untrusted=` on the MCP URL, else "wrap" (the default since
 *  3.0.0; `plain` opts out). */
export function untrustedFromRequest(req: Request): UntrustedMode {
  let fromUrl: string | null = null;
  try {
    fromUrl = new URL(req.url).searchParams.get("untrusted");
  } catch { /* relative URL in a test: no query */ }
  return untrustedModeFrom(req.headers.get(UNTRUSTED_HEADER), fromUrl);
}

/** Per call: params._meta["navwebmcp/format"] overrides the connection's format. */
export const FORMAT_META_KEY = "navwebmcp/format";

/** Whether tools/list carries the op's outputSchema on MCP: business operations
 *  yes, the always-on navigation and ui_* tools no (NavWebMcp ≥ 2.5.0). */
export function publishesOutputSchema(op: AnyOp): boolean {
  return !op.alwaysOn;
}

/** Every failure, whatever its origin, goes out as the same ProtocolError shape. */
function errorResult(error: ProtocolError, credits?: CreditInfo, hinted = false, format: TextFormat = "pretty") {
  const content = [{ type: "text" as const, text: formatText(error, format) }];
  // A refusal's guidance is already its message; any other error gets the hint as its own block.
  if (hinted && credits?.hint && error.code !== "INSUFFICIENT_CREDITS") content.push(hintBlock(credits));
  return { content, isError: true, ...creditsMeta(credits) };
}

/** NavWebMcp credits on MCP (docs/credits.md): machine-readable state on every
 *  metered result in `_meta`; the hint, when there is one, as a short text
 *  block — the part a model reads. structuredContent is left untouched so it
 *  still matches the tool's outputSchema. */
export const CREDITS_META_KEY = "navwebmcp/credits";

function creditsMeta(credits?: CreditInfo, idempotency?: IdempotencyInfo) {
  const meta: Record<string, unknown> = {};
  if (credits) meta[CREDITS_META_KEY] = credits;
  if (idempotency) meta[IDEMPOTENCY_META_KEY] = idempotency;
  return Object.keys(meta).length > 0 ? { _meta: meta } : {};
}

/** On a replayed result (NavWebMcp 2.1.0): `{ key, replayed: true }`. */
export const IDEMPOTENCY_META_KEY = "navwebmcp/idempotency";

function hintBlock(credits: CreditInfo) {
  return { type: "text" as const, text: `[credits] ${credits.hint}` };
}

/** The client's optional CreditRequest: params._meta["navwebmcp/credits"].request. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function creditRequestOf(meta: any): number | undefined {
  const n = Number(meta?.[CREDITS_META_KEY]?.request);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 1024) : undefined;
}

interface McpContext {
  role: Role;
  token: string;
  /** How this connection wants text blocks written (formatFromRequest). */
  format?: TextFormat;
  /** Whether people's free text goes out wrapped (untrustedFromRequest). */
  untrusted?: UntrustedMode;
  /** The bearer token's scope (2.10.0): tools/list only lists what it allows. */
  scope?: TokenScope;
  /** The IdP principal's grants and denies (2.11.0), for tools/list too. */
  principal?: Principal;
  /** 3.11.0: another service connected with its service token. tools/list is
   *  its list (the host passes only its public operations). */
  service?: ServiceIdentity;
  /** The client renders MCP Apps views (3.1.0; lib/apps/hosts.ts). Set by the
   *  route once it has read the request's messages (setAppsHost). */
  apps?: boolean;
  /** The site's origin, for the views' "Open in NavWebMcp" link (3.2.0). */
  siteOrigin?: string;
}

// Per-request ALS holding the caller's role and bearer token.
// Populated by withMcpAuthRole() before the MCP handler runs.
const mcpContext = new AsyncLocalStorage<McpContext>();

export function getMcpContext(): McpContext | undefined {
  return mcpContext.getStore();
}

/** The route calls this after reading the request body: whether this client
 *  renders MCP Apps views decides which tools tools/list carries (3.1.0). */
export function setAppsHost(apps: boolean): void {
  const ctx = mcpContext.getStore();
  if (ctx) ctx.apps = apps;
}

/** The route sets the site's origin (lib/access/signin.ts appOrigin) for the views' links. */
export function setSiteOrigin(origin: string): void {
  const ctx = mcpContext.getStore();
  if (ctx) ctx.siteOrigin = origin;
}

// Back-compat: callers that only need role
export function getRoleContext(): Role | undefined {
  return mcpContext.getStore()?.role;
}

/** Wrap an existing MCP handler so role + token are available in mcpContext. */
export function withMcpAuthRole(
  handler: (req: Request) => Promise<Response>,
  getRole: (req: Request) => Role | undefined,
  getToken: (req: Request) => string | undefined,
  getScope: (req: Request) => TokenScope | undefined = () => undefined,
  getPrincipal: (req: Request) => Principal | undefined = () => undefined,
  getService: (req: Request) => ServiceIdentity | undefined = () => undefined
): (req: Request) => Promise<Response> {
  return (req: Request) => {
    const role = getRole(req) ?? lowestRole();
    const token = getToken(req) ?? "";
    const scope = getScope(req);
    const principal = getPrincipal(req);
    const service = getService(req);
    return mcpContext.run({
      role, token, ...(scope && { scope }), ...(principal && { principal }), ...(service && { service }),
      format: formatFromRequest(req), untrusted: untrustedFromRequest(req),
    }, () => handler(req));
  };
}

/** Request-level meta from the SDK's per-call context: the HTTP request's
 *  headers when there is one (absent on the in-memory transport in tests). */
function mcpRequestMeta(headers: Headers | undefined): CallMeta {
  return requestMeta("mcp", headers ?? new Headers());
}

/** What the SDK v2 hands a tool callback, as far as this adapter reads it. */
interface ToolCallContext {
  http?: { authInfo?: { token?: string; clientId?: string; extra?: Record<string, unknown> }; req?: Request };
  mcpReq?: {
    _meta?: Record<string, unknown>;
    /** 2026-07-28 multi round-trip: the client's answers, on the retried call. */
    inputResponses?: Record<string, unknown>;
    requestState?: () => unknown;
  };
}

// ── Confirmation through MCP elicitation (NavWebMcp 2.6.0) ───────────────────
//
// When a destructive call needs approval and the client can elicit, the server
// asks the user itself: the call answers `input_required` with an elicitation
// showing the preview, and the confirmation tokens as `requestState`. The client
// shows the form, then re-sends the same call with the answer; execute() then
// accepts exactly the calls those tokens were minted for. Nothing is held open
// between the two requests, so it works on serverless. The tokens are HMAC'd
// and bound to the caller, the operation and the arguments, so an echoed state
// can't approve anything else.

/** The key of the confirmation form in inputRequests / inputResponses. */
export const ELICIT_KEY = "navwebmcp_confirm";
/** 3.6.0: the keys of the site approvals (URL elicitations), one per write: _0, _1, … */
export const SITE_ELICIT_PREFIX = "navwebmcp_approve_";

/** The "Are you sure?" form: one box to tick. */
const confirmSchema = (label: string) => ({
  type: "object" as const,
  properties: {
    approve: { type: "boolean" as const, title: label, description: "Tick to go ahead; leave it unticked to stop" },
  },
  required: ["approve"],
});

/** The elicitation modes a client declared (MCP 2025-11-25 and later). An empty
 *  `elicitation` object means form only; a client that lists only `url` must
 *  never be sent a form. */
export function elicitationModes(caps: unknown): { form: boolean; url: boolean } {
  const e = (caps as { elicitation?: unknown } | undefined)?.elicitation;
  if (!e || typeof e !== "object") return { form: false, url: false };
  const o = e as Record<string, unknown>;
  const form = o.form !== undefined && o.form !== null;
  const url = o.url !== undefined && o.url !== null;
  return form || url ? { form, url } : { form: true, url: false };
}

const cleanTokens = (x: unknown): string[] =>
  Array.isArray(x) ? x.filter((t): t is string => typeof t === "string" && t.length <= 1024).slice(0, 50) : [];

/** The user's answer carried by a retried call, if any: the form's (tokens it
 *  approves) and, 3.6.0, whether they agreed to open each site approval. */
function elicitationAnswer(mcpReq: ToolCallContext["mcpReq"]): CallMeta["elicitation"] | undefined {
  let raw: unknown;
  try { raw = mcpReq?.requestState?.(); } catch { return undefined; }
  if (typeof raw !== "string" || raw.length > 64_000) return undefined;
  let state: { v?: unknown; tokens?: unknown; form?: unknown; site?: unknown };
  try { state = JSON.parse(raw); } catch { return undefined; }
  if (state?.v === 1) {
    const answer = inputResponse(mcpReq?.inputResponses, ELICIT_KEY);
    if (answer.kind !== "elicit") return undefined;
    return { approved: answer.action === "accept" && answer.content?.approve === true, tokens: cleanTokens(state.tokens) };
  }
  if (state?.v !== 3) return undefined;
  const form = cleanTokens(state.form);
  const site = cleanTokens(state.site);
  let approved = false;
  if (form.length) {
    const answer = inputResponse(mcpReq?.inputResponses, ELICIT_KEY);
    if (answer.kind !== "elicit") return undefined;
    approved = answer.action === "accept" && answer.content?.approve === true;
  }
  // Per token: declining to open one page must not deny the others in a batch.
  const siteDeclined: string[] = [];
  for (let i = 0; i < site.length; i++) {
    const answer = inputResponse(mcpReq?.inputResponses, SITE_ELICIT_PREFIX + i);
    if (answer.kind !== "elicit") return undefined;
    if (answer.action !== "accept") siteDeclined.push(site[i]);
  }
  return { approved, tokens: form, siteTokens: site, siteDeclined };
}

/** How long a retried call waits for the user to decide on the site
 *  (CONFIRMATION_SITE_WAIT_MS, default 20 s; Vercel allows 60). */
function siteWaitMs(): number {
  const n = Number(typeof process !== "undefined" ? process.env?.CONFIRMATION_SITE_WAIT_MS : undefined);
  return Number.isFinite(n) && n >= 0 ? n : 20_000;
}

/** Wait, bounded, while a site approval is still pending: a client retries as
 *  soon as the user agreed to open the page, before they have decided there. */
async function waitForSite(tokens: readonly string[]): Promise<void> {
  const until = Date.now() + siteWaitMs();
  for (;;) {
    const recs = await Promise.all(tokens.map((t) => approvalsPort().forToken(t)));
    if (recs.every((r) => !r || r.status !== "pending") || Date.now() >= until) return;
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** An approval page's path made absolute with the site's origin, for the client. */
function absoluteUrl(p: string): string {
  const origin = getMcpContext()?.siteOrigin ?? (typeof process !== "undefined" ? process.env?.APP_BASE_URL : undefined);
  return origin && p.startsWith("/") ? origin.replace(/\/$/, "") + p : p;
}

/** Every approvalUrl a result carries, made absolute: an error's, a dry run's, a batch item's. */
function absolutizeApprovals(result: Result<unknown>): void {
  const fix = (c: ConfirmationInfo | undefined) => { if (c?.approvalUrl) c.approvalUrl = absoluteUrl(c.approvalUrl); };
  // 3.8.0: a secure field's page, too.
  const fixAsks = (e: { input?: { ask?: { url?: string }[] } } | undefined) => {
    for (const a of e?.input?.ask ?? []) if (a.url) a.url = absoluteUrl(a.url);
  };
  if (!result.success) {
    fixAsks(result.error);
    return fix(result.error.confirmation);
  }
  const data = result.data as { confirmation?: ConfirmationInfo; results?: unknown } | undefined;
  fix(data?.confirmation);
  if (Array.isArray(data?.results)) {
    for (const r of data.results as (Result<unknown> | undefined)[]) {
      if (r && !r.success) { fix(r.error?.confirmation); fixAsks(r.error); }
      else if (r?.success) fix((r.data as { confirmation?: ConfirmationInfo } | undefined)?.confirmation);
    }
  }
}

const hostOf = (u: string) => { try { return new URL(u).host; } catch { return "this server's site"; } };

/** The approvals a result asks for: its own, or those of an invoke batch's
 *  items. Undefined when nothing asks, or when re-running the call would
 *  repeat a write that already succeeded in this round (a batch that also wrote). */
function pendingConfirmations(op: AnyOp, input: Record<string, unknown>, result: Result<unknown>): ConfirmationInfo[] | undefined {
  if (!result.success) return result.error.confirmation ? [result.error.confirmation] : undefined;
  if (!op.dispatchesOps || !Array.isArray(input.calls)) return undefined;
  const items = (result.data as { results?: unknown })?.results;
  if (!Array.isArray(items)) return undefined;
  const calls = input.calls as { name?: unknown }[];
  const asks: ConfirmationInfo[] = [];
  for (let i = 0; i < items.length; i++) {
    const r = items[i] as Result<unknown> | undefined;
    if (r && !r.success && r.error?.confirmation) asks.push(r.error.confirmation);
    else if (r?.success) {
      const called = typeof calls[i]?.name === "string" ? getOpByName().get(calls[i].name as string) : undefined;
      // A dispatching op (invoke, a composite) is "read" itself but may have written inside.
      if (!called || called.permission === "write" || called.dispatchesOps) return undefined;
    }
  }
  return asks.length > 0 ? asks : undefined;
}

/** Ask the user to approve, in the way the client supports (3.6.0):
 *  - a write approved through the client (cancel, delete): an "Are you sure?" form;
 *    on a client that only opens URLs, its approval page instead;
 *  - a write approved on the site (money, access): its approval page, by URL.
 *  Undefined when the client can't do what's needed: the call then answers
 *  CONFIRMATION_REQUIRED (with approvalUrl where there is one) for the agent. */
async function confirmationElicitation(
  asks: ConfirmationInfo[], modes: { form: boolean; url: boolean },
  who: { userId: string; clientId: string; clientName?: string }, title: string | undefined
) {
  const site = asks.filter((a) => a.approvalUrl);
  const client = asks.filter((a) => !a.approvalUrl);
  // URL mode needs an absolute https (or local) URL; without the site's origin, the token flow.
  if ((site.length || (client.length && !modes.form)) && !/^https?:\/\//.test(absoluteUrl("/"))) return undefined;
  if (site.length && !modes.url) return undefined;
  const useForm = client.length > 0 && modes.form;
  if (client.length && !useForm && !modes.url) return undefined;
  const viaSite = [...site];
  if (client.length && !useForm) {
    for (const a of client) {
      const rec = await approvalsPort().create({
        token: a.token, expiresAt: a.expiresAt, userId: who.userId, clientId: who.clientId,
        ...(who.clientName && { clientName: who.clientName }),
        operation: String((a.preview.data as { operation?: unknown } | undefined)?.operation ?? title ?? ""), summary: a.preview.summary,
      });
      viaSite.push({ ...a, approvalUrl: rec.path });
    }
  }
  const inputRequests: Record<string, ReturnType<typeof inputRequired.elicit>> = {};
  if (useForm) {
    const one = client.length === 1;
    const message = one
      ? `Are you sure? ${client[0].preview.summary} This can't be undone.`
      : `Are you sure? An agent wants to do this on your behalf:\n${client.map((a) => `• ${a.preview.summary}`).join("\n")}\nThis can't be undone.`;
    inputRequests[ELICIT_KEY] = inputRequired.elicit({
      mode: "form", message, requestedSchema: confirmSchema(one && title ? `Yes, ${title.toLowerCase()}` : "Yes, go ahead"),
    } as never);
  }
  viaSite.forEach((a, i) => {
    const url = absoluteUrl(a.approvalUrl!);
    inputRequests[SITE_ELICIT_PREFIX + i] = inputRequired.elicitUrl({
      url, message: `Approve on ${hostOf(url)}: ${a.preview.summary} Open the page, check it and approve or decline there, then come back here.`,
    });
  });
  return inputRequired({
    inputRequests,
    requestState: JSON.stringify({ v: 3, form: useForm ? client.map((a) => a.token) : [], site: viaSite.map((a) => a.token) }),
  });
}

// ── Asking the user for missing input through MCP elicitation (3.3.0) ───────
//
// An operation answering INPUT_REQUIRED, to a client that can elicit, becomes
// one form: a field per question, a choice list where the server has the
// options. The arguments it already has travel in `requestState`; the retried
// call merges them with the answers and runs execute() again, which runs the
// operation or asks the next round. Nothing is held on the server. The state is
// not signed: it only carries arguments the caller could send anyway, and
// execute() validates them again.

/** The key of the input form in inputRequests / inputResponses. */
export const INPUT_ELICIT_KEY = "navwebmcp_input";

type ScalarType = "string" | "number" | "integer" | "boolean";
/** "array" is a list of strings; "array:number" etc. a list whose elements are
 *  restored to that type from the strings a multi-select returns. */
type FormType = ScalarType | `array:${Exclude<ScalarType, "string">}` | "array";
const FORM_TYPES: ReadonlySet<string> = new Set(["string", "number", "integer", "boolean"]);

/** Where an operation's own arguments are in a tool call: invoke({ name, args })
 *  carries them in `args`; any other tool takes them directly. */
function targetOf(op: AnyOp, input: Record<string, unknown>): { name: string; args: Record<string, unknown> } | undefined {
  if (op.dispatchesOps) {
    if (typeof input.name !== "string" || Array.isArray(input.calls)) return undefined;
    const args = input.args && typeof input.args === "object" ? (input.args as Record<string, unknown>) : {};
    return { name: input.name, args };
  }
  return { name: op.name, args: input };
}

function withArgs(op: AnyOp, input: Record<string, unknown>, args: Record<string, unknown>): Record<string, unknown> {
  return op.dispatchesOps ? { ...input, args } : args;
}

/** The form for an INPUT_REQUIRED, or undefined when a question can't be one
 *  form field (an object, a list), so the agent asks instead. */
export function inputForm(request: InputRequest): { schema: { type: "object"; properties: Record<string, unknown>; required: string[] }; types: Record<string, FormType> } | undefined {
  const properties: Record<string, unknown> = {};
  const types: Record<string, FormType> = {};
  // 3.7.0: the offered fields join the same form, not required.
  for (const a of [...request.ask, ...(request.offer ?? [])]) {
    const type = a.schema.type;
    const description = typeof a.schema.description === "string" ? a.schema.description : undefined;
    // 3.6.0: a suggested answer, pre-filled.
    const dflt = a.default !== undefined ? { default: a.default } : {};
    // 3.6.0: a list with choices is a multi-select.
    if (type === "array" && a.options?.length) {
      // The form's choices are strings: the element type is restored on the way back,
      // and a list of anything else can't come out of a form at all (the agent asks).
      const itemType = (a.schema as { items?: { type?: unknown } }).items?.type;
      if (itemType === undefined || itemType === "string") types[a.field] = "array";
      else if (itemType === "number" || itemType === "integer" || itemType === "boolean") types[a.field] = `array:${itemType}`;
      else return undefined;
      const s = a.schema as { minItems?: number; maxItems?: number };
      properties[a.field] = {
        type: "array", title: a.prompt, ...(description && { description }),
        items: { anyOf: a.options.map((o) => ({ const: String(o.value), title: o.label })) },
        ...(s.minItems !== undefined && { minItems: s.minItems }), ...(s.maxItems !== undefined && { maxItems: s.maxItems }),
      };
      continue;
    }
    if (typeof type !== "string" || !FORM_TYPES.has(type)) return undefined;
    types[a.field] = type as FormType;
    if (a.options?.length) {
      properties[a.field] = { type: "string", title: a.prompt, oneOf: a.options.map((o) => ({ const: String(o.value), title: o.label })), ...(a.default !== undefined && { default: String(a.default) }) };
    } else if (type === "string") {
      const s = a.schema as { minLength?: number; maxLength?: number; format?: string; pattern?: string };
      // A YYYY-MM-DD field (IsoDate) is a date picker.
      const date = s.format === "date" || s.pattern === "^\\d{4}-\\d{2}-\\d{2}$";
      properties[a.field] = { type, title: a.prompt, ...(description && { description }), ...(date && { format: "date" }), ...(s.minLength !== undefined && { minLength: s.minLength }), ...(s.maxLength !== undefined && { maxLength: s.maxLength }), ...dflt };
    } else if (type === "boolean") {
      properties[a.field] = { type, title: a.prompt, ...(description && { description }), ...dflt };
    } else {
      const n = a.schema as { minimum?: number; maximum?: number };
      properties[a.field] = { type, title: a.prompt, ...(description && { description }), ...(n.minimum !== undefined && { minimum: n.minimum }), ...(n.maximum !== undefined && { maximum: n.maximum }), ...dflt };
    }
  }
  return { schema: { type: "object", properties, required: request.ask.map((a) => a.field) }, types };
}

/** The INPUT_REQUIRED a single operation answered, when it can become a form. */
function pendingInput(op: AnyOp, input: Record<string, unknown>, result: Result<unknown>) {
  if (result.success || result.error.code !== "INPUT_REQUIRED" || !result.error.input) return undefined;
  // 3.8.0: a secure field is never a form field (secureElicitation asks it by URL).
  if (result.error.input.ask.some((a) => a.mode === "url")) return undefined;
  const target = targetOf(op, input);
  if (!target) return undefined;
  const form = inputForm(result.error.input);
  if (!form) return undefined;
  return { request: result.error.input, form, title: getOpByName().get(target.name)?.title ?? target.name };
}

function inputElicitation(p: NonNullable<ReturnType<typeof pendingInput>>) {
  const questions = p.request.ask.map((a) => `• ${a.prompt}`).join("\n");
  const offer = p.request.offer ?? [];
  const optional = offer.map((o) => `• ${o.prompt}`).join("\n");
  const message = p.request.ask.length > 0
    ? `To ${p.title.toLowerCase()}, an agent needs a few details from you:\n${questions}${optional && `\nOptional:\n${optional}`}`
    : `Before an agent runs "${p.title}" for you, you can add these optional details (leave them empty to skip):\n${optional}`;
  return inputRequired({
    inputRequests: {
      [INPUT_ELICIT_KEY]: inputRequired.elicit({
        mode: "form",
        message,
        requestedSchema: p.form.schema as never,
      } as never),
    },
    requestState: JSON.stringify({ v: 2, kind: "input", known: p.request.known, types: p.form.types, optional: offer.map((o) => o.field) }),
  });
}

/** A form answer back to the type the operation asked for (exported for tests). */
export function coerce(value: unknown, type: FormType | undefined): unknown {
  if (Array.isArray(value) && type?.startsWith("array:")) return value.map((v) => coerce(v, type.slice(6) as ScalarType));
  if (typeof value !== "string") return value;
  if (type === "integer" || type === "number") { const n = Number(value); return Number.isFinite(n) ? n : value; }
  if (type === "boolean") return value === "true" ? true : value === "false" ? false : value;
  return value;
}

/** The user's answer to an input form, carried by a retried call. */
function inputAnswer(mcpReq: ToolCallContext["mcpReq"]): { declined: true } | { declined: false; args: Record<string, unknown> } | undefined {
  let raw: unknown;
  try { raw = mcpReq?.requestState?.(); } catch { return undefined; }
  if (typeof raw !== "string" || raw.length > 64_000) return undefined;
  let state: { v?: unknown; kind?: unknown; known?: unknown; types?: unknown; optional?: unknown };
  try { state = JSON.parse(raw); } catch { return undefined; }
  if (state?.v !== 2 || state.kind !== "input" || !state.known || typeof state.known !== "object") return undefined;
  const answer = inputResponse(mcpReq?.inputResponses, INPUT_ELICIT_KEY);
  if (answer.kind !== "elicit") return undefined;
  if (answer.action !== "accept") return { declined: true };
  const types = (state.types && typeof state.types === "object" ? state.types : {}) as Record<string, FormType>;
  // 3.7.0: an offered field left empty is skipped, so it stays unset.
  const optional = new Set(Array.isArray(state.optional) ? state.optional.filter((f): f is string => typeof f === "string") : []);
  const answers: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(answer.content ?? {})) {
    if (optional.has(k) && (v === "" || v === null || (Array.isArray(v) && v.length === 0))) continue;
    answers[k] = coerce(v, types[k]);
  }
  return { declined: false, args: { ...(state.known as Record<string, unknown>), ...answers } };
}

// ── Secure input by URL (3.8.0) ─────────────────────────────────────────────
//
// A secure field (a card, a wallet payment) is asked as an MCP URL
// elicitation: the client opens this server's page, the user enters it there,
// and nothing of it crosses the client. requestState carries the arguments
// and the refs; the retried call sends the refs as the fields' values, after
// waiting (bounded) for the user to finish on the page. Unsigned, like the
// input form's state: execute() checks each ref against the user, the client,
// the operation and the arguments.

/** The key prefix of each secure page in inputRequests / inputResponses. */
export const SECURE_ELICIT_PREFIX = "navwebmcp_secure_";

/** The secure pages an INPUT_REQUIRED or SECURE_INPUT_PENDING asks for. */
function pendingSecure(op: AnyOp, input: Record<string, unknown>, result: Result<unknown>) {
  if (result.success || !result.error.input) return undefined;
  if (result.error.code !== "INPUT_REQUIRED" && result.error.code !== "SECURE_INPUT_PENDING") return undefined;
  const asks = result.error.input.ask.filter((a) => a.mode === "url" && a.url && a.ref);
  if (asks.length === 0 || asks.length !== result.error.input.ask.length) return undefined;
  const target = targetOf(op, input);
  if (!target) return undefined;
  return { known: result.error.input.known, asks, title: getOpByName().get(target.name)?.title ?? target.name };
}

function secureElicitation(p: NonNullable<ReturnType<typeof pendingSecure>>) {
  const inputRequests: Record<string, ReturnType<typeof inputRequired.elicitUrl>> = {};
  p.asks.forEach((a, i) => {
    const url = absoluteUrl(a.url!);
    inputRequests[SECURE_ELICIT_PREFIX + i] = inputRequired.elicitUrl({
      url,
      message: `${a.prompt} To ${p.title.toLowerCase()}, enter it securely on ${hostOf(url)}. It goes straight to the site: the agent never sees it. Come back here once you're done.`,
    });
  });
  return inputRequired({
    inputRequests,
    requestState: JSON.stringify({ v: 4, kind: "secure", known: p.known, refs: Object.fromEntries(p.asks.map((a) => [a.field, a.ref])) }),
  });
}

/** The retried call's answer to the secure pages: the arguments with each ref
 *  filled in, or declined when the user wouldn't open a page. */
function secureAnswer(mcpReq: ToolCallContext["mcpReq"]): { declined: true } | { declined: false; args: Record<string, unknown>; refs: string[] } | undefined {
  let raw: unknown;
  try { raw = mcpReq?.requestState?.(); } catch { return undefined; }
  if (typeof raw !== "string" || raw.length > 64_000) return undefined;
  let state: { v?: unknown; kind?: unknown; known?: unknown; refs?: unknown };
  try { state = JSON.parse(raw); } catch { return undefined; }
  if (state?.v !== 4 || state.kind !== "secure" || !state.known || typeof state.known !== "object" || !state.refs || typeof state.refs !== "object") return undefined;
  const refs = Object.entries(state.refs as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string").slice(0, 10);
  for (let i = 0; i < refs.length; i++) {
    const answer = inputResponse(mcpReq?.inputResponses, SECURE_ELICIT_PREFIX + i);
    if (answer.kind !== "elicit") return undefined;
    if (answer.action !== "accept") return { declined: true };
  }
  return { declined: false, args: { ...(state.known as Record<string, unknown>), ...Object.fromEntries(refs) }, refs: refs.map(([, r]) => r) };
}

/** Wait, bounded, while the user is still on a secure page (SECURE_INPUT_WAIT_MS, default 20 s). */
async function waitForSecure(refs: readonly string[]): Promise<void> {
  const n = Number(typeof process !== "undefined" ? process.env?.SECURE_INPUT_WAIT_MS : undefined);
  const until = Date.now() + (Number.isFinite(n) && n >= 0 ? n : 20_000);
  for (;;) {
    const recs = await Promise.all(refs.map((r) => secureInputPort().forRef(r)));
    if (recs.every((r) => !r || r.status !== "pending") || Date.now() >= until) return;
    await new Promise((r) => setTimeout(r, 500));
  }
}

type JsonSchema = Parameters<typeof fromJsonSchema>[0];

/** Accepts any arguments, so execute() is what validates them. It runs the
 *  operation's own strict Zod schema and answers a NavWebMcp INVALID_INPUT with
 *  per-field details, the same error as on invoke and /api/call. The SDK's own
 *  check would answer a bare text line instead ("data must NOT have additional
 *  properties"), without saying which field. */
const deferToExecute: jsonSchemaValidator = {
  getValidator<T>(): JsonSchemaValidator<T> {
    return (input) => ({ valid: true, data: input as T, errorMessage: undefined });
  },
};

/** The tool's JSON Schema, built by our own converter (schema.ts) and
 *  handed to the SDK as-is. The SDK v2 only converts Zod 4 itself; ours is Zod 3,
 *  and this way tools/list publishes exactly what describe_tool and WebMCP do. */
function sdkSchema(json: Record<string, unknown>, kind: "input" | "output") {
  const { $schema: _dialect, ...rest } = json;
  // Output keeps the SDK's check: it's a second guard on top of execute()'s.
  return kind === "input"
    ? fromJsonSchema<Record<string, unknown>>(rest as JsonSchema, deferToExecute)
    : allowDryRun(fromJsonSchema<Record<string, unknown>>(rest as JsonSchema));
}

/** A dryRun's data ({ dryRun: true, preview }) is not the op's output shape,
 *  and nothing ran to check; every other result still gets the SDK's check. */
function allowDryRun<S extends ReturnType<typeof fromJsonSchema<Record<string, unknown>>>>(schema: S): S {
  const std = schema["~standard"];
  return {
    ...schema,
    "~standard": {
      ...std,
      validate: (data: unknown) => (isDryRunData(data) ? { value: data as Record<string, unknown> } : std.validate(data)),
    },
  };
}

function isDryRunData(data: unknown): boolean {
  return !!data && typeof data === "object" && (data as { dryRun?: unknown }).dryRun === true && "preview" in data;
}

/** An operation's two SDK schemas, built once per process. A server is built
 *  per request (stateless), and both the JSON Schema conversion and the SDK's
 *  validator compilation are too slow to repeat for every tool on every call:
 *  done per request they cut throughput roughly ninefold. Operations are
 *  static, so the cache never goes stale. */
type SdkSchemas = { input: ReturnType<typeof sdkSchema>; output: ReturnType<typeof sdkSchema> };
const schemaCache: Record<UntrustedMode, WeakMap<AnyOp, SdkSchemas>> = { plain: new WeakMap(), wrap: new WeakMap() };

/** On a "wrap" connection, the output schema says what goes out: each marked
 *  free-text field as { untrusted: string }. */
function sdkSchemasOf(op: AnyOp, mode: UntrustedMode = "plain"): SdkSchemas {
  let cached = schemaCache[mode].get(op);
  if (!cached) {
    const out = op.outputSchema as z.ZodRawShape;
    cached = {
      input: sdkSchema(toJsonSchema(inputObject(op.inputSchema as Record<string, z.ZodTypeAny>)), "input"),
      output: sdkSchema(toJsonSchema(outputObject(mode === "wrap" ? wrappedShape(out) : out, op.openOutput)), "output"),
    };
    schemaCache[mode].set(op, cached);
  }
  return cached;
}

/** Deeper than invoke can nest; past it nothing is vouched for. */
const MAX_WRAP_DEPTH = 8;

/** 3.13.0 (security P9): a preview's data, with its free text wrapped: through
 *  the op's previewSchema; all of its strings when it has a preview and no
 *  schema; as it is for the generic preview (the caller's own arguments). */
export function wrapPreview(op: AnyOp | undefined, preview: unknown): unknown {
  const p = preview as { summary?: unknown; data?: unknown } | null;
  if (!p || typeof p !== "object" || !("data" in p)) return preview;
  if (op && !op.preview) return preview;
  const data = op?.previewSchema ? wrapUntrusted(z.object(op.previewSchema).passthrough(), p.data) : wrapAllStrings(p.data);
  return { ...p, data };
}

/** An error's confirmation preview, wrapped (CONFIRMATION_REQUIRED, _STALE). */
export function wrapError(op: AnyOp, input: Record<string, unknown>, error: ProtocolError, depth = 0): ProtocolError {
  // A single invoke's error is the called op's own.
  if (op.dispatchesOps) {
    const called = typeof input.name === "string" ? getOpByName().get(input.name) : undefined;
    if (called && depth < MAX_WRAP_DEPTH) return wrapError(called, (input.args ?? {}) as Record<string, unknown>, error, depth + 1);
    if (!called) return error.confirmation ? { ...error, confirmation: { ...error.confirmation, preview: wrapPreview(undefined, error.confirmation.preview) as never } } : error;
  }
  if (!error.confirmation?.preview) return error;
  return { ...error, confirmation: { ...error.confirmation, preview: wrapPreview(op, error.confirmation.preview) as never } };
}

/** An op's success data with its free text wrapped (a "wrap" connection, 2.9.0).
 *  invoke relays other operations' data, so each is wrapped by its own schema,
 *  3.13.0: at every depth invoke allows, errors and dry runs included; data
 *  the server can't tie to an operation has all its strings wrapped. */
export function wrapOutput(op: AnyOp, input: Record<string, unknown>, data: unknown, depth = 0): unknown {
  if (isDryRunData(data)) {
    const d = data as { preview: unknown; confirmation?: { preview?: unknown } };
    return {
      ...d,
      preview: wrapPreview(op, d.preview),
      ...(d.confirmation?.preview !== undefined && { confirmation: { ...d.confirmation, preview: wrapPreview(op, d.confirmation.preview) } }),
    };
  }
  if (!op.dispatchesOps) return wrapUntrusted(outputObject(op.outputSchema as z.ZodRawShape, true), data);
  if (depth >= MAX_WRAP_DEPTH) return wrapAllStrings(data);
  const of = (name: unknown) => (typeof name === "string" ? getOpByName().get(name) : undefined);
  if (typeof input.name === "string") {
    const called = of(input.name);
    return called ? wrapOutput(called, (input.args ?? {}) as Record<string, unknown>, data, depth + 1) : wrapAllStrings(data);
  }
  const results = (data as { results?: unknown })?.results;
  if (!Array.isArray(input.calls) || !Array.isArray(results)) return data;
  const calls = input.calls as { name?: unknown; args?: Record<string, unknown> }[];
  return {
    ...(data as Record<string, unknown>),
    results: results.map((r, i) => {
      const item = r as { success?: unknown; data?: unknown; error?: ProtocolError };
      const called = of(calls[i]?.name);
      const args = calls[i]?.args ?? {};
      if (item?.success === true && "data" in item) return { ...item, data: called ? wrapOutput(called, args, item.data, depth + 1) : wrapAllStrings(item.data) };
      if (item?.success === false && item.error) return { ...item, error: called ? wrapError(called, args, item.error, depth + 1) : item.error };
      return r;
    }),
  };
}

export function registerMcpTools(server: McpServer, options: McpToolsOptions = {}) {
  const ctx = mcpContext.getStore();
  const callerRole: Role = ctx?.role ?? options.anonymousRole ?? lowestRole();
  const callerAccess: Access = accessOf({ role: callerRole, scope: ctx?.scope, principal: ctx?.principal, service: ctx?.service });
  const token: string = ctx?.token ?? "";
  const connectionFormat: TextFormat = ctx?.format ?? "pretty";
  const untrusted: UntrustedMode = ctx?.untrusted ?? "wrap";

  // Determine which non-alwaysOn ops are currently loaded for this token
  const loaded = getLoaded(token);
  // MCP Apps hosts (3.1.0) also get the operations that have a view, and those
  // a view calls (app-only, hidden from the model); everyone else sees no change.
  const apps = ctx?.apps === true;

  // One tool call: the caller, then execute(), then the MCP result. Shared by
  // every registered tool and by the Apps dashboard (lib/apps/register.ts).
  // 3.11.4: the host may run each call inside its own state lock (and reload
  // and save around it), so no other request replaces its stores mid-call.
  const callTool = (op: AnyOp) => (input: Record<string, unknown>, sdkCtx: ToolCallContext) =>
    options.runCall ? options.runCall(op.name, () => callToolNow(op)(input, sdkCtx)) : callToolNow(op)(input, sdkCtx);
  // Scan 2026-12-27 (S1): the host may refuse a wait it can't run without its
  // lock (its changes couldn't be saved first); the call ends, retryable.
  const waitRefused = (err: unknown) => {
    if ((err as { retryable?: unknown } | null)?.retryable !== true) throw err;
    return errorResult(fail("HANDLER_ERROR", (err as Error).message, {
      retryable: true,
      hint: "Nothing ran. Resend the same call in a moment.",
    }).error, undefined, false, connectionFormat);
  };
  const callToolNow = (op: AnyOp) => async (input: Record<string, unknown>, sdkCtx: ToolCallContext) => {
    // A Streamable HTTP transport may resolve the route's own Response
    // before this callback finishes (the body is a stream, and the tool
    // call runs as part of writing it), so a route-level "after the
    // request" hook can fire before the call's writes. afterCall runs at
    // the moment the call is actually done.
    try {
      const authInfo = sdkCtx?.http?.authInfo;
      const reqMeta = sdkCtx?.mcpReq?._meta;
      const userId = authInfo?.extra?.userId as string | undefined;
      const role = authInfo?.extra?.role as Role | undefined;
      const scope = authInfo?.extra?.scope as TokenScope | undefined;
      const principal = authInfo?.extra?.principal as Principal | undefined;
      // 3.11.0: a service connected with its service token (no person behind it).
      const service = authInfo?.extra?.service as ServiceIdentity | undefined;
      // A service is never sent an elicitation, so it has no answers to give.
      const elicitation = service ? undefined : elicitationAnswer(sdkCtx?.mcpReq);
      // 3.6.0: the user agreed to open the approval page; give them a moment to decide there.
      // Per token: a page the user declined to open isn't waited for (PR 6 review).
      // 3.13.2: waits on a person run outside the host's lock (ports/waits.ts).
      const opened = elicitation?.siteTokens?.filter((t) => !elicitation.siteDeclined?.includes(t));
      if (opened?.length) {
        try {
          await waitOutsideLock(() => waitForSite(opened));
        } catch (err) {
          return waitRefused(err);
        }
      }
      const meta: CallMeta = {
        ...mcpRequestMeta(sdkCtx?.http?.req?.headers),
        creditRequest: creditRequestOf(reqMeta),
        ...(elicitation && { elicitation }),
        ...(untrusted === "wrap" && { untrusted }),
      };
      const format: TextFormat = asFormat(reqMeta?.[FORMAT_META_KEY]) ?? connectionFormat;

      if (!userId || !role) {
        const err = fail("UNAUTHENTICATED", "A valid user token is required.");
        const denied = {
          operation: op.name,
          input,
          success: false,
          output: err.error,
          errorCode: err.error.code,
          actor: { type: "agent", userId: "anonymous", role: options.anonymousRole ?? lowestRole(), assurance: "asserted" } satisfies Actor,
          meta: { ...meta, callId: crypto.randomUUID() },
        };
        logCall(denied);
        await Promise.all([
          auditRecorder()?.({ ...denied, op }),
          telemetryObserver()?.({ ...denied, permission: op.permission, durationMs: 0, startedAt: Date.now() }),
        ]);
        return errorResult(err.error, undefined, false, format);
      }

      // The client's name and version: from the request's own envelope on
      // 2026-07-28, or from `initialize` on 2025-era clients (the SDK fills
      // this accessor in either way). Unknown when neither carried it.
      // 3.3.0: the user's answers to an input form, merged into the call; a
      // declined form ends it here, before anything runs.
      const answered = service ? undefined : inputAnswer(sdkCtx?.mcpReq);
      if (answered?.declined) {
        return errorResult(fail("INPUT_DECLINED", "The user didn't give the details; nothing was done.").error, undefined, false, format);
      }
      if (answered) {
        const target = targetOf(op, input);
        if (target) input = withArgs(op, input, answered.args);
      }
      // 3.8.0: back from a secure page: fill in the refs, once the user is done there.
      const secured = answered || service ? undefined : secureAnswer(sdkCtx?.mcpReq);
      if (secured?.declined) {
        return errorResult(fail("INPUT_DECLINED", "The user didn't open the secure page; nothing was done.").error, undefined, false, format);
      }
      if (secured) {
        const target = targetOf(op, input);
        if (target) {
          input = withArgs(op, input, secured.args);
          try {
            await waitOutsideLock(() => waitForSecure(secured.refs));
          } catch (err) {
            return waitRefused(err);
          }
        }
      }

      // 3.11.3: the client names itself; keep it short before it goes anywhere
      // (the actor, records, the audit trail, the software register).
      const declared = server.server?.getClientVersion?.();
      const client = declared && {
        name: typeof declared.name === "string" ? declared.name.slice(0, 100) : undefined,
        version: typeof declared.version === "string" ? declared.version.slice(0, 50) : undefined,
      };
      const clientId: string = authInfo?.clientId ?? userId;
      // A service is no agent client of a person's: nothing to record for the Agent tab.
      if (!service) await options.onClient?.(clientId, client?.name, client?.version);
      const actor: Actor = {
        type: "agent",
        userId,
        role,
        assurance: "verified",
        sessionId: authInfo?.extra?.sid as string | undefined,
        agent: {
          clientId,
          name: client?.name,
          version: client?.version,
        },
        ...idpOf(principal),
      };
      const bearerToken: string = authInfo?.token ?? "";
      // execute() re-checks the role on every call (defense-in-depth on
      // top of the registration-time gate above) and audits the outcome.
      // 3.11.0: a service runs as itself (its list, its hourly limit, no
      // credits, audited as service:<id>), on the mcp channel.
      const { result, credits } = await executeDetailed(
        op.name,
        input,
        service
          ? serviceContext(service, bearerToken, undefined, meta)
          : { userId, role, token: bearerToken, ...(scope && { scope }), ...(principal && { principal }), actor, meta }
      );
      absolutizeApprovals(result);
      // A client that can elicit gets the approval question asked of its user
      // directly, instead of a CONFIRMATION_REQUIRED for the model to relay:
      // by form or by URL, as the write and the client allow (3.6.0). A
      // service has no user to ask: its owner decides on the site (3.10.0).
      const modes = service ? { form: false, url: false } : elicitationModes(server.server?.getClientCapabilities?.());
      if (modes.form || modes.url) {
        const asks = pendingConfirmations(op, input, result);
        if (asks) {
          const target = targetOf(op, input);
          const title = target ? getOpByName().get(target.name)?.title : undefined;
          const question = await confirmationElicitation(asks, modes, { userId, clientId, ...(client?.name && { clientName: client.name }) }, title);
          if (question) return question as never;
        }
        // 3.3.0: the details it needs, asked of the user as one form.
        const need = modes.form ? pendingInput(op, input, result) : undefined;
        if (need) return inputElicitation(need) as never;
      }
      // 3.8.0: a secure field, by URL only, never as a form; without URL mode
      // (or the site's origin) the agent gets the page's url to give the user.
      if (modes.url && /^https?:\/\//.test(absoluteUrl("/"))) {
        const secure = pendingSecure(op, input, result);
        if (secure) return secureElicitation(secure) as never;
      }
      const hinted = Boolean(result.credits?.hint);
      if (!result.success) return errorResult(untrusted === "wrap" ? wrapError(op, input, result.error) : result.error, credits, hinted, format);
      const data = untrusted === "wrap" ? wrapOutput(op, input, result.data) : result.data;
      // The text block is kept for clients that predate structuredContent
      // (and for scripts/bench.mjs, which parses content[0].text).
      const content = [{ type: "text" as const, text: formatText(data, format) }];
      if (hinted && credits) content.push(hintBlock(credits));
      // A replay says so in a block the model reads; structuredContent stays the op's own data.
      if (result.idempotency) {
        content.push({ type: "text" as const, text: `[idempotency] Replayed the earlier result for idempotencyKey '${result.idempotency.key}'; nothing ran again.` });
      }
      return {
        content,
        structuredContent: data as Record<string, unknown>,
        ...creditsMeta(credits, result.idempotency),
      };
    } finally {
      await options.afterCall?.();
    }
  };

  for (const op of registry) {
    // Role and token-scope gate (applies to all ops)
    if (!canAccess(callerAccess, op)) continue;

    const ui = apps ? appsToolMeta(op.name, loaded.has(op.name)) : undefined;
    // Non-alwaysOn ops are only registered if explicitly loaded, or on an Apps host
    // when they have a view or a view calls them.
    if (!op.alwaysOn && !loaded.has(op.name) && !ui) continue;

    // A tool with a view goes through the Apps SDK's registerAppTool, which also
    // writes the legacy flat resource-URI key some hosts read.
    const register = (ui as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri
      ? (name: string, config: object, cb: unknown) => registerAppTool(server, name, config as never, cb as never)
      : (name: string, config: object, cb: unknown) => server.registerTool(name, config as never, cb as never);
    register(
      op.name,
      {
        title: op.title,
        description: op.description,
        // Strict object (additionalProperties: false), as execute() enforces it.
        inputSchema: sdkSchemasOf(op, untrusted).input,
        // The SDK requires structuredContent matching this on every non-error result.
        // Not published for the always-on tools (2.5.0): they're in every tools/list,
        // their results are self-describing, and their output schemas were most of
        // the connect cost. describe_tool still returns them on request.
        ...(publishesOutputSchema(op) && { outputSchema: sdkSchemasOf(op, untrusted).output }),
        annotations: mcpAnnotations(op),
        // The tool's credit cost on its own, for protocol-aware clients; the
        // same number explore/search/describe_tool/getCapabilities report.
        _meta: { [CREDITS_META_KEY]: { cost: creditCost(op) }, ...ui },
      },
      callTool(op)
    );
  }

  if (apps) registerAppsTools(server, { access: callerAccess, callTool });
}

// MCP Apps (3.1.0): host detection, the views the host installs, and the
// ui:// resources. Node only, like the rest of this entry point.
export { installApps, appsConfig, registerAppsResources, viewHtml, type ResourceReadMeter, checkDashboard, checkReview, DASHBOARD_TOOL, REVIEW_TOOL, CONFIRMATION_TOKEN_META_KEY, type AppView, type AppsConfig } from "./apps/register.js";
export * from "./apps/hosts.js";
export * from "./apps/constants.js";
