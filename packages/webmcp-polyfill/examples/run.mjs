// node examples/run.mjs — the polyfill in Node, with a stand-in document.
// In a browser you skip the first line: `document` is already there.
globalThis.document ??= {};

const { getModelContext, ToolCancelEvent } = await import("@navwebmcp/webmcp-polyfill");

const mc = getModelContext();
await mc.registerTool({
  name: "add",
  description: "Add two numbers.",
  inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
  annotations: { readOnlyHint: true },
  async execute({ a, b }) { return { sum: a + b }; },
});
await mc.registerTool({
  name: "slow",
  description: "Waits until cancelled.",
  execute: (_input, { signal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
});

console.log("tools:", mc.getTools().map((t) => t.name));
console.log("add(2, 3):", await mc.executeTool("add", { a: 2, b: 3 }));

mc.addEventListener("toolcancel", (e) => console.log("cancelled:", e instanceof ToolCancelEvent && e.toolName));
const ctl = new AbortController();
const pending = mc.executeTool("slow", {}, { signal: ctl.signal });
ctl.abort(new Error("the user stopped it"));
console.log("slow():", await pending.catch((e) => `rejected (${e.message})`));
