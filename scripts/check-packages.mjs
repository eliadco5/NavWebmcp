#!/usr/bin/env node
// npm run check:packages — the rules every package under packages/ keeps
// (docs/plans/agent-protocol-roadmap.md, Days 9–10):
//   - it runs without this app's code: nothing in src/ imports "@/..." or reaches
//     outside the package;
//   - it ships only what it means to (`npm pack --dry-run`): package.json, README,
//     LICENSE, dist/ and src/ (or bin/, src/, schemas/ for a CLI);
//   - ESM with types, a README and a runnable example;
//   - anything that runs in the browser stays inside its gzip budget
//     ("navwebmcp": { "gzipBudgetBytes" } in its package.json).
// Run after `npm run build:packages`. Exit code 1 on any broken rule.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import path from "node:path";

const ROOT = "packages";
let failed = 0;
const fail = (pkg, why) => { failed++; console.log(`  FAIL ${pkg}: ${why}`); };
const walk = (dir) => (existsSync(dir) ? readdirSync(dir).flatMap((n) => {
  const p = path.join(dir, n);
  return statSync(p).isDirectory() ? walk(p) : [p];
}) : []);

for (const name of readdirSync(ROOT).filter((n) => existsSync(path.join(ROOT, n, "package.json"))).sort()) {
  const dir = path.join(ROOT, name);
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const isCli = Boolean(pkg.bin);
  console.log(`${pkg.name}@${pkg.version}`);

  if (pkg.type !== "module") fail(pkg.name, 'not ESM ("type": "module")');
  if (!existsSync(path.join(dir, "README.md"))) fail(pkg.name, "no README.md");
  if (!isCli) {
    if (!pkg.exports?.["."]?.types || !pkg.exports?.["."]?.import) fail(pkg.name, 'exports["."] needs "types" and "import"');
    if (!existsSync(path.join(dir, "examples", "run.mjs"))) fail(pkg.name, "no runnable example (examples/run.mjs)");
    if (!existsSync(path.join(dir, "dist", "index.js")) || !existsSync(path.join(dir, "dist", "index.d.ts"))) fail(pkg.name, "dist/ is not built");
  }
  if (pkg.private) fail(pkg.name, '"private": true would stop it being published');
  if (existsSync(path.join(dir, "tsconfig.json"))) {
    const stray = walk(path.join(dir, "src")).filter((f) => /\.(js|d\.ts|map)$/.test(f));
    if (stray.length) fail(pkg.name, `compiled output in src/ (build goes to dist/): ${stray.join(", ")}`);
  }

  // Self-contained: no app imports, nothing outside the package.
  for (const f of walk(path.join(dir, "src")).filter((f) => /\.(ts|tsx|mjs|js)$/.test(f))) {
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) {
      const spec = m[1];
      if (spec.startsWith("@/")) fail(pkg.name, `${f} imports app code (${spec})`);
      else if (spec.startsWith(".") && !path.resolve(path.dirname(f), spec).startsWith(path.resolve(dir))) fail(pkg.name, `${f} reaches outside the package (${spec})`);
      else if (!spec.startsWith(".") && !spec.startsWith("node:")) {
        const bare = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
        if (!pkg.dependencies?.[bare] && !pkg.peerDependencies?.[bare]) fail(pkg.name, `${f} imports ${bare}, which isn't a dependency or peer dependency`);
      }
    }
  }

  // What npm would publish.
  const packed = JSON.parse(execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: dir, encoding: "utf8", shell: process.platform === "win32" }))[0];
  const allowed = isCli ? /^(package\.json|README\.md|LICENSE|bin\/.+|src\/.+|schemas\/.+)$/ : /^(package\.json|README\.md|LICENSE|dist\/.+|src\/.+)$/;
  const extra = packed.files.map((f) => f.path.replace(/\\/g, "/")).filter((p) => !allowed.test(p));
  if (extra.length) fail(pkg.name, `npm pack would also ship ${extra.join(", ")}`);
  console.log(`  ${packed.files.length} files, ${(packed.size / 1024).toFixed(1)} kB packed`);

  // Browser budget: everything in dist/ that a bundler would pull in, gzipped.
  const budget = pkg.navwebmcp?.gzipBudgetBytes;
  if (pkg.navwebmcp?.runsInBrowser) {
    if (!budget) fail(pkg.name, "runs in the browser but has no gzipBudgetBytes");
    const js = walk(path.join(dir, "dist")).filter((f) => f.endsWith(".js"));
    const gz = gzipSync(Buffer.concat(js.map((f) => readFileSync(f))), { level: 9 }).length;
    console.log(`  ${gz} B gzipped (budget ${budget} B)`);
    if (budget && gz > budget) fail(pkg.name, `${gz} B gzipped is over its ${budget} B budget`);
  }
}
console.log(failed ? `\n${failed} problem(s)` : "\nevery package keeps the rules");
process.exit(failed ? 1 : 0);
