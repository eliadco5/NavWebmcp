// View: report. Renders any read result by its shape, and show_dashboard's panels:
//   - top-level numbers, and objects of a few numbers → figures (stat tiles);
//   - an object of many numbers (revenue by category) → a bar chart + a table;
//   - a list of records → a table, plus a bar chart of its main number by its label;
//   - text → a key/value list.
// One series per chart, so one colour and no legend (the heading names it);
// every chart has its table, a hover tooltip per bar, and a label on the largest.
import { useState, type ReactNode } from "react";
import { ErrorNote, FullscreenButton, Header, SiteLink, Skeleton, formatDateTime, formatNumber, humanize, mount, text, useView, type CallResult } from "./shared";

type Panel = { name: string; title?: string; success: boolean; data?: unknown; error?: { code: string; message: string } };
type Dashboard = { title?: string; generatedAt?: string; panels?: Panel[] };
type In = { title?: string; panels?: { name?: string; title?: string }[] } & Record<string, unknown>;

const NUMBER_HINTS = [/revenue/i, /total/i, /amount/i, /covers/i, /count/i, /net/i];
const LABEL_KEYS = ["date", "name", "title", "label", "tableId", "id", "day", "category", "method", "status"];
const MAX_ROWS = 50;
const MAX_BARS = 20;

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isUntrusted = (v: unknown) => !!v && typeof v === "object" && typeof (v as { untrusted?: unknown }).untrusted === "string" && Object.keys(v).length === 1;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v) && !isUntrusted(v);
const isRecordOfNumbers = (v: unknown): v is Record<string, number> => isObj(v) && Object.keys(v).length > 0 && Object.values(v).every(isNum);
const isListOfRecords = (v: unknown): v is Record<string, unknown>[] => Array.isArray(v) && v.length > 0 && v.every(isObj);

function fmt(v: unknown): string {
  if (isNum(v)) return formatNumber(v, { maximumFractionDigits: Number.isInteger(v) ? 0 : 2 });
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (v === null || v === undefined) return "—";
  if (isObj(v) || Array.isArray(v)) return JSON.stringify(v);
  return text(v);
}

function Figures({ entries }: { entries: [string, unknown][] }) {
  return <div className="grid">{entries.map(([k, v]) => <div key={k} className="stat"><div className="v">{fmt(v)}</div><div className="k">{humanize(k)}</div></div>)}</div>;
}

const truncate = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Horizontal bars from a zero baseline; label on the left. */
function BarChart({ rows, title }: { rows: { label: string; value: number }[]; title: string }) {
  const [hover, setHover] = useState<number>();
  const data = rows.slice(0, MAX_BARS);
  const max = Math.max(0, ...data.map((d) => d.value));
  const min = Math.min(0, ...data.map((d) => d.value));
  const labelW = 120, valueW = 64, barH = 18, gap = 6, width = 560;
  const plotW = width - labelW - valueW;
  const x = (v: number) => labelW + ((v - min) / ((max - min) || 1)) * plotW;
  const height = data.length * (barH + gap) + 4;
  const top = data.reduce((best, d, i) => (Math.abs(d.value) > Math.abs(data[best].value) ? i : best), 0);
  const h = hover !== undefined ? data[hover] : undefined;
  return (
    <div className="chart">
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${title}: bar chart of ${data.length} values; the table below has them all`}>
        <line className="gridline" x1={x(0)} x2={x(0)} y1={0} y2={height} />
        {data.map((d, i) => {
          const y = i * (barH + gap) + 2;
          const x0 = x(Math.min(0, d.value)), x1 = x(Math.max(0, d.value));
          const w = Math.max(1, x1 - x0);
          const r = Math.min(4, w / 2);
          const right = d.value >= 0;
          // Rounded only at the data end (4px), square on the baseline.
          const path = right
            ? `M${x0},${y} H${x0 + w - r} Q${x0 + w},${y} ${x0 + w},${y + r} V${y + barH - r} Q${x0 + w},${y + barH} ${x0 + w - r},${y + barH} H${x0} Z`
            : `M${x1},${y} H${x0 + r} Q${x0},${y} ${x0},${y + r} V${y + barH - r} Q${x0},${y + barH} ${x0 + r},${y + barH} H${x1} Z`;
          return (
            <g key={i}>
              <text className="axis" x={labelW - 8} y={y + barH / 2 + 4} textAnchor="end">{truncate(d.label, 18)}</text>
              <path className={`bar${hover === i ? " hover" : ""}`} d={path} />
              {i === top && <text className="label" x={right ? x0 + w + 6 : x(0) + 6} y={y + barH / 2 + 4}>{fmt(d.value)}</text>}
              <rect className="hit" x={0} y={y - gap / 2} width={width} height={barH + gap} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(undefined)} />
            </g>
          );
        })}
      </svg>
      {h && hover !== undefined && (
        <div className="tip" style={{ left: `${((x(Math.min(0, h.value)) + Math.abs(x(h.value) - x(0)) / 2) / width) * 100}%`, top: `${((hover * (barH + gap)) / height) * 100}%` }}>
          {h.label}: {fmt(h.value)}
        </div>
      )}
      {rows.length > data.length && <p className="muted">First {data.length} of {rows.length} shown; the table has all of them.</p>}
    </div>
  );
}

function Table({ rows }: { rows: Record<string, unknown>[] }) {
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))].filter((c) => !rows.every((r) => isObj(r[c]) || Array.isArray(r[c])));
  return (
    <div className="table-wrap">
      <table>
        <thead><tr>{cols.map((c) => <th key={c} scope="col" className={rows.some((r) => isNum(r[c])) ? "num" : undefined}>{humanize(c)}</th>)}</tr></thead>
        <tbody>{rows.slice(0, MAX_ROWS).map((r, i) => <tr key={i}>{cols.map((c) => <td key={c} className={isNum(r[c]) ? "num" : undefined}>{fmt(r[c])}</td>)}</tr>)}</tbody>
      </table>
      {rows.length > MAX_ROWS && <p className="muted">First {MAX_ROWS} of {rows.length} rows.</p>}
    </div>
  );
}

const AsTable = ({ children }: { children: ReactNode }) => <details><summary>Show as a table</summary>{children}</details>;

function mainNumber(rows: Record<string, unknown>[]) {
  const numeric = Object.keys(rows[0]).filter((k) => rows.every((r) => isNum(r[k]) || r[k] === null));
  for (const hint of NUMBER_HINTS) { const k = numeric.find((n) => hint.test(n)); if (k) return k; }
  return numeric[0];
}
const labelOf = (rows: Record<string, unknown>[]) =>
  LABEL_KEYS.find((k) => rows.every((r) => typeof r[k] === "string")) ?? Object.keys(rows[0]).find((k) => rows.every((r) => typeof r[k] === "string" || isUntrusted(r[k])));

function Data({ data }: { data: unknown }) {
  if (!isObj(data)) return <p>{fmt(data)}</p>;
  const entries = Object.entries(data);
  const nums = entries.filter(([, v]) => isNum(v));
  const texts = entries.filter(([k, v]) => (typeof v === "string" || typeof v === "boolean" || isUntrusted(v)) && k !== "message");
  const out: ReactNode[] = [];
  if (nums.length) out.push(<Figures key="nums" entries={nums} />);
  if (texts.length) out.push(<dl key="texts" className="kv" style={{ marginTop: 10 }}>{texts.flatMap(([k, v]) => [<dt key={`k${k}`}>{humanize(k)}</dt>, <dd key={`v${k}`}>{fmt(v)}</dd>])}</dl>);
  for (const [k, v] of entries) {
    if (isRecordOfNumbers(v)) {
      const kv = Object.entries(v);
      if (kv.length <= 4 && !/^by/i.test(k)) { out.push(<div key={k} style={{ marginTop: 14 }}><h2>{humanize(k)}</h2><Figures entries={kv} /></div>); continue; }
      const rows = kv.map(([label, value]) => ({ label: humanize(label), value })).sort((a, b) => b.value - a.value);
      out.push(<div key={k} style={{ marginTop: 14 }}><h2>{humanize(k)}</h2><BarChart rows={rows} title={humanize(k)} /><AsTable><Table rows={rows.map((r) => ({ [humanize(k)]: r.label, value: r.value }))} /></AsTable></div>);
    } else if (isListOfRecords(v)) {
      const num = mainNumber(v), label = labelOf(v);
      out.push(
        <div key={k} style={{ marginTop: 14 }}>
          <h2>{humanize(k)} <span className="muted" style={{ fontWeight: 400 }}>· {v.length}</span></h2>
          {num && label && v.length > 1 ? (
            <>
              <p className="sub">{humanize(num)} by {humanize(label).toLowerCase()}</p>
              <BarChart rows={v.map((r) => ({ label: text(r[label]), value: (r[num] as number | null) ?? 0 }))} title={`${humanize(num)} by ${humanize(label)}`} />
              <AsTable><Table rows={v} /></AsTable>
            </>
          ) : <Table rows={v} />}
        </div>,
      );
    } else if (Array.isArray(v) && v.length === 0) {
      out.push(<div key={k} style={{ marginTop: 14 }}><h2>{humanize(k)}</h2><p className="muted">None.</p></div>);
    }
  }
  if (typeof data.message === "string") out.push(<p key="msg" className="muted" style={{ marginTop: 10 }}>{data.message}</p>);
  return <>{out.length ? out : <p className="muted">Nothing to show.</p>}</>;
}

function ReportView() {
  const view = useView<In, Dashboard & Record<string, unknown>>("report");
  const [fresh, setFresh] = useState<CallResult<Dashboard & Record<string, unknown>>>();
  const [refreshing, setRefreshing] = useState(false);
  const r = fresh ?? view.result;
  const toolName = view.tool?.name;

  async function refresh() {
    if (!toolName) return;
    setRefreshing(true);
    setFresh(await view.call(toolName, view.input ?? {}));
    setRefreshing(false);
  }
  const actions = (
    <>
      {toolName && r && <button type="button" className="btn-quiet" disabled={refreshing} onClick={() => void refresh()}>{refreshing ? "Refreshing…" : "Refresh"}</button>}
      <SiteLink view={view} />
      <FullscreenButton view={view} />
    </>
  );

  if (!r) {
    // While the model is still writing the call: its title and panels, as they arrive.
    const p = view.input ?? view.partial;
    const panels = (p?.panels ?? []).filter((x) => x?.name || x?.title);
    return (
      <>
        <Header title={p?.title ? String(p.title) : view.tool?.title ?? "Report"} sub="Loading…">{actions}</Header>
        {panels.length > 0
          ? panels.map((x, i) => <section key={i} className="panel view-card"><h2>{x.title ?? x.name}</h2><Skeleton rows={2} /></section>)
          : <Skeleton />}
      </>
    );
  }
  if (!r.success) return <><Header title={view.tool?.title ?? "Report"}>{actions}</Header><ErrorNote error={r.error} /></>;
  const d = r.data;
  if (Array.isArray(d.panels)) {
    return (
      <>
        <Header title={text(d.title) || "Dashboard"} sub={d.generatedAt ? `As of ${formatDateTime(d.generatedAt)}` : undefined}>{actions}</Header>
        {d.panels.map((p, i) => (
          <section key={i} className="panel view-card">
            <h2>{text(p.title) || p.name}</h2>
            {p.success ? <Data data={p.data} /> : <ErrorNote error={p.error} />}
          </section>
        ))}
      </>
    );
  }
  return <><Header title={view.tool?.title ?? humanize(toolName ?? "Report")}>{actions}</Header><Data data={d} /></>;
}

mount(<ReportView />);
