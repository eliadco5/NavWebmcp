// The MCP Apps view runtime (spec 2026-01-26), shared by every NavWebMcp view.
// JSON-RPC 2.0 over postMessage with the host: ui/initialize, the tool input
// and result notifications, tools/call, size changes and theming. No SDK and
// no network: everything goes through the host, on the user's MCP connection.
//
// Text from the server is always set with textContent (el() below), never as
// HTML: people's free text can carry markup or instructions.
"use strict";

const PROTOCOL_VERSION = "2026-01-26";

const App = (() => {
  let nextId = 1;
  const pending = new Map();
  const handlers = Object.create(null);
  const post = (msg) => window.parent.postMessage(msg, "*");

  window.addEventListener("message", (event) => {
    if (event.source !== window.parent) return;
    const m = event.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (m.method === undefined && m.id !== undefined) {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.error) p.reject(Object.assign(new Error(m.error.message || "Request failed"), { rpc: m.error }));
      else p.resolve(m.result);
      return;
    }
    const h = handlers[m.method];
    if (m.id !== undefined) {
      // A request from the host (ui/resource-teardown): always answer.
      Promise.resolve(h ? h(m.params) : {}).then(
        (result) => post({ jsonrpc: "2.0", id: m.id, result: result ?? {} }),
        (err) => post({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: String(err && err.message || err) } }),
      );
    } else if (h) {
      h(m.params);
    }
  });

  function request(method, params) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      post({ jsonrpc: "2.0", id, method, params });
    });
  }
  const notify = (method, params) => post({ jsonrpc: "2.0", method, params });

  function applyContext(ctx) {
    if (!ctx) return;
    const root = document.documentElement;
    if (ctx.theme === "dark" || ctx.theme === "light") root.dataset.theme = ctx.theme;
    const vars = ctx.styles && ctx.styles.variables;
    if (vars) for (const [k, v] of Object.entries(vars)) if (typeof v === "string" && k.startsWith("--")) root.style.setProperty(k, v);
    if (ctx.locale) App.locale = ctx.locale;
    if (ctx.timeZone) App.timeZone = ctx.timeZone;
  }

  let lastSize = "";
  function reportSize() {
    const width = Math.ceil(document.documentElement.scrollWidth);
    const height = Math.ceil(document.documentElement.scrollHeight);
    const key = `${width}x${height}`;
    if (key === lastSize) return;
    lastSize = key;
    notify("ui/notifications/size-changed", { width, height });
  }

  /** Errors from our tools come back as a CallToolResult with isError and the
   *  protocol error as JSON text (docs/protocol.md § Result). */
  function unpack(result) {
    if (result && result.isError) {
      const text = (result.content || []).map((b) => b.text || "").join("\n");
      let error;
      try { error = JSON.parse(text); } catch { error = { code: "ERROR", message: text || "The call failed." }; }
      return { success: false, error };
    }
    return { success: true, data: result ? result.structuredContent : undefined };
  }

  return {
    locale: undefined,
    timeZone: undefined,
    input: {},
    /** Connect to the host. onInput(args) gets the tool's arguments; onResult(r)
     *  gets { success, data | error } for the tool call that opened the view. */
    async start({ name, onInput, onResult, onCancel }) {
      handlers["ui/notifications/tool-input"] = (p) => { App.input = (p && p.arguments) || {}; onInput && onInput(App.input); };
      handlers["ui/notifications/tool-input-partial"] = () => {};
      handlers["ui/notifications/tool-result"] = (p) => onResult && onResult(unpack(p));
      handlers["ui/notifications/tool-cancelled"] = (p) => onCancel && onCancel((p && p.reason) || "cancelled");
      handlers["ui/notifications/host-context-changed"] = (p) => applyContext(p);
      handlers["ui/resource-teardown"] = () => ({});
      const init = await request("ui/initialize", {
        appInfo: { name, version: "3.1.0" },
        appCapabilities: { availableDisplayModes: ["inline"] },
        protocolVersion: PROTOCOL_VERSION,
      });
      applyContext(init && init.hostContext);
      notify("ui/notifications/initialized", {});
      new ResizeObserver(reportSize).observe(document.documentElement);
      reportSize();
      return init;
    },
    /** tools/call through the host, on the user's MCP connection. */
    async call(name, args) {
      try {
        return unpack(await request("tools/call", { name, arguments: args || {} }));
      } catch (err) {
        return { success: false, error: { code: "HOST_REFUSED", message: (err && err.message) || "The host refused the call." } };
      }
    },
    /** Tell the conversation what happened in the view, so the model knows too. */
    async say(text) {
      try { await request("ui/message", { role: "user", content: [{ type: "text", text }] }); } catch { /* optional */ }
    },
    async context(text) {
      try { await request("ui/update-model-context", { content: [{ type: "text", text }] }); } catch { /* optional */ }
    },
  };
})();

// ── Small DOM helpers ────────────────────────────────────────────────────────

/** el("div", { class: "x", onclick }, "text", child) — text is never parsed as HTML. */
function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else if (k === "class") node.className = v;
    else node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat()) {
    if (c === undefined || c === null || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

/** A value that may be people's free text, wrapped as { untrusted } since 3.0.0. */
function text(v) {
  if (v && typeof v === "object" && typeof v.untrusted === "string") return v.untrusted;
  return v === undefined || v === null ? "" : String(v);
}
function isUntrusted(v) {
  return !!(v && typeof v === "object" && typeof v.untrusted === "string");
}

function mount(...nodes) {
  const root = document.getElementById("app");
  root.replaceChildren(...nodes.flat().filter((n) => n !== null && n !== undefined && n !== false));
}

function errorNote(error) {
  const e = error || {};
  return el("div", { class: "note error", role: "alert" },
    el("strong", null, e.code || "Error"), " ", e.message || "Something went wrong.");
}

function formatDate(iso) {
  if (typeof iso !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return text(iso);
  const d = new Date(`${iso.slice(0, 10)}T12:00:00Z`);
  try {
    return d.toLocaleDateString(App.locale, { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
  } catch { return iso.slice(0, 10); }
}

function formatNumber(n, opts) {
  try { return Number(n).toLocaleString(App.locale, opts); } catch { return String(n); }
}
