#!/usr/bin/env node
// npm run gen:apps — build the MCP Apps views (NavWebMcp 3.2.0) and regenerate
// lib/apps/views.generated.ts, their HTML, served as ui:// resources.
//
// Each view is React on the official Apps SDK (@modelcontextprotocol/ext-apps),
// with the site's own components and tokens (app/base.css), run on Preact
// compat (same API, a fraction of react-dom's size). Vite builds each
// into ONE self-contained document (vite-plugin-singlefile): scripts and styles
// inlined, nothing loaded from outside the host's sandbox, so no `csp` domains.
//
// lib/apps/views.manifest.json records every source file a view was built
// from, with a hash, and each view's size. `--check` re-hashes those files
// (fast, no build) and exits 1 on drift; tests/unit/apps.test.ts runs it.
// Sizes are held to BUDGET_BYTES each.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const ROOT = process.cwd();
const OUT = "lib/apps/views.generated.ts";
const MANIFEST = "lib/apps/views.manifest.json";
const TMP = "node_modules/.cache/navwebmcp-apps";
/** Per view, minified, before gzip. Raise it on purpose, in review, never to make a build pass. */
const BUDGET_BYTES = 300_000;
const VIEWS = { availability: "Book a table", reservations: "Reservations", report: "Report", confirm: "Approve" };
/** Packages bundled into the views: a new version is drift too. */
const PACKAGES = ["preact", "@modelcontextprotocol/ext-apps", "@modelcontextprotocol/client", "@modelcontextprotocol/core", "zod"];

const req = createRequire(path.join(ROOT, "package.json"));
const normalise = (s) => s.split(String.fromCharCode(13)).join("");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const versions = () => Object.fromEntries(PACKAGES.map((p) => {
  try { return [p, JSON.parse(readFileSync(req.resolve(`${p}/package.json`), "utf8")).version]; }
  catch { return [p, JSON.parse(readFileSync(path.join(ROOT, "node_modules", p, "package.json"), "utf8")).version]; }
}));
const sourcesHash = (files, vers) => sha(JSON.stringify({ vers, files: files.map((f) => [f, sha(normalise(readFileSync(f, "utf8")))]) }));

if (process.argv.includes("--check")) {
  if (!existsSync(MANIFEST) || !existsSync(OUT)) { console.log(`${OUT} is missing: run npm run gen:apps`); process.exit(1); }
  const m = JSON.parse(readFileSync(MANIFEST, "utf8"));
  const missing = m.files.filter((f) => !existsSync(f));
  const vers = versions();
  const same = missing.length === 0 && sourcesHash(m.files, vers) === m.hash && Object.keys(VIEWS).every((v) => m.views[v]);
  console.log(same ? `${OUT} is up to date` : `${OUT} is out of date (${missing.length ? `missing ${missing.join(", ")}` : "a source or package changed"}): run npm run gen:apps`);
  process.exit(same ? 0 : 1);
}

const { build } = await import("vite");
const react = (await import("@vitejs/plugin-react")).default;
const { viteSingleFile } = await import("vite-plugin-singlefile");

const html = {};
const files = new Set();
const sizes = {};
rmSync(TMP, { recursive: true, force: true });
// `--only=a,b`: build just these and print their sizes; writes nothing.
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7).split(",");
for (const [name, title] of Object.entries(VIEWS).filter(([n]) => !only || only.includes(n))) {
  const dir = path.join(TMP, name);
  mkdirSync(dir, { recursive: true });
  const entry = path.join(dir, "index.html");
  writeFileSync(entry, [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title>`,
    "</head>",
    "<body>",
    '<div id="app"></div>',
    `<script type="module" src="/lib/apps/views/${name}.tsx"></script>`,
    "</body>",
    "</html>",
    "",
  ].join("\n"));
  // Every module in the bundle, read before the single-file plugin inlines the chunks away.
  const collect = {
    name: "navwebmcp-collect-sources",
    generateBundle(_opts, bundle) {
      for (const o of Object.values(bundle)) for (const id of o.moduleIds ?? Object.keys(o.modules ?? {})) {
        if (id.startsWith("\0")) continue;
        let f = path.relative(ROOT, id.split("?")[0]).split(path.sep).join("/");
        // A workspace package's build output stands for its source (dist isn't committed).
        const src = f.replace(/^(packages\/[^/]+)\/dist\/(.+)\.js$/, "$1/src/$2.ts");
        if (src !== f && existsSync(src)) f = src;
        if (!f.startsWith("..") && !f.startsWith("node_modules/") && existsSync(f)) files.add(f);
      }
    },
  };
  const out = await build({
    root: ROOT,
    configFile: false,
    logLevel: "warn",
    mode: "production",
    plugins: [react(), collect, viteSingleFile({ removeViteModuleLoader: true })],
    resolve: { alias: [
      // Preact compat in place of React: the same components and hooks at a
      // fraction of react-dom's size (the SDK itself is most of what's left).
      { find: /^react-dom\/client$/, replacement: "preact/compat/client" },
      { find: /^react-dom$/, replacement: "preact/compat" },
      { find: /^react\/jsx-runtime$/, replacement: "preact/jsx-runtime" },
      { find: /^react\/jsx-dev-runtime$/, replacement: "preact/jsx-dev-runtime" },
      { find: /^react$/, replacement: "preact/compat" },
      { find: /^@\//, replacement: `${ROOT.split(path.sep).join("/")}/` },
    ] },
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: {
      outDir: path.join(dir, "dist"),
      emptyOutDir: true,
      write: false,
      minify: true,
      reportCompressedSize: false,
      rollupOptions: { input: entry },
    },
  });
  const outputs = (Array.isArray(out) ? out : [out]).flatMap((o) => o.output);
  const doc = outputs.find((o) => o.type === "asset" && o.fileName.endsWith(".html"));
  if (!doc) throw new Error(`[gen-apps] ${name}: no HTML in the build output`);
  const text = normalise(typeof doc.source === "string" ? doc.source : Buffer.from(doc.source).toString("utf8"));
  if (/<script[^>]+src=|<link[^>]+href=/i.test(text)) throw new Error(`[gen-apps] ${name}: the document still loads a file; it must be self-contained`);
  if (text.length > BUDGET_BYTES) throw new Error(`[gen-apps] ${name}: ${text.length} bytes, over the ${BUDGET_BYTES}-byte budget`);
  html[name] = text;
  sizes[name] = text.length;
}
rmSync(TMP, { recursive: true, force: true });
if (only) {
  console.log(Object.entries(sizes).map(([n, b]) => `${n}: ${b} bytes (${Math.round(b / 1024)} kB)`).join(", "));
  process.exit(0);
}

const sorted = [...files].sort();
const vers = versions();
writeFileSync(MANIFEST, JSON.stringify({ hash: sourcesHash(sorted, vers), budgetBytes: BUDGET_BYTES, views: sizes, packages: vers, files: sorted }, null, 2) + "\n");
writeFileSync(OUT,
  "// Generated by scripts/gen-apps.mjs from lib/apps/views/. Don't edit: run `npm run gen:apps`.\n" +
  "/* eslint-disable */\n" +
  `export const VIEW_HTML = ${JSON.stringify(html)} as const;\n`);
console.log(`wrote ${OUT}: ${Object.entries(sizes).map(([n, b]) => `${n} ${Math.round(b / 1024)} kB`).join(", ")}`);
