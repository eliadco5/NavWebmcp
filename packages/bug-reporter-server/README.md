# @navwebmcp/bug-reporter-server

The server half of [`@navwebmcp/bug-reporter`](https://github.com/eliadco5/NavWebmcp/tree/master/packages/bug-reporter#readme). It:

- validates incoming reports;
- stores reports and their attachments (screenshots, the DOM replay, video);
- delivers them to sinks such as Jira.

The handlers are Web-standard (`Request` → `Response`), so they mount in Next.js route handlers, Hono, Bun, Deno, or anything else with fetch-style routing.

```bash
npm install @navwebmcp/bug-reporter-server
```

`zod` 3 is a peer dependency. It needs Node 18 or later.

## Use (Next.js)

```ts
// lib/bug-reports.ts
import { createBugReportHandler, jiraSink } from "@navwebmcp/bug-reporter-server";

export const bugReports = createBugReportHandler({
  authorize: {
    // The signed-in person, or null (401). Any role may report.
    submit: async (req) => {
      const u = await currentUser(req);
      return u && { id: u.id, role: u.role, displayName: u.name };
    },
    // Who may download attachments (403 otherwise).
    read: async (req) => (await currentUser(req))?.role === "admin",
  },
  secret: process.env.BUG_REPORT_SECRET!, // signs the upload tokens
  sinks: [jiraSink()],                    // after the store; Jira reads JIRA_* env vars
});
```

```ts
// app/api/bug-report/[[...path]]/route.ts
import { bugReports } from "@/lib/bug-reports";

const handle = (req: Request) => bugReports.handle(req, "/api/bug-report");
export { handle as GET, handle as POST, handle as PUT };
```

`handle` dispatches the four routes the browser half calls. If you'd rather have one file per route, use `submit`, `upload`, `finalize` and `download` directly.

| Route | Handler | Authorized by |
|---|---|---|
| `POST /api/bug-report` | `submit(req)` | `authorize.submit`. Returns `{ id, sinks, uploadToken }` |
| `PUT /api/bug-report/<id>/attachments/<kind>` | `upload(req, id, kind)` | The `x-upload-token` header |
| `POST /api/bug-report/<id>/finalize` | `finalize(req, id)` | The `x-upload-token` header. Runs the finalize-phase sinks once |
| `GET /api/bug-report/<id>/attachments/<kind>` | `download(req, id, kind)` | `authorize.read` |

The upload token lets the browser that created a report add files to that report, and do nothing else. It expires after 10 minutes. An attachment `kind` is one of `screenshot`, `before`, `after`, `replay` or `video`, each with its own type and size limit.

## What you can replace

| Option | Interface | Default |
|---|---|---|
| `store` | `ReportStore`: `add(report)` (returns any reports it evicted), `get(id)`, `update(report)` | `memoryReportStore({ max: 20 })` |
| `attachments` | `AttachmentStore`: `put`, `get`, `delete` | `memoryAttachmentStore()`, 50 MB in total. `redisAttachmentStore({ client })` takes your own node-redis client |
| `sinks` | `BugReportSink`: `{ name, phase: "submit" \| "finalize", enabled(), send(report, ctx) }` | None besides the store. `jiraSink(config?)` is included |
| `uploadTokens` or `secret` | `UploadTokens`: `sign(id)`, `verify(token, id)` | `hmacUploadTokens(secret)` |
| `maxBodyBytes`, `maxUploadBytes` | | 1.5 MB, 4.5 MB |

Each store method may be sync or async.

A failing sink is recorded in the report's `sinks` and never fails the request: a person's report must not be lost because Jira is down.

Finalize-phase sinks run after the uploads, and read attachments with `ctx.getAttachment(kind)`.

To work without HTTP, call `submitBugReport`, `addAttachment` and `finalizeBugReport` with a `BugReportDeps` object. They're useful in tests and for other transports. `handler.deps` is the object the handler itself uses.

### Jira

`jiraSink()` reads `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN`, `JIRA_PROJECT_KEY` and the optional `JIRA_ISSUE_TYPE` on each run. While any of the four are missing, it's off. You can also pass a `JiraConfig`, or a function that returns one.

The issue gets the description, expected vs actual, the element, provenance, the steps and any errors. Attached to it are the report JSON, the Playwright draft and every uploaded file.

## Example

`node examples/run.mjs` runs the whole flow in memory: submit, upload a screenshot, finalize, then download the screenshot.

Part of [NavWebMcp](https://github.com/eliadco5/NavWebmcp). MIT.
