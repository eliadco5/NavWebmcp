// The MCP Apps test host (NavWebMcp 3.2.0): a page that plays the part of
// Claude Desktop with the official AppBridge (@modelcontextprotocol/ext-apps).
// It connects to the server as an Apps host, calls one tool, renders the tool's
// view in a sandboxed iframe and relays the view's requests. drive.mjs opens
// it with Playwright: ?token=…&tool=…&args=…&era=modern|legacy&theme=light|dark
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const q = new URLSearchParams(location.search);
const token = q.get("token");
const toolName = q.get("tool");
const args = JSON.parse(q.get("args") || "{}");
const era = q.get("era") || "modern";
const theme = q.get("theme") || "light";
const log = (...a) => { document.getElementById("log").textContent += a.map((x) => typeof x === "string" ? x : JSON.stringify(x)).join(" ") + "\n"; };
window.__events = [];
const status = (s) => { document.getElementById("status").textContent = s; window.__status = s; };

try {
  const UI = "io.modelcontextprotocol/ui";
  const client = new Client({ name: "test-host", version: "1.0.0" }, {
    capabilities: { extensions: { [UI]: { mimeTypes: ["text/html;profile=mcp-app"] } } },
    ...(era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {}),
  });
  await client.connect(new StreamableHTTPClientTransport(new URL("/api/mcp", location.href), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  const { tools } = await client.listTools();
  window.__tools = tools.map((t) => ({ name: t.name, ui: t._meta?.ui }));
  const tool = tools.find((t) => t.name === toolName);
  if (!tool) throw new Error(`tool ${toolName} not listed: ${tools.map((t) => t.name).join(",")}`);
  const uri = tool._meta?.ui?.resourceUri;
  if (!uri) throw new Error(`tool ${toolName} has no view`);
  const res = await client.readResource({ uri });
  const html = res.contents[0].text;
  const iframe = document.getElementById("view");
  let ctx = { theme, displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"], locale: "en-GB", toolInfo: { tool }, containerDimensions: { width: 640, maxHeight: 2000 } };
  const bridge = new AppBridge(client, { name: "test-host", version: "1.0.0" }, { serverTools: {}, logging: {}, openLinks: {}, updateModelContext: {}, message: {} }, { hostContext: ctx });
  bridge.onsizechange = ({ height }) => { if (height) iframe.style.height = `${height}px`; window.__events.push(["size", height]); };
  bridge.onupdatemodelcontext = async (p) => { window.__events.push(["context", p]); log("context:", p.content?.[0]?.text); return {}; };
  bridge.onmessage = async (p) => { window.__events.push(["message", p]); log("message:", p.content?.[0]?.text); return {}; };
  bridge.onopenlink = async (p) => { window.__events.push(["link", p.url]); return {}; };
  bridge.onrequestdisplaymode = async (p) => {
    window.__events.push(["mode", p.mode]);
    iframe.style.width = p.mode === "fullscreen" ? "100%" : "640px";
    ctx = { ...ctx, displayMode: p.mode };
    bridge.setHostContext(ctx);
    return { mode: p.mode };
  };
  bridge.oninitialized = async () => {
    window.__events.push(["initialized"]);
    // The model streams its arguments: half of them first.
    const half = Object.fromEntries(Object.entries(args).slice(0, Math.max(1, Math.ceil(Object.keys(args).length / 2))));
    await bridge.sendToolInputPartial({ arguments: half });
    window.__status = "partial";
    await new Promise((r) => setTimeout(r, Number(q.get("partialMs") || 0)));
    await bridge.sendToolInput({ arguments: args });
    const result = await client.callTool({ name: toolName, arguments: args });
    window.__events.push(["result", !result.isError]);
    window.__result = result;
    await bridge.sendToolResult(result);
    status("ready");
  };
  // Listen before the view loads: it sends ui/initialize as soon as it runs.
  await bridge.connect(new PostMessageTransport(iframe.contentWindow, iframe.contentWindow));
  iframe.srcdoc = html;
  status("connected");
} catch (e) {
  status("error: " + (e && e.message || e)); log(String(e && e.stack || e));
}
