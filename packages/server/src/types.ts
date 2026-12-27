import { z } from "zod";
import type { ActionPreview, Result } from "./result.js";
import type { Role } from "./roles.js";
import { IDEMPOTENCY_KEY_FIELD, IdempotencyKeySchema, isIdempotentOp } from "./ports/idempotency.js";
import {
  CONFIRMATION_TOKEN_FIELD, ConfirmationTokenSchema, DRY_RUN_FIELD, DryRunSchema, type ApprovedBy,
} from "./ports/confirmation.js";
import { installList, type ListInfo, type ListSpec } from "./paging.js";
import type { TokenScope } from "./scope.js";
import type { IdpIdentity, Principal, ServiceIdentity } from "./access.js";
import { REASON_FIELD, ReasonSchema, markReasonInjected } from "./reason.js";
import { installAsks, installOffers, type AskInfo, type AsksSpec, type OfferInfo, type OffersSpec } from "./asks.js";

export type { Role };
export type Permission = "read" | "write";

/** Which surface a call arrived through. "internal" is an in-process context
 *  nobody labelled (tests, scripts, scheduled jobs); "service" (3.9.0) is
 *  another service calling over the host's service-to-service route. */
export type Channel = "ui" | "webmcp" | "mcp" | "internal" | "service";

/** Who may reach an operation (3.9.0). "public" (the default): every surface
 *  that the caller's role allows. "internal": only another service, with a
 *  service identity that lists it, or a composite running it for its caller;
 *  never listed, hashed or callable on the public surfaces. */
export type Visibility = "public" | "internal";

/** Who is acting: a person clicking in the UI, an AI agent acting on a
 *  person's behalf, or the platform itself (seed data, scheduled jobs). */
export type ActorType = "human" | "agent" | "system";

/** How much the server trusts the actor classification. MCP calls carry a
 *  server-minted bearer token ("verified"); the WebMCP/UI split on /api/call
 *  is declared by the browser ("asserted") — fine for telemetry, and recorded
 *  as such so an auditor can tell the two apart. */
export type ActorAssurance = "verified" | "asserted";

export interface AgentIdentity {
  clientId: string;
  name?: string;
  version?: string;
  sessionId?: string;
}

export interface Actor {
  type: ActorType;
  /** The accountable human principal. For agents, the user who authorised it. */
  userId: string;
  role: Role;
  assurance: ActorAssurance;
  /** The human sign-in session behind this call, if the host tracks one. */
  sessionId?: string;
  agent?: AgentIdentity;
  /** For a person who signed in through the IdP (2.11.0): who they are there,
   *  and the groups and per-operation grants and denies in force for this call,
   *  so the audit trail ties every action to the organisation's identity. */
  idp?: IdpIdentity & { grants?: string[]; denies?: string[] };
  /** For another service calling (3.9.0): which one. Its actor is "system". */
  service?: { id: string };
}

export interface CallMeta {
  /** One per top-level request; shared by every nested call it fans out to. */
  requestId: string;
  /** One per operation invocation. Absent on the request-level context a
   *  surface builds; execute() assigns it, and a nested call made from inside
   *  a handler sees it as its parent. */
  callId?: string;
  /** Set on calls made by another operation (invoke, composites). */
  parentCallId?: string;
  channel: Channel;
  ip?: string;
  userAgent?: string;
  /** Credits the caller asks for (SMB CreditRequest). Optional: without it the
   *  server hands back what the call cost, minus load. */
  creditRequest?: number;
  /** Nesting depth: 0 for the top-level call, +1 per nested level. Set by execute(). */
  depth?: number;
  /** Shared by every call of one request (by reference): how many operations
   *  ran underneath the top-level one. Set by execute(); caps fan-out. */
  fanout?: { count: number; bytes?: number };
  /** The idempotency key this call runs under (its own idempotencyKey, or one
   *  derived from its parent's for a write inside a keyed composite). Set by
   *  execute(); never inherited as-is. */
  idempotencyKey?: string;
  /** True when execute() answered from a stored result instead of running. */
  idempotencyReplayed?: boolean;
  /** Per call: how many nested writes of each op it has started, so derived
   *  child keys are stable across retries. Set by execute(). */
  childKeySeq?: Map<string, number>;
  /** How this destructive call was approved (2.6.0). Set by execute(); per call. */
  approvedBy?: ApprovedBy;
  /** This call ran as a dryRun: preview only, nothing written. Per call. */
  dryRun?: boolean;
  /** This call's operation dispatches others for its caller (invoke). A call
   *  nested under it is still the caller's own, so it may get an offer round
   *  (3.7.0); one nested under a composite isn't. Set by execute(); per call. */
  dispatches?: boolean;
  /** 3.9.0: the internal operations this call's operation declares in
   *  `uses`, which calls nested under it may reach. Set by execute(); per call. */
  uses?: readonly string[];
  /** The user's answer to an MCP elicitation for this request, and the
   *  confirmation tokens it was about. Set by the MCP adapter; inherited by
   *  nested calls, and each token still only matches the one call it was
   *  minted for. */
  elicitation?: {
    approved: boolean;
    tokens: readonly string[];
    /** 3.6.0: tokens the user was sent to approve on this server's page (URL
     *  elicitation); `siteDeclined` lists those whose page they declined to open. */
    siteTokens?: readonly string[];
    siteDeclined?: readonly string[];
  };
  /** "wrap" when the MCP connection asked for people's free text as
   *  { untrusted } (2.9.0); describe_tool then shows that shape. */
  untrusted?: "plain" | "wrap";
  /** Why the caller made this write, as it said (2.10.0): the `reason` control
   *  field, or the op's own `reason` input. Stored in the audit trail. Per call. */
  reason?: string;
  /** 3.8.0: this request is the server finishing a call itself, after the user
   *  finished on its page: the approval or the secure-input session it runs
   *  under (and, for a payment, the field it fills). Set only by the host's page
   *  routes, never from a request; it applies only to the call it was recorded for. */
  deferred?: { kind: "payment" | "approval"; id: string; field?: string };
}

export interface OperationContext {
  userId: string;
  role: Role;
  token: string;
  /** The agent token's scope (2.10.0), narrower than `role`. Absent for people
   *  and unscoped tokens. Nested calls inherit it with the rest of the context,
   *  so a composite or invoke can't reach past it. */
  scope?: TokenScope;
  /** Who is calling once signed in (2.11.0): per-operation grants and denies
   *  on top of `role`, and the IdP identity in idp mode. Absent for the
   *  built-in users, whose access is the role alone. Inherited by nested calls. */
  principal?: Principal;
  /** Another service calling (3.9.0), from a verified service token: it may
   *  call exactly the operations its identity lists (internal or public), and
   *  its calls aren't metered. Set only by the host's service route. Inherited
   *  by nested calls. */
  service?: ServiceIdentity;
  /** Filled by execute() when the caller didn't supply one (tests, scripts). */
  actor?: Actor;
  meta?: CallMeta;
}

export interface Operation<
  TShape extends z.ZodRawShape = z.ZodRawShape,
  TOutShape extends z.ZodRawShape = z.ZodRawShape,
> {
  name: string;
  title: string;
  description: string;
  inputSchema: TShape;
  /** Shape of the success `data`. Published as MCP `outputSchema` and, wrapped
   *  in the Result envelope, as the WebMCP `outputSchema`. */
  outputSchema: TOutShape;
  permission: Permission;
  roles: Role[];                  // which roles may call this operation
  requiresConfirmation?: boolean;
  /** Who must approve a requiresConfirmation call made by an agent (3.6.0):
   *  "client" (default) accepts the user's answer through the client (an MCP
   *  form, a confirmationToken); "site" only an approval the signed-in user
   *  gives on this server's own page (MCP URL elicitation, or the link in
   *  CONFIRMATION_REQUIRED), which no client or model can answer for them. */
  approval?: "client" | "site";
  /** Output contains free text written by users/staff (WebMCP untrustedContentHint). */
  untrustedOutput?: boolean;
  /** Runs other operations by name (invoke). Its annotations must not claim read-only,
   *  whatever `permission` says, since it can reach any write or destructive op. */
  dispatchesOps?: boolean;
  /** The success `data` may carry keys beyond `outputSchema` (invoke relays another
   *  op's data verbatim). Published as `additionalProperties: true`. */
  openOutput?: boolean;
  tags?: string[];
  module?: string;                // dot-path of owning leaf module (e.g. "reservation.booking")
  parallelSafe?: boolean;         // defaults: read=true, write=false
  alwaysOn?: boolean;             // always registered regardless of loaded-tools selection
  /** Who may reach it (3.9.0). Default "public". An "internal" op is for other
   *  services and for composites: see Visibility. */
  visibility?: Visibility;
  /** The internal operations this one calls through makeDispatch (3.9.0).
   *  Only these are reachable from its handler; any other internal op answers
   *  UNKNOWN_TOOL there, as it does to its caller. Not for dispatchesOps ops. */
  uses?: string[];
  /** In the in-page (WebMCP) surface, served by the page's own components
   *  instead of the server. `handler` is the server implementation, used by
   *  MCP clients through the UI relay. */
  runsInPage?: boolean;
  /** Credit metering (the credits port). `weight` replaces the
   *  default base cost (read 1, write 2); a composite sets it to the number of
   *  operations it runs. */
  credits?: { weight?: number };
  /** Longest the handler may run before execute() gives up with HANDLER_TIMEOUT.
   *  Defaults to OP_DEADLINE_MS (15 s). */
  deadlineMs?: number;
  /** Audit tuning, for the audit recorder. Both optional: defaults redact known
   *  PII/secret keys and infer the target record from ids in input/output. */
  audit?: {
    /** Extra input/output keys whose values must not be stored. */
    redact?: string[];
    /** The record this call acts on. Return null for "none". */
    target?: (input: Record<string, unknown>, output: unknown) => { type: string; id: string } | null | undefined;
  };
  handler: (
    input: z.infer<z.ZodObject<TShape>>,
    ctx: OperationContext
  ) => Promise<Result<z.infer<z.ZodObject<TOutShape>>>>;
  /** What the write would do, without doing it (2.6.0): shown on
   *  CONFIRMATION_REQUIRED and returned by dryRun. A failure (NOT_FOUND, say)
   *  is returned as is, so nobody is asked to approve an impossible action.
   *  Optional: without one, a generic preview lists the arguments. */
  preview?: (
    input: z.infer<z.ZodObject<TShape>>,
    ctx: OperationContext
  ) => Promise<Result<ActionPreview>>;
  /** 3.13.0 (security P9): the shape of `preview.data`, with its free text
   *  marked (UntrustedText). On a wrapping MCP connection the preview's data is
   *  read through it; a `preview` without one has every string in its data
   *  sent as `{ untrusted }`, as the server can't vouch for it. */
  previewSchema?: z.ZodRawShape;
  /** A list operation (2.7.0): `limit`, `cursor` and `fields` are published on
   *  it and execute() pages the handler's full result. All optional for the
   *  caller: without them the full list comes back, as before. */
  list?: ListSpec;
  /** Filled by defineOperation from `list`; read by execute(). */
  listInfo?: ListInfo;
  /** Fields the server may ask for (3.3.0): published as optional; a call
   *  that leaves them out answers INPUT_REQUIRED with the questions and, where
   *  the operation can work them out, the choices. The handler still only
   *  runs with every field. Keys are input field names, in asking order. */
  asks?: AsksSpec;
  /** Filled by defineOperation from `asks`; read by execute(). */
  askInfo?: AskInfo;
  /** Optional fields the server offers the user (3.7.0): an agent's call that
   *  leaves them out answers INPUT_REQUIRED once, with them in `input.offer`,
   *  so the user sees what the site's own form would show. Each must be
   *  optional in `inputSchema`, and not in `asks`. */
  offers?: OffersSpec;
  /** Filled by defineOperation from `offers`; read by execute(). */
  offerInfo?: OfferInfo;
}

/** Writes that accept dryRun: every write that runs on the server (the same
 *  set that accepts idempotencyKey). */
export const acceptsDryRun = isIdempotentOp;

export function defineOperation<
  TShape extends z.ZodRawShape,
  TOutShape extends z.ZodRawShape,
>(op: Operation<TShape, TOutShape>): Operation<TShape, TOutShape> {
  // 3.9.0: an internal op has nobody on the other end to ask, confirm with or
  // show a page to, and the always-on and in-page tools are public by nature.
  if (op.visibility === "internal") {
    const userFacing = (["alwaysOn", "runsInPage", "requiresConfirmation", "asks", "offers"] as const).filter((k) => op[k]);
    if (userFacing.length > 0) {
      throw new Error(`defineOperation: '${op.name}' is internal, so it can't use ${userFacing.join(", ")}`);
    }
  }
  // An op that dispatches by a name its caller gives calls for that caller,
  // so it reaches only what the caller may: `uses` would widen that.
  if (op.uses?.length && op.dispatchesOps) {
    throw new Error(`defineOperation: '${op.name}' dispatches for its caller (dispatchesOps), so it can't declare uses`);
  }
  // Idempotency keys (2.1.0) are injected here, once, rather than added to every
  // write op's schema by hand: the field is published wherever the input schema
  // is (MCP, describe_tool, getCapabilities' hash, WebMCP) and the strict-input
  // check accepts it. execute() strips it before the handler runs.
  if (isIdempotentOp(op) && !(IDEMPOTENCY_KEY_FIELD in op.inputSchema)) {
    (op.inputSchema as unknown as Record<string, z.ZodType>)[IDEMPOTENCY_KEY_FIELD] = IdempotencyKeySchema().optional();
  }
  // Previews and confirmation tokens (2.6.0), injected the same way.
  if (acceptsDryRun(op) && !(DRY_RUN_FIELD in op.inputSchema)) {
    (op.inputSchema as unknown as Record<string, z.ZodType>)[DRY_RUN_FIELD] = DryRunSchema().optional();
  }
  // The audit reason (2.10.0), unless the op already takes its own.
  if (acceptsDryRun(op) && !(REASON_FIELD in op.inputSchema)) {
    (op.inputSchema as unknown as Record<string, z.ZodType>)[REASON_FIELD] = ReasonSchema().optional();
    markReasonInjected(op);
  }
  if (op.requiresConfirmation && !(CONFIRMATION_TOKEN_FIELD in op.inputSchema)) {
    (op.inputSchema as unknown as Record<string, z.ZodType>)[CONFIRMATION_TOKEN_FIELD] = ConfirmationTokenSchema().optional();
  }
  // Optional pagination and field selection (2.7.0).
  if (op.list && !op.listInfo) {
    op.listInfo = installList(op.name, op.list, op.inputSchema, op.outputSchema);
  }
  // Fields the server asks for (3.3.0): optional where they are published.
  if (op.asks && !op.askInfo) {
    op.askInfo = installAsks(op.name, op.asks, op.inputSchema);
  }
  // Optional fields the server offers (3.7.0).
  if (op.offers && !op.offerInfo) {
    op.offerInfo = installOffers(op.name, op.offers, op.inputSchema, op.asks);
  }
  return op;
}
