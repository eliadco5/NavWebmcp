#!/usr/bin/env node
// npm run gen:examples — regenerate lib/operations/examples.json, the example
// call describe_tool returns with `examples: true` (NavWebMcp 2.8.0).
//
// It runs the output-contract test with GEN_EXAMPLES=1: each operation's first
// contract case is a real call against the seed data, already checked against
// the operation's schemas, and that call and its data become the example.
// Run it after adding an operation or changing a schema; tests/unit/discovery.test.ts
// fails when an operation has no example or an example no longer validates.
import { spawnSync } from "node:child_process";

const r = spawnSync("npx", ["vitest", "run", "tests/unit/output-contract.test.ts", "--maxWorkers=1"], {
  stdio: "inherit",
  env: { ...process.env, GEN_EXAMPLES: "1" },
  shell: process.platform === "win32",
});
process.exit(r.status ?? 1);
