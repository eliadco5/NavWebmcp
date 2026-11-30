# @navwebmcp/webmcp-polyfill

`document.modelContext` for browsers that don't ship [WebMCP](https://webmachinelearning.github.io/webmcp/) yet. With it, a page registers tools that an in-browser agent can find and call. Where the browser has a native `modelContext` (on `document` or `navigator`), the polyfill does nothing and you get the native one.

It follows the W3C Web Machine Learning CG draft of 13 Nov 2026, including `outputSchema`. It has no dependencies and is about 2.5 kB gzipped.

```bash
npm install @navwebmcp/webmcp-polyfill
```

## Use

```ts
import { getModelContext } from "@navwebmcp/webmcp-polyfill";

const mc = getModelContext(); // native if present, else the polyfill
await mc.registerTool({
  name: "searchProducts",
  description: "Find products by name.",
  inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
  annotations: { readOnlyHint: true },
  async execute({ q }, { signal }) {
    const res = await fetch(`/api/products?q=${encodeURIComponent(String(q))}`, { signal });
    return res.json();
  },
});
```

In React or Next.js, call it from a client component, inside `useEffect`. The polyfill needs `document`, and on the server it does nothing.

To unregister a tool, pass an `AbortSignal` to `registerTool` and abort it.

`installWebMCPPolyfill()` installs the polyfill without returning the context.

## API

| Export | |
|---|---|
| `getModelContext()` | `navigator.modelContext`, else `document.modelContext`, else installs and returns the polyfill |
| `installWebMCPPolyfill()` | Installs `document.modelContext` unless one exists on `document` or `navigator` |
| `ModelContextLike` | The type to code against. Only `registerTool` is guaranteed natively, so feature-detect `getTools` and `executeTool` |
| `ModelContextTool`, `ToolAnnotations`, `ToolExecuteCallbackOptions`, … | The draft's dictionaries |
| `ToolActivatedEvent`, `ToolCancelEvent` | Fired at the context when a tool starts, and when a caller cancels it |

## Where it differs from the draft

- **`executeTool(name, input, { signal })`** takes the tool's name and resolves with the raw value, not a JSON string. It exists for tests and the console. Real agents talk to the native implementation.
- **`getTools()`** is synchronous, and exists only on the polyfill.
- **An invalid name** throws `DataError`.
- **`toolchange` events** carry `tool` and `action`.
- **`instructions` and `protocolVersion`** can be set on the context. These are NavWebMcp extensions, and a native object may refuse them.

## Example

`node examples/run.mjs` registers a tool, lists it, calls it and cancels a call, with a stand-in `document`.

Part of [NavWebMcp](https://github.com/eliadco5/NavWebmcp). MIT.
