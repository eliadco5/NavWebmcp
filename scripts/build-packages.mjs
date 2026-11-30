#!/usr/bin/env node
// npm run build:packages — builds every package under packages/ that has a
// build script, each after the workspace packages it depends on
// (`npm run build --workspaces` goes in folder order, so @navwebmcp/server
// would build before @navwebmcp/untrusted, whose types it needs).
import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = "packages";
const pkgs = new Map();
for (const dir of readdirSync(ROOT)) {
  const file = path.join(ROOT, dir, "package.json");
  if (!existsSync(file)) continue;
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  pkgs.set(pkg.name, { dir: path.join(ROOT, dir), pkg });
}

const order = [];
const state = new Map(); // name -> "visiting" | "done"
function visit(name, from) {
  if (state.get(name) === "done") return;
  if (state.get(name) === "visiting") throw new Error(`dependency cycle through ${name} (from ${from})`);
  state.set(name, "visiting");
  const { pkg } = pkgs.get(name);
  for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.devDependencies })) {
    if (pkgs.has(dep)) visit(dep, name);
  }
  state.set(name, "done");
  order.push(name);
}
for (const name of [...pkgs.keys()].sort()) visit(name, "(root)");

for (const name of order) {
  const { dir, pkg } = pkgs.get(name);
  if (!pkg.scripts?.build) continue;
  console.log(`> ${name}: ${pkg.scripts.build}`);
  execSync("npm run build --silent", { cwd: dir, stdio: "inherit" });
}
