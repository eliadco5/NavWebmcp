import { CATEGORY_LABELS, type BugReport } from "@navwebmcp/bug-reporter/schema";
import type { BugReportSink } from "./sinks.js";

/** Each Jira request gives up after this long (a sink failure is then recorded). */
const JIRA_TIMEOUT_MS = 10_000;

// Jira Cloud REST v3: creates an issue, then attaches the report JSON, the
// Playwright draft and every uploaded attachment.

export interface JiraConfig {
  /** e.g. https://your-org.atlassian.net */
  baseUrl: string;
  /** The account the API token belongs to. */
  email: string;
  /** https://id.atlassian.com/manage-profile/security/api-tokens */
  apiToken: string;
  /** e.g. WEB */
  projectKey: string;
  /** Default "Bug". */
  issueType?: string;
}

/** Reads JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN, JIRA_PROJECT_KEY and the
 *  optional JIRA_ISSUE_TYPE. null unless the four are all set. */
export function jiraConfigFromEnv(env: Record<string, string | undefined> = process.env): JiraConfig | null {
  const { JIRA_BASE_URL: baseUrl, JIRA_EMAIL: email, JIRA_API_TOKEN: apiToken, JIRA_PROJECT_KEY: projectKey } = env;
  if (!baseUrl || !email || !apiToken || !projectKey) return null;
  return { baseUrl, email, apiToken, projectKey, ...(env.JIRA_ISSUE_TYPE ? { issueType: env.JIRA_ISSUE_TYPE } : {}) };
}

const para = (text: string) => ({ type: "paragraph", content: text ? [{ type: "text", text }] : [] });
const heading = (text: string) => ({ type: "heading", attrs: { level: 3 }, content: [{ type: "text", text }] });
const code = (text: string) => ({ type: "codeBlock", attrs: { language: "json" }, content: [{ type: "text", text }] });

export function jiraSummary(report: BugReport): string {
  const s = `[${CATEGORY_LABELS[report.category]}] ${report.description.replace(/\s+/g, " ").trim()}`;
  return s.length > 250 ? s.slice(0, 247) + "..." : s;
}

/** Atlassian Document Format body — readable in Jira without opening the attachment. */
export function jiraDescription(report: BugReport) {
  const el = report.element;
  const prov = el?.provenance;
  const content: unknown[] = [
    para(report.description),
    heading("Expected vs actual"),
    para(`Expected: ${report.expected || "—"}`),
    para(`Actual: ${report.actual || "—"}`),
    heading("Context"),
    para(`Reporter: ${report.reporter.displayName} (${report.reporter.role}) · ${report.createdAt}`),
    para(`Page: ${report.page.url}${report.page.tab ? ` (tab: ${report.page.tab})` : ""}`),
    para(`In-app report id: ${report.id}`),
  ];
  if (el) {
    content.push(heading("Element"), para(`${el.component ? `<${el.component}> ` : ""}${el.selector}`), para(`Text: ${el.text.slice(0, 300)}`));
  }
  if (prov) {
    content.push(
      heading("Data provenance"),
      para(`Operation: ${prov.op}${prov.field ? ` → ${prov.field}` : ""}${prov.entity ? ` (entity ${prov.entity})` : ""}`),
      para(`UI shows: ${prov.uiText}`),
      para(`API returned: ${prov.apiValueFound ? JSON.stringify(prov.apiValue) : "(no matching value in last response)"}`),
    );
  }
  if (report.scenario) {
    content.push(heading(`Scenario (${report.scenario.steps.length} steps, ${Math.round(report.scenario.durationMs / 1000)}s)`));
    for (const st of report.scenario.steps.slice(0, 30)) {
      const ops = st.calls.map((c) => `${c.name}${c.success === false ? " ✗" : ""}`).join(", ");
      content.push(para(`${st.index + 1}. ${st.kind}${st.target?.text ? ` "${st.target.text.slice(0, 60)}"` : ""}${st.value ? ` = ${st.value.slice(0, 60)}` : ""}${ops ? ` → ${ops}` : ""}`));
    }
  }
  const errors = report.console.filter((c) => c.level === "error");
  const failedCalls = report.calls.filter((c) => c.success === false);
  if (errors.length || failedCalls.length) {
    content.push(heading("Errors"));
    for (const e of errors.slice(-5)) content.push(para(`console.error: ${e.message.slice(0, 300)}`));
    for (const c of failedCalls.slice(-5)) content.push(para(`failed op: ${c.name}`));
  }
  if (report.calls.length) {
    content.push(heading("Business calls (replayable)"), code(JSON.stringify(report.calls.slice(-15), null, 2).slice(0, 8000)));
  }
  content.push(para("Full bundle attached: report JSON (console, network, DOM, steps), screenshots, replay, video and a Playwright repro draft when recorded."));
  return { type: "doc", version: 1, content };
}

const EXT: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "video/webm": "webm",
  "application/gzip": "json.gz", "application/json": "json",
};

/** The Jira sink. Runs at finalize, so the issue gets every attachment.
 *  `config` is read on each run (default: jiraConfigFromEnv); the sink is off
 *  while it gives null. */
export function jiraSink(config: JiraConfig | (() => JiraConfig | null) = () => jiraConfigFromEnv()): BugReportSink {
  const read = () => {
    const c = typeof config === "function" ? config() : config;
    if (!c) return null;
    return {
      baseUrl: c.baseUrl.replace(/\/+$/, ""),
      project: c.projectKey,
      issueType: c.issueType ?? "Bug",
      auth: "Basic " + Buffer.from(`${c.email}:${c.apiToken}`).toString("base64"),
    };
  };
  return {
    name: "jira",
    phase: "finalize",
    enabled: () => read() !== null,
    async send(report, ctx) {
      const cfg = read()!;
      const res = await fetch(`${cfg.baseUrl}/rest/api/3/issue`, {
        method: "POST",
        headers: { Authorization: cfg.auth, "Content-Type": "application/json", Accept: "application/json" },
        // A Jira that never answers mustn't hold the finalize (or anything) open.
        signal: AbortSignal.timeout(JIRA_TIMEOUT_MS),
        body: JSON.stringify({
          fields: {
            project: { key: cfg.project },
            issuetype: { name: cfg.issueType },
            summary: jiraSummary(report),
            description: jiraDescription(report),
            labels: ["bug-report", `category-${report.category}`],
          },
        }),
      });
      if (!res.ok) throw new Error(`Jira create failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
      const { key } = (await res.json()) as { key: string };

      const form = new FormData();
      form.append("file", new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }), `bug-report-${report.id}.json`);
      if (report.repro) {
        form.append("file", new Blob([report.repro.playwright], { type: "text/plain" }), `repro-${report.id}.spec.ts`);
      }
      for (const meta of report.attachments) {
        const att = await ctx.getAttachment(meta.kind);
        if (att) form.append("file", new Blob([new Uint8Array(att.data)], { type: att.mime }), `${meta.kind}-${report.id}.${EXT[att.mime] ?? "bin"}`);
      }
      const att = await fetch(`${cfg.baseUrl}/rest/api/3/issue/${key}/attachments`, {
        method: "POST",
        headers: { Authorization: cfg.auth, "X-Atlassian-Token": "no-check" },
        signal: AbortSignal.timeout(JIRA_TIMEOUT_MS),
        body: form,
      });
      // The issue exists either way; a failed attachment shouldn't hide its key.
      if (!att.ok) console.warn(`Jira attachment upload failed for ${key}: ${att.status}`);

      return { ref: key, url: `${cfg.baseUrl}/browse/${key}` };
    },
  };
}
