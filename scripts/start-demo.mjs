#!/usr/bin/env node
// `npm run start:demo [-- -p 3201]`: the production build, as a local demo.
//
// Since 3.11.1 `next start` (NODE_ENV=production) has no demo accounts unless
// DEMO_MODE says so, and signs nothing without AUTH_SECRET. The e2e, stress and
// bench scripts sign in as alice, bob and carol, so they run against this:
// DEMO_MODE=on and, unless you set one, a local-only AUTH_SECRET. Never use
// this for a deployment; set the variables there yourself.
import { spawn } from "node:child_process";
import crypto from "node:crypto";

const env = {
  ...process.env,
  DEMO_MODE: process.env.DEMO_MODE || "on",
  // Random per run unless given: two instances on one Redis need the same one,
  // so pass AUTH_SECRET for those (docs/development.md).
  AUTH_SECRET: process.env.AUTH_SECRET || `local-demo-${crypto.randomBytes(18).toString("base64url")}`,
  // 3.11.4: the e2e and stress scripts book far more tables as alice than one
  // guest may hold (MAX_ACTIVE_RESERVATIONS, default 10). Set it to test the limit.
  MAX_ACTIVE_RESERVATIONS: process.env.MAX_ACTIVE_RESERVATIONS || "1000",
  // ...and connect far more agents as alice than one person may hold.
  MAX_AGENT_CLIENTS_PER_USER: process.env.MAX_AGENT_CLIENTS_PER_USER || "1000",
  MAX_AGENT_CLIENTS_PER_HOUR: process.env.MAX_AGENT_CLIENTS_PER_HOUR || "1000",
};

const child = spawn("npx", ["next", "start", ...process.argv.slice(2)], { env, stdio: "inherit", shell: process.platform === "win32" });
child.on("exit", (code) => process.exit(code ?? 0));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
