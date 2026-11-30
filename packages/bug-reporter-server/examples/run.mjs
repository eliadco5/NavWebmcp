// node examples/run.mjs — the whole server flow in memory: submit a report,
// upload a screenshot with the upload token, finalize, and read it back.
import { createBugReportHandler, memoryReportStore } from "@navwebmcp/bug-reporter-server";

const store = memoryReportStore();
const reports = createBugReportHandler({
  authorize: {
    submit: (req) => (req.headers.get("x-demo-user") ? { id: "u_1", role: "staff", displayName: "Dana" } : null),
    read: () => true,
  },
  store,
  secret: "example-secret-use-32-random-bytes",
  sinks: [{
    name: "console", phase: "finalize", enabled: () => true,
    async send(report, ctx) {
      const shot = await ctx.getAttachment("screenshot");
      console.log(`  sink got ${report.id}: "${report.description}", screenshot ${shot?.data.length ?? 0} B`);
      return { ref: report.id };
    },
  }],
});

const base = "http://localhost/api/bug-report";
const json = (r) => r.json();

const submitted = await reports.handle(new Request(base, {
  method: "POST",
  headers: { "content-type": "application/json", "x-demo-user": "1" },
  body: JSON.stringify({
    category: "wrong-value", description: "Total shows 0", page: { url: "http://localhost/", viewport: { width: 1280, height: 800 }, userAgent: "example" },
  }),
})).then(json);
const { id, uploadToken } = submitted.data;
console.log("submitted:", id, submitted.data.sinks);

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]);
console.log("upload:", (await reports.handle(new Request(`${base}/${id}/attachments/screenshot`, {
  method: "PUT", headers: { "content-type": "image/png", "x-upload-token": uploadToken }, body: png,
})).then(json)).data);

console.log("finalize:");
const fin = await reports.handle(new Request(`${base}/${id}/finalize`, { method: "POST", headers: { "x-upload-token": uploadToken } })).then(json);
console.log("  sinks:", fin.data.sinks.map((s) => `${s.sink}:${s.ok ? "ok" : s.error}`).join(", "));

const res = await reports.handle(new Request(`${base}/${id}/attachments/screenshot`));
console.log("download:", res.status, res.headers.get("content-type"), (await res.arrayBuffer()).byteLength, "B");
console.log("stored:", store.get(id).attachments, "finalized:", store.get(id).finalized);
console.log("no user:", (await reports.handle(new Request(base, { method: "POST", body: "{}" }))).status);
