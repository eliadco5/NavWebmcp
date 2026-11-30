// View: report. Renders any read result, and show_dashboard's panels:
//   - top-level numbers, and objects of a few numbers → figures (stat tiles);
//   - an object of many numbers (revenue by category) → a bar chart + a table;
//   - a list of records → a table, plus a bar chart of its main number by its label;
//   - text → a key/value list.
// One series per chart, so one colour and no legend (the panel title names it);
// every chart has its table, a hover tooltip per bar, and a label on the largest.
"use strict";

const state = { loading: true, result: null, refreshing: false };
let toolName = null;

const NUMBER_HINTS = [/revenue/i, /total/i, /amount/i, /covers/i, /count/i, /net/i];
const LABEL_KEYS = ["date", "name", "title", "label", "tableId", "id", "day", "category", "method", "status"];
const MAX_ROWS = 50;
const MAX_BARS = 20;

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const isRecordOfNumbers = (v) => v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0 && Object.values(v).every(isNum);
const isListOfRecords = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => x && typeof x === "object" && !Array.isArray(x));

function humanize(key) {
  return String(key).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase());
}

function fmt(v) {
  if (isNum(v)) return formatNumber(v, { maximumFractionDigits: Number.isInteger(v) ? 0 : 2 });
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (v === null || v === undefined) return "—";
  if (typeof v === "object" && !isUntrusted(v)) return JSON.stringify(v);
  return text(v);
}

// ── Figures ──────────────────────────────────────────────────────────────────
function figures(entries) {
  return el("div", { class: "grid" }, entries.map(([k, v]) =>
    el("div", { class: "card stat" }, el("div", { class: "v" }, fmt(v)), el("div", { class: "k" }, humanize(k)))));
}

// ── Bar chart (horizontal): label on the left, bar from a zero baseline ──────
function barChart(rows, title) {
  const data = rows.slice(0, MAX_BARS);
  const max = Math.max(0, ...data.map((d) => d.value));
  const min = Math.min(0, ...data.map((d) => d.value));
  const labelW = 120, valueW = 64, barH = 18, gap = 6, width = 560;
  const plotW = width - labelW - valueW;
  const x = (v) => labelW + ((v - min) / ((max - min) || 1)) * plotW;
  const height = data.length * (barH + gap) + 4;
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `${title}: bar chart of ${data.length} values; the table below has them all`);
  const add = (tag, attrs, content) => {
    const n = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    if (content !== undefined) n.textContent = content;
    svg.append(n);
    return n;
  };
  add("line", { class: "gridline", x1: x(0), x2: x(0), y1: 0, y2: height });
  const top = data.reduce((best, d, i) => (Math.abs(d.value) > Math.abs(data[best].value) ? i : best), 0);
  const tip = el("div", { class: "tip", hidden: true });
  data.forEach((d, i) => {
    const y = i * (barH + gap) + 2;
    const x0 = x(Math.min(0, d.value)), x1 = x(Math.max(0, d.value));
    const w = Math.max(1, x1 - x0);
    add("text", { class: "axis", x: labelW - 8, y: y + barH / 2 + 4, "text-anchor": "end" }, truncate(d.label, 18));
    // Rounded only at the data end (4px), square on the baseline.
    const r = Math.min(4, w / 2);
    const right = d.value >= 0;
    const path = right
      ? `M${x0},${y} H${x0 + w - r} Q${x0 + w},${y} ${x0 + w},${y + r} V${y + barH - r} Q${x0 + w},${y + barH} ${x0 + w - r},${y + barH} H${x0} Z`
      : `M${x1},${y} H${x0 + r} Q${x0},${y} ${x0},${y + r} V${y + barH - r} Q${x0},${y + barH} ${x0 + r},${y + barH} H${x1} Z`;
    const bar = add("path", { class: "bar", d: path });
    // The value of the largest bar, past its end; for a negative bar, just
    // right of the baseline, so it never runs into the row labels.
    if (i === top) add("text", { class: "label", x: right ? x0 + w + 6 : x(0) + 6, y: y + barH / 2 + 4, "text-anchor": "start" }, fmt(d.value));
    // Hit target: the whole row, wider than the bar.
    const hit = add("rect", { class: "hit", x: 0, y: y - gap / 2, width, height: barH + gap });
    hit.addEventListener("mouseenter", () => {
      bar.classList.add("hover");
      tip.textContent = `${d.label}: ${fmt(d.value)}`;
      tip.hidden = false;
      tip.style.left = `${((x0 + w / 2) / width) * 100}%`;
      tip.style.top = `${(y / height) * 100}%`;
    });
    hit.addEventListener("mouseleave", () => { bar.classList.remove("hover"); tip.hidden = true; });
  });
  const more = rows.length > data.length ? el("p", { class: "muted" }, `First ${data.length} of ${rows.length} shown; the table has all of them.`) : null;
  return el("div", { class: "chart" }, svg, tip, more);
}

function truncate(s, n) {
  s = String(s);
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

// ── Tables ───────────────────────────────────────────────────────────────────
function table(rows, columns) {
  const cols = columns || [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((c) => !rows.every((r) => r[c] && typeof r[c] === "object" && !isUntrusted(r[c])));
  return el("div", { class: "table-wrap" }, el("table", null,
    el("thead", null, el("tr", null, cols.map((c) => el("th", { class: rows.some((r) => isNum(r[c])) ? "num" : null, scope: "col" }, humanize(c))))),
    el("tbody", null, rows.slice(0, MAX_ROWS).map((r) => el("tr", null, cols.map((c) =>
      el("td", { class: [isNum(r[c]) ? "num" : "", isUntrusted(r[c]) ? "untrusted" : ""].join(" ").trim() || null }, fmt(r[c])))))),
  ), rows.length > MAX_ROWS ? el("p", { class: "muted" }, `First ${MAX_ROWS} of ${rows.length} rows.`) : null);
}

function asTable(node) {
  return el("details", null, el("summary", null, "Show as a table"), node);
}

function mainNumber(rows) {
  const numeric = Object.keys(rows[0]).filter((k) => rows.every((r) => isNum(r[k]) || r[k] === null));
  if (numeric.length === 0) return undefined;
  for (const hint of NUMBER_HINTS) { const k = numeric.find((n) => hint.test(n)); if (k) return k; }
  return numeric[0];
}

function labelOf(rows) {
  return LABEL_KEYS.find((k) => rows.every((r) => typeof r[k] === "string")) || Object.keys(rows[0]).find((k) => rows.every((r) => typeof r[k] === "string"));
}

// ── One result ───────────────────────────────────────────────────────────────
function renderData(data) {
  if (data === null || typeof data !== "object") return [el("p", null, fmt(data))];
  const out = [];
  const entries = Object.entries(data);
  const nums = entries.filter(([, v]) => isNum(v));
  if (nums.length) out.push(figures(nums));
  const texts = entries.filter(([k, v]) => (typeof v === "string" || typeof v === "boolean" || isUntrusted(v)) && k !== "message");
  if (texts.length) out.push(el("dl", { class: "kv", style: "margin-top:10px" }, texts.flatMap(([k, v]) => [el("dt", null, humanize(k)), el("dd", { class: isUntrusted(v) ? "untrusted" : null }, fmt(v))])));
  for (const [k, v] of entries) {
    if (isRecordOfNumbers(v)) {
      const kv = Object.entries(v);
      if (kv.length <= 4 && !/^by/i.test(k)) { out.push(el("h2", { style: "margin-top:14px" }, humanize(k)), figures(kv)); continue; }
      const rows = kv.map(([label, value]) => ({ label: humanize(label), value })).sort((a, b) => b.value - a.value);
      out.push(el("h2", { style: "margin-top:14px" }, humanize(k)), barChart(rows, humanize(k)), asTable(table(rows.map((r) => ({ [humanize(k)]: r.label, value: r.value })))));
    } else if (isListOfRecords(v)) {
      const num = mainNumber(v);
      const label = labelOf(v);
      out.push(el("h2", { style: "margin-top:14px" }, humanize(k), el("span", { class: "muted", style: "font-weight:400" }, ` · ${v.length}`)));
      if (num && label && v.length > 1) {
        out.push(el("p", { class: "sub" }, `${humanize(num)} by ${humanize(label).toLowerCase()}`));
        out.push(barChart(v.map((r) => ({ label: text(r[label]), value: r[num] ?? 0 })), `${humanize(num)} by ${humanize(label)}`));
        out.push(asTable(table(v)));
      } else {
        out.push(table(v));
      }
    } else if (Array.isArray(v) && v.length === 0) {
      out.push(el("h2", { style: "margin-top:14px" }, humanize(k)), el("p", { class: "muted" }, "None."));
    }
  }
  if (typeof data.message === "string") out.push(el("p", { class: "muted" }, data.message));
  return out.length ? out : [el("p", { class: "muted" }, "Nothing to show.")];
}

function render() {
  if (state.loading) return mount(el("h1", null, "Report"), el("p", { class: "muted" }, "Loading…"));
  const r = state.result;
  const refresh = toolName ? el("button", { type: "button", disabled: state.refreshing, onclick: refreshNow }, state.refreshing ? "Refreshing…" : "Refresh") : null;
  if (!r.success) return mount(el("h1", null, "Report"), errorNote(r.error), refresh);
  const d = r.data || {};
  if (Array.isArray(d.panels)) {
    return mount(
      el("div", { class: "row", style: "justify-content:space-between" },
        el("div", null, el("h1", null, text(d.title) || "Dashboard"),
          el("p", { class: "sub" }, d.generatedAt ? `As of ${new Date(d.generatedAt).toLocaleString(App.locale)}` : "")),
        refresh),
      ...d.panels.map((p) => el("section", { class: "panel card" },
        el("h2", null, text(p.title) || p.name),
        ...(p.success ? renderData(p.data) : [errorNote(p.error)]))));
  }
  const title = toolTitle || "Report";
  mount(el("div", { class: "row", style: "justify-content:space-between" }, el("h1", null, title), refresh), el("div", { style: "margin-top:8px" }, ...renderData(d)));
}

let toolTitle = null;

async function refreshNow() {
  state.refreshing = true; render();
  state.result = await App.call(toolName, App.input || {});
  state.refreshing = false; render();
}

App.start({
  name: "navwebmcp-report",
  onResult: (r) => { state.loading = false; state.result = r; render(); },
  onCancel: () => { state.loading = false; state.result = { success: false, error: { code: "CANCELLED", message: "The call was cancelled." } }; render(); },
}).then((init) => {
  const tool = init && init.hostContext && init.hostContext.toolInfo && init.hostContext.toolInfo.tool;
  if (tool) { toolName = tool.name; toolTitle = tool.title || humanize(tool.name); }
  if (!state.loading) render();
});
render();
