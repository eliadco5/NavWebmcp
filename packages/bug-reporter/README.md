# @navwebmcp/bug-reporter

An in-app "Report a bug" button for any web app. When someone presses it, the report already has what a developer needs:

- **Console and network logs** from page load: ring buffers of the last 200 console lines and 100 requests, with secrets such as tokens and passwords redacted.
- **An element inspector**, like DevTools. The person clicks what looks wrong, and the report gets its selector, text, styles, accessibility info and React component.
- **Data provenance.** You mark which API value a piece of UI shows. The report then puts the API's value next to the screen's, so you can tell a display bug from a data bug at a glance.
- **A screenshot** with the element outlined.
- **Recorded scenarios.** The person repeats the steps that lead to the bug, then presses Stop. The report gets:
  - the steps;
  - before and after screenshots;
  - a DOM replay (rrweb);
  - optionally, a screen video;
  - a Playwright test draft and the list of API calls to replay.

This is the browser half. The server half, which stores reports and sends them on to Jira, is [`@navwebmcp/bug-reporter-server`](https://github.com/eliadco5/NavWebmcp/tree/master/packages/bug-reporter-server#readme).

```bash
npm install @navwebmcp/bug-reporter @navwebmcp/bug-reporter-server
```

`react` (18 or 19) and `zod` (3) are peer dependencies.

## Use

**1. Start capturing as early as you can.** The logs only see what happens after this runs. In Next.js, call it at the top of a client module that every page loads, such as your providers:

```ts
"use client";
import { installCapture } from "@navwebmcp/bug-reporter";

installCapture({ ignoreUrls: [/\/api\/poll/] }); // leave your own noise out
```

**2. Mount the button** where signed-in people see it:

```tsx
"use client";
import { BugReporter } from "@navwebmcp/bug-reporter/react";

export function Shell({ user }: { user: User | null }) {
  return <>
    {/* … your app … */}
    <BugReporter enabled={Boolean(user)} />
  </>;
}
```

**3. Mount the server routes** at `/api/bug-report`. See the server package's README.

**4. Optionally, mark where data comes from:**

```tsx
import { bugSource, bugComponent } from "@navwebmcp/bug-reporter/schema";

<h2 {...bugComponent("Orders.title")}>Orders</h2>
<td {...bugSource("listOrders", "orders[].total", order.id)}>{order.total}</td>
```

`field` is a path into the operation's `data`. `[]` marks an array, and its item is picked by matching `entity` against the item's `id`, `…Id` or `date` keys.

## Operation calls

Provenance, scenario steps and the replay list come from your API calls. By default the capture reads NavWebMcp's call endpoint: `POST /api/call` with `{ name, params }`, answered with `{ success, data | error }`.

- For another endpoint of the same shape, pass `installCapture({ operationUrl: /\/rpc$/ })`.
- To turn this off, pass `operationUrl: null`. The rest of the report still works.

## Entry points

| Import | What it has | Where it runs |
|---|---|---|
| `@navwebmcp/bug-reporter` | `installCapture`, `describeElement`, `startScenario`/`stopScenario`, `startReplay`/`stopReplay`, `startVideo`/`stopVideo`, `captureViewport`, `sendBugReport`, and all of `schema` | Browser (safe to import on the server, but it does nothing there) |
| `@navwebmcp/bug-reporter/react` | `<BugReporter>`, `<BugReportDialog>`, `<InspectorOverlay>`, `<RecordingPill>`, `<ScenarioSteps>` | Client components |
| `@navwebmcp/bug-reporter/player` | `<ReplayPlayer>`, the rrweb player for whoever reads reports. It imports rrweb-player's stylesheet | Client components |
| `@navwebmcp/bug-reporter/schema` | The report format (`BugReportInputSchema`, `BugReportSchema`, …), `buildRepro`, `provenanceVerdict`, `bugSource`, `bugComponent` | Anywhere |

`<BugReporter>` props:

| Prop | |
|---|---|
| `enabled` | Show the button. Default `true`. A recording stops when this turns `false` |
| `endpoint` | Base URL of the server routes. Default `/api/bug-report` |
| `getContext` | `() => ({ storeVersion?, recentAudit? })`, read when a report is captured. Use it to add your app's recent activity |

To build your own UI, use `sendBugReport(report, files, { endpoint })`. It runs the same three steps the dialog does: submit the JSON, upload each attachment with the token the server returned, then finalize.

## Size and privacy

- The package's own code is about 27 kB gzipped.
- rrweb is loaded only when a recording starts, and the replay player only when someone opens a replay.
- Password fields are masked in the replay and redacted in the steps.
- Anything marked `data-bug-reporter-ui` is left out of screenshots, the replay and the steps. The reporter's own UI is marked this way.
- People see everything that will be sent before they submit it, and can untick the console, network and each attachment.

## Example

`node examples/run.mjs` validates a report and turns a recorded scenario into a Playwright draft and a call list. It also reads provenance. It runs without a browser.

Part of [NavWebMcp](https://github.com/eliadco5/NavWebmcp). MIT.
