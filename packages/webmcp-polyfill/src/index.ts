/**
 * @navwebmcp/webmcp-polyfill — installs `document.modelContext` if the browser
 * does not natively provide it. Mirrors the draft spec:
 *   https://webmachinelearning.github.io/webmcp/
 *
 * Spec IDL:
 *   partial interface Document { readonly attribute ModelContext modelContext; }
 *   interface ModelContext : EventTarget {
 *     Promise<undefined> registerTool(ModelContextTool, ModelContextRegisterToolOptions?);
 *     attribute EventHandler ontoolchange;
 *   }
 *
 * Where this polyfill deliberately differs from the spec is listed in its
 * README ("Where it differs from the draft").
 */

/** Spec §4.2.1 ToolAnnotations. Hints only — agents must not trust them blindly. */
export interface ToolAnnotations {
  readOnlyHint?: boolean;
  untrustedContentHint?: boolean;
  consequentialHint?: boolean;
  debugging?: boolean;
}

export interface ModelContextTool {
  name: string;
  title?: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  /** JSON Schema of the value `execute` resolves to (spec draft 13 Nov 2026). */
  outputSchema?: Record<string, unknown>;
  execute: (input: Record<string, unknown>, options?: ToolExecuteCallbackOptions) => Promise<unknown>;
  annotations?: ToolAnnotations;
}

/** Spec ToolExecuteCallbackOptions: aborted when the caller cancels this execution. */
export interface ToolExecuteCallbackOptions {
  signal: AbortSignal;
}

export interface ModelContextExecuteToolOptions {
  signal?: AbortSignal;
}

/** Spec ToolActivatedEvent: fired at the ModelContext right after `execute` is invoked. */
export class ToolActivatedEvent extends Event {
  readonly toolName: string;
  constructor(type: string, init: EventInit & { toolName?: string } = {}) {
    super(type, init);
    this.toolName = init.toolName ?? "";
  }
}

/** Spec ToolCancelEvent: fired at the ModelContext when a pending execution is cancelled. */
export class ToolCancelEvent extends Event {
  readonly toolName: string;
  constructor(type: string, init: EventInit & { toolName?: string } = {}) {
    super(type, init);
    this.toolName = init.toolName ?? "";
  }
}

interface StoredTool {
  tool: ModelContextTool;
  inputSchemaJson: string;
  outputSchemaJson: string;
}

/** Spec "serialize a tool schema": undefined → "", non-object → TypeError,
 *  unserializable (e.g. circular) → TypeError. */
function serializeSchema(schema: unknown, field: string): string {
  if (schema === undefined) return "";
  if (schema === null || typeof schema !== "object") {
    throw new TypeError(`${field} must be a JSON Schema object.`);
  }
  let json: string | undefined;
  try {
    json = JSON.stringify(schema);
  } catch (err) {
    throw new TypeError(`${field} could not be serialized: ${String(err)}`);
  }
  if (json === undefined) throw new TypeError(`${field} serialized to undefined.`);
  return json;
}

export interface ModelContextRegisterToolOptions {
  signal?: AbortSignal;
}

export interface ToolChangeEvent extends Event {
  tool: ModelContextTool;
  action: "registered" | "unregistered";
}

class ModelContextImpl extends EventTarget {
  private tools: Map<string, StoredTool> = new Map();
  ontoolchange: ((event: ToolChangeEvent) => void) | null = null;
  ontoolactivated: ((event: ToolActivatedEvent) => void) | null = null;
  ontoolcancel: ((event: ToolCancelEvent) => void) | null = null;
  /** NavWebMcp extension — not part of the WebMCP spec. Behavioral instructions for in-page agents. */
  instructions: string | null = null;
  /** NavWebMcp extension — not part of the WebMCP spec. Semver of the NavWebMcp protocol contract. */
  protocolVersion: string | null = null;

  async registerTool(
    tool: ModelContextTool,
    options: ModelContextRegisterToolOptions = {}
  ): Promise<void> {
    // Spec order: duplicate check before name validation, repeated after schema
    // serialization (a schema's toJSON can register a tool of the same name).
    this.assertNotRegistered(tool.name);
    if (!tool.name || !/^[A-Za-z0-9_.-]{1,128}$/.test(tool.name)) {
      throw new DOMException(
        `Tool name "${tool.name}" is invalid. Must match [A-Za-z0-9_.-], 1-128 chars.`,
        "DataError"
      );
    }

    const inputSchemaJson = serializeSchema(tool.inputSchema, "inputSchema");
    const outputSchemaJson = serializeSchema(tool.outputSchema, "outputSchema");
    this.assertNotRegistered(tool.name);

    this.tools.set(tool.name, { tool, inputSchemaJson, outputSchemaJson });
    this.dispatchToolChange(tool, "registered");

    if (options.signal) {
      options.signal.addEventListener("abort", () => {
        this.tools.delete(tool.name);
        this.dispatchToolChange(tool, "unregistered");
      });
    }
  }

  /** Schemas are returned as deep copies parsed from the serialized form, as in the spec. */
  getTools(): ModelContextTool[] {
    return Array.from(this.tools.values(), ({ tool, inputSchemaJson, outputSchemaJson }) => ({
      ...tool,
      inputSchema: inputSchemaJson ? JSON.parse(inputSchemaJson) : undefined,
      outputSchema: outputSchemaJson ? JSON.parse(outputSchemaJson) : undefined,
    }));
  }

  /**
   * Returns the raw value, not the spec's JSON string — see the README.
   * Cancellation follows the spec: each execution gets its own AbortController;
   * aborting `options.signal` rejects with the caller's reason, aborts the tool's
   * signal, fires `toolcancel`, and any later result is ignored.
   */
  executeTool(
    name: string,
    input: Record<string, unknown> = {},
    options: ModelContextExecuteToolOptions = {}
  ): Promise<unknown> {
    const stored = this.tools.get(name);
    if (!stored) return Promise.reject(new DOMException(`Tool "${name}" not found`, "NotFoundError"));
    const callerSignal = options.signal;
    if (callerSignal?.aborted) return Promise.reject(callerSignal.reason);

    return new Promise((resolve, reject) => {
      const controller = new AbortController();
      let settled = false;
      const onCallerAbort = () => {
        if (settled) return;
        settled = true;
        reject(callerSignal!.reason);
        controller.abort(callerSignal!.reason);
        this.fire(new ToolCancelEvent("toolcancel", { toolName: name }), this.ontoolcancel);
      };
      callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

      let pending: Promise<unknown>;
      try {
        pending = Promise.resolve(stored.tool.execute(input, { signal: controller.signal }));
      } catch (err) {
        pending = Promise.reject(err);
      }
      this.fire(new ToolActivatedEvent("toolactivated", { toolName: name }), this.ontoolactivated);

      pending.then(
        (value) => { if (!settled) { settled = true; callerSignal?.removeEventListener("abort", onCallerAbort); resolve(value); } },
        (err) => { if (!settled) { settled = true; callerSignal?.removeEventListener("abort", onCallerAbort); reject(err); } }
      );
    });
  }

  private assertNotRegistered(name: string) {
    if (this.tools.has(name)) {
      throw new DOMException(`A tool named "${name}" is already registered.`, "InvalidStateError");
    }
  }

  private fire<E extends Event>(event: E, handler: ((e: E) => void) | null) {
    this.dispatchEvent(event);
    handler?.(event);
  }

  private dispatchToolChange(
    tool: ModelContextTool,
    action: "registered" | "unregistered"
  ) {
    const event = new Event("toolchange") as ToolChangeEvent;
    Object.defineProperty(event, "tool", { value: tool, enumerable: true });
    Object.defineProperty(event, "action", { value: action, enumerable: true });
    this.dispatchEvent(event);
    this.ontoolchange?.(event);
  }
}

/**
 * The shape callers should actually assume `document.modelContext` has. Only
 * `registerTool` is guaranteed by the draft spec; `getTools`/`executeTool` are
 * polyfill-only conveniences that don't exist on a native implementation, and
 * `instructions`/`protocolVersion` are NavWebMcp extensions a native object
 * may reject outright. Declaring the global as `ModelContextImpl` (i.e. every
 * method required) was a lie for the native case — it's why calling
 * `mc.getTools()` used to compile fine and then throw a TypeError at runtime
 * the moment a real WebMCP implementation showed up. Making them optional here
 * turns that into a build-time reminder to feature-detect at every call site.
 */
export interface ModelContextLike extends EventTarget {
  registerTool(tool: ModelContextTool, options?: ModelContextRegisterToolOptions): Promise<void> | void;
  ontoolchange?: ((event: ToolChangeEvent) => void) | null;
  ontoolactivated?: ((event: ToolActivatedEvent) => void) | null;
  ontoolcancel?: ((event: ToolCancelEvent) => void) | null;
  /** NavWebMcp extension — not part of the WebMCP spec. */
  instructions?: string | null;
  /** NavWebMcp extension — not part of the WebMCP spec. */
  protocolVersion?: string | null;
  /** Polyfill-only — not part of the WebMCP spec. */
  getTools?(): ModelContextTool[];
  /** Polyfill-only — not part of the WebMCP spec. */
  executeTool?(name: string, input?: Record<string, unknown>, options?: ModelContextExecuteToolOptions): Promise<unknown>;
}

declare global {
  interface Document {
    modelContext?: ModelContextLike;
  }
  interface Navigator {
    // The draft has moved the attachment point between `document` and
    // `navigator` at different points in its history; detect both.
    modelContext?: ModelContextLike;
  }
}

export function installWebMCPPolyfill(): void {
  if (typeof document === "undefined") return;
  if ("modelContext" in document) return; // native or already polyfilled
  // A native implementation exposed at navigator.modelContext must never be
  // shadowed by installing the polyfill onto document — that would render fine
  // but leave the real agent-facing surface (navigator) with zero tools, which
  // is a silent failure, not a crash: harder to notice, easier to ship.
  if (typeof navigator !== "undefined" && "modelContext" in navigator) return;

  Object.defineProperty(document, "modelContext", {
    value: new ModelContextImpl(),
    writable: false,
    configurable: false,
    enumerable: true,
  });
}

/** Resolve the live ModelContext, installing the polyfill only as a last resort. */
export function getModelContext(): ModelContextLike {
  if (typeof navigator !== "undefined" && navigator.modelContext) return navigator.modelContext;
  if (typeof document !== "undefined" && document.modelContext) return document.modelContext;
  installWebMCPPolyfill();
  return document.modelContext!;
}
