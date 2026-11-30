// node examples/run.mjs — the server-safe half: check a report, read provenance,
// and turn recorded steps into a Playwright draft and a replayable call list.
// (The capture and the React UI need a browser; see the README.)
import { BugReportInputSchema, buildRepro, provenanceVerdict, valueAtPath } from "@navwebmcp/bug-reporter/schema";

const scenario = {
  startedAt: "2026-11-30T10:00:00.000Z", durationMs: 9_000, startUrl: "https://shop.test/#orders", truncated: false,
  steps: [
    { index: 0, ts: "2026-11-30T10:00:01.000Z", tOffsetMs: 1_000, kind: "click",
      target: { selector: "#orders button", tag: "button", text: "Cancel order" }, calls: [{ name: "cancelOrder", params: { orderId: "o_7" }, success: true }] },
    { index: 1, ts: "2026-11-30T10:00:04.000Z", tOffsetMs: 4_000, kind: "click",
      target: { selector: "#tabs > button:nth-of-type(2)", tag: "button", role: "tab", text: "Refunds" }, calls: [{ name: "listRefunds", params: {}, success: true }] },
  ],
};
const input = {
  category: "scenario", description: "Cancelled order o_7 has no refund", expected: "A refund for o_7",
  page: { url: "https://shop.test/#refunds", viewport: { width: 1280, height: 800 }, userAgent: "example" },
  scenario,
};
const parsed = BugReportInputSchema.safeParse(input);
console.log("valid report:", parsed.success);

const repro = buildRepro(scenario, { expected: input.expected, description: input.description });
console.log("\nreplay these calls:", JSON.stringify(repro.invoke));
console.log("\nPlaywright draft:\n" + repro.playwright);

// Provenance: the UI said "1 guest"; what did the API return for that row?
const data = { reservations: [{ id: "r_1", partySize: 2 }] };
const found = valueAtPath(data, "reservations[].partySize", "r_1");
console.log(provenanceVerdict({ op: "listReservations", field: "reservations[].partySize", entity: "r_1", apiValueFound: found.found, apiValue: found.value, uiText: "1 guest" }));
