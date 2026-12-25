import { z } from "zod";
import { getModelContext } from "@navwebmcp/webmcp-polyfill";
import type { ModelContextLike, ToolAnnotations } from "@navwebmcp/webmcp-polyfill";
import { inputObject, envelopeSchema, outputObject, toJsonSchema } from "./schema.js";
import { fail, invalidInput, type ActionPreview, type ConfirmationInfo, type InputAsk } from "./result.js";
import type { OperationContext } from "./types.js";
import type { Role } from "./roles.js";
import { roleSatisfies } from "./roles.js";
import { PROTOCOL_NAME, PROTOCOL_VERSION } from "./protocol.js";
import { containsUntrusted } from "./untrusted.js";

export interface AgentBridgeRegistration {
  name: string;
  title?: string;
  description: string;
  inputSchema: z.ZodRawShape;
  /** Shape of the success `data`; published wrapped in the Result envelope. */
  outputSchema?: z.ZodRawShape;
  permission: "read" | "write";
  roles: Role[];
  requiresConfirmation?: boolean;
  untrustedOutput?: boolean;
  dispatchesOps?: boolean;
  /** See Operation.openOutput. */
  openOutput?: boolean;
  tags?: string[];
  /** See Operation.visibility (3.9.0): an internal one is ignored. */
  visibility?: "public" | "internal";
  /** `signal` aborts when the WebMCP caller cancels the execution. */
  handler: (input: Record<string, unknown>, ctx: OperationContext, options?: { signal?: AbortSignal }) => Promise<unknown>;
}

export function webmcpAnnotations(
  reg: Pick<AgentBridgeRegistration, "permission" | "requiresConfirmation" | "untrustedOutput" | "dispatchesOps"> & { outputSchema?: unknown }
): ToolAnnotations {
  return {
    readOnlyHint: reg.permission === "read" && !reg.dispatchesOps,
    consequentialHint: reg.requiresConfirmation === true || reg.dispatchesOps === true,
    // invoke relays whatever the called op returns, which may be user-written text.
    // 3.13.0 (security P9): any marked field in the output, at any depth.
    untrustedContentHint: reg.untrustedOutput === true || reg.dispatchesOps === true || containsUntrusted(outputObject((reg.outputSchema ?? {}) as z.ZodRawShape, true)),
  };
}

export type ConfirmationHandler = (
  operationName: string,
  input: Record<string, unknown>,
  /** What the server says the action would do (NavWebMcp ≥ 2.6.0). */
  preview?: ActionPreview
) => Promise<boolean>;

/** The approval a result asks for: CONFIRMATION_REQUIRED (or STALE) with a token. */
function confirmationAsked(result: unknown): ConfirmationInfo | undefined {
  const r = result as { success?: boolean; error?: { code?: string; confirmation?: ConfirmationInfo } } | null;
  if (!r || r.success !== false) return undefined;
  const code = r.error?.code;
  if (code !== "CONFIRMATION_REQUIRED" && code !== "CONFIRMATION_STALE") return undefined;
  return r.error?.confirmation?.token ? r.error.confirmation : undefined;
}

/** 3.8.0: open a secure page (a payment) for the user, and resolve once they
 *  finished there (true) or closed it (false). The page's contents never pass
 *  through the agent. */
export type SecureInputHandler = (ask: InputAsk) => Promise<boolean>;

/** The secure pages a result asks for: INPUT_REQUIRED whose every ask is by URL. */
function secureAsked(result: unknown): { known: Record<string, unknown>; asks: InputAsk[] } | undefined {
  const r = result as { success?: boolean; error?: { code?: string; input?: { known: Record<string, unknown>; ask: InputAsk[] } } } | null;
  if (!r || r.success !== false || r.error?.code !== "INPUT_REQUIRED" || !r.error.input) return undefined;
  const asks = r.error.input.ask;
  if (asks.length === 0 || !asks.every((a) => a.mode === "url" && a.url && a.ref)) return undefined;
  return { known: r.error.input.known, asks };
}

/** The message a secure page posts to its opener when it's done (3.8.0). */
export const SECURE_INPUT_MESSAGE = "navwebmcp:secure-input";

/** Default: the page in a popup window; done when it says so, or closed. */
export const openSecurePopup: SecureInputHandler = (ask) =>
  new Promise((resolve) => {
    if (typeof window === "undefined" || !ask.url) return resolve(false);
    const popup = window.open(ask.url, "navwebmcp-secure", "popup,width=480,height=720");
    if (!popup) return resolve(false);
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      window.removeEventListener("message", onMessage);
      clearInterval(timer);
      resolve(ok);
    };
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== window.location.origin || e.source !== popup) return;
      const m = e.data as { type?: unknown; status?: unknown } | null;
      if (m?.type === SECURE_INPUT_MESSAGE) done(m.status === "completed");
    };
    window.addEventListener("message", onMessage);
    const timer = setInterval(() => { if (popup.closed) done(false); }, 500);
  });

export interface AgentBridgeOptions {
  /**
   * Asks the user to approve a write the server wants confirmed (it answered
   * CONFIRMATION_REQUIRED); true re-sends the call with the server's token.
   * This dialog is the only human check for an in-page agent, so leave it out
   * and every such write is refused (3.11.1; before, it was approved). Tests
   * and scripted pages that mean to approve everything say so: "auto-approve".
   */
  onConfirmation?: ConfirmationHandler | "auto-approve";
  /** 3.8.0: how a secure page is shown. Default: a popup window (openSecurePopup). */
  onSecureInput?: SecureInputHandler;
  getUserId?: () => string | null;
  getUserRole?: () => Role | null;
  /** Behavioral instructions exposed on document.modelContext.instructions for in-page agents. */
  instructions?: string;
  /** What context() reports as the page the user is on. Default null. */
  page?: string | null;
  /** What context() reports as the locale. Default "en-US". */
  locale?: string;
  /** Called once per finished in-page call (an activity feed, say). */
  onCall?: (name: string, input: Record<string, unknown>, success: boolean, output: unknown) => void;
}

let warnedNoConfirmation = false;

export class AgentBridge {
  private registrations: AgentBridgeRegistration[] = [];
  private confirmationHandler: ConfirmationHandler;
  private secureInputHandler: SecureInputHandler;
  private getUserId: () => string | null;
  private getUserRole: () => Role | null;
  private onCall?: AgentBridgeOptions["onCall"];
  private page: string | null;
  private locale: string;
  private mc: ModelContextLike;

  constructor(options: AgentBridgeOptions = {}) {
    // getModelContext() prefers a native implementation over the polyfill and
    // only installs the polyfill as a fallback — see @navwebmcp/webmcp-polyfill (packages/webmcp-polyfill).
    this.mc = getModelContext();
    if (options.onConfirmation === "auto-approve") {
      this.confirmationHandler = () => Promise.resolve(true);
    } else if (options.onConfirmation) {
      this.confirmationHandler = options.onConfirmation;
    } else {
      // No handler: nobody can approve, so nothing that needs approval runs.
      this.confirmationHandler = () => Promise.resolve(false);
      if (!warnedNoConfirmation) {
        warnedNoConfirmation = true;
        console.warn("[AgentBridge] no onConfirmation handler: writes that need the user's confirmation are refused (CONFIRMATION_DENIED).");
      }
    }
    this.secureInputHandler = options.onSecureInput ?? openSecurePopup;
    this.getUserId = options.getUserId ?? (() => null);
    this.getUserRole = options.getUserRole ?? (() => null);
    this.onCall = options.onCall;
    this.page = options.page ?? null;
    this.locale = options.locale ?? "en-US";
    try {
      if (options.instructions !== undefined) {
        this.mc.instructions = options.instructions;
      }
      this.mc.protocolVersion = PROTOCOL_VERSION;
    } catch {
      // instructions/protocolVersion are AgentBridge extensions, not spec —
      // a native implementation is allowed to reject them.
    }
  }

  register(reg: AgentBridgeRegistration): void {
    // Idempotent by name — callers (e.g. initAgentBridge) may re-loop the full
    // registry on every role change to pick up newly-visible ops, so a name
    // already registered here must no-op rather than register twice. The
    // polyfill's own registerTool silently overwrites on a duplicate name, but
    // a native implementation's behavior there is unspecified — dedupe here
    // instead of leaning on that.
    if (this.registrations.some((r) => r.name === reg.name)) return;
    // 3.9.0: an internal op is never an in-page tool, whoever registers it.
    if (reg.visibility === "internal") return;

    const role = this.getUserRole();
    // Skip registration if the caller's role is not permitted
    if (role && !roleSatisfies(role, reg.roles)) return;

    this.registrations.push(reg);

    // execute() resolves to the full Result envelope, so that is what the
    // published outputSchema describes.
    const registered = this.mc.registerTool({
      name: reg.name,
      title: reg.title,
      description: reg.description,
      inputSchema: toJsonSchema(inputObject(reg.inputSchema)),
      ...(reg.outputSchema && { outputSchema: toJsonSchema(envelopeSchema(reg.outputSchema, reg.openOutput)) }),
      annotations: webmcpAnnotations(reg),
      execute: async (input: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
        return this.call(reg.name, input, { signal: options?.signal });
      },
    });
    // A native implementation can reject (e.g. a schema it refuses to serialize);
    // surface that instead of leaving an unhandled rejection.
    Promise.resolve(registered).catch((err: unknown) => {
      console.warn(`[AgentBridge] registerTool('${reg.name}') was rejected:`, err);
    });
  }

  async call(
    name: string,
    input: Record<string, unknown> = {},
    options: { signal?: AbortSignal } = {}
  ): Promise<unknown> {
    const { signal } = options;
    const reg = this.registrations.find((r) => r.name === name);
    if (!reg) throw new Error(`Operation "${name}" not registered`);

    const userId = this.getUserId();
    const role = this.getUserRole();
    if (!userId || !role) {
      return fail("UNAUTHENTICATED", "A valid user token is required.");
    }

    if (!roleSatisfies(role, reg.roles)) {
      return fail("FORBIDDEN", `Role '${role}' is not permitted to call '${name}'.`);
    }

    const parsed = inputObject(reg.inputSchema).safeParse(input);
    if (!parsed.success) {
      return invalidInput(parsed.error.issues);
    }
    const ctx: OperationContext = { userId, role, token: "" };
    const args = parsed.data as Record<string, unknown>;

    // Confirmation (NavWebMcp 2.6.0): the server decides, and says what the
    // action would do. A call it won't run yet answers CONFIRMATION_REQUIRED
    // with a preview and a token; the dialog shows the preview, and an approval
    // re-sends the call with that token, which approves exactly these arguments.
    //
    // An agent's self-declared confirm: true is not enough (3.0.0): the call
    // comes back CONFIRMATION_REQUIRED and the user is asked here. Only a server
    // that opts out (REQUIRE_CONFIRMATION_TOKEN=false) trusts it as before.
    let result = await this.dispatch(reg, args, ctx, signal);
    const asked = reg.requiresConfirmation ? confirmationAsked(result) : undefined;
    // 3.12.1: a write approved on the site (approvalUrl): the person decides on
    // the site's own page, in a popup, not in this page's dialog; then the call
    // is re-sent with the token, which runs only if the server recorded "approved".
    if (asked?.approvalUrl) {
      await this.secureInputHandler({ field: "approval", prompt: "Approve on the site", mode: "url", url: asked.approvalUrl, ref: asked.token } as never);
      if (signal?.aborted) return fail("CANCELLED", "The caller cancelled this call.");
      const withToken: Record<string, unknown> = { ...args, confirmationToken: asked.token };
      delete withToken.confirm;
      result = await this.dispatch(reg, withToken, ctx, signal);
      this.onCall?.(name, input, Boolean((result as { success?: boolean })?.success), result);
      return result;
    }
    if (asked) {
      const approved = await this.confirmationHandler(name, input, asked.preview);
      if (!approved) {
        const denial = fail("CONFIRMATION_DENIED", "User denied the action.");
        this.onCall?.(name, input, false, denial.error);
        return denial;
      }
      // The caller may have cancelled while the dialog was open; a cancelled
      // execution must not reach the server afterwards.
      if (signal?.aborted) return fail("CANCELLED", "The caller cancelled this call.");
      const withToken: Record<string, unknown> = { ...args, confirmationToken: asked.token };
      delete withToken.confirm;
      result = await this.dispatch(reg, withToken, ctx, signal);
    }
    // 3.8.0: a secure field. The user enters it on the site's own page, in a
    // popup; the agent gets only the outcome. The call is re-sent with the refs.
    const secure = secureAsked(result);
    if (secure) {
      for (const ask of secure.asks) {
        if (!(await this.secureInputHandler(ask))) {
          const declined = fail("INPUT_DECLINED", "The user closed the secure page; nothing was done.");
          this.onCall?.(name, input, false, declined.error);
          return declined;
        }
      }
      if (signal?.aborted) return fail("CANCELLED", "The caller cancelled this call.");
      result = await this.dispatch(reg, { ...secure.known, ...Object.fromEntries(secure.asks.map((a) => [a.field, a.ref])) }, ctx, signal);
    }
    const success = (result as { success?: boolean }).success !== false;
    const output = success ? (result as { data?: unknown }).data : (result as { error?: unknown }).error;
    this.onCall?.(name, input, success, output);
    return result;
  }

  private dispatch(reg: AgentBridgeRegistration, args: Record<string, unknown>, ctx: OperationContext, signal?: AbortSignal) {
    if (signal?.aborted) return Promise.resolve(fail("CANCELLED", "The caller cancelled this call."));
    return reg.handler(args, ctx, { signal });
  }

  async executeBatch(
    calls: Array<{ operation: string; params?: Record<string, unknown> }>
  ): Promise<unknown[]> {
    return Promise.all(calls.map((c) => this.call(c.operation, c.params ?? {})));
  }

  describe(): object {
    return {
      bridge: "AgentBridge",
      protocol: PROTOCOL_NAME,
      protocolVersion: PROTOCOL_VERSION,
      operations: this.registrations.map((r) => ({
        name: r.name,
        title: r.title,
        description: r.description,
        permission: r.permission,
        roles: r.roles,
        tags: r.tags ?? [],
        requiresConfirmation: r.requiresConfirmation ?? false,
        inputSchema: toJsonSchema(inputObject(r.inputSchema)),
        ...(r.outputSchema && { outputSchema: toJsonSchema(outputObject(r.outputSchema, r.openOutput)) }),
      })),
    };
  }

  context(): object {
    return {
      page: this.page,
      authenticated: !!this.getUserId(),
      locale: this.locale,
    };
  }

  destroy(): void {
    this.registrations = [];
  }
}
