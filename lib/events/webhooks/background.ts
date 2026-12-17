// Run webhook work after the response (NavWebMcp 3.4.0). Inside a request,
// Next.js's after() keeps the function alive until it finishes (Vercel's
// waitUntil); outside one (tests, scripts) the work just runs, unawaited.
import { after } from "next/server";

declare global {
  // eslint-disable-next-line no-var
  var __webhookBackground: "off" | undefined; // tests drive delivery themselves
}

export function inBackground(fn: () => Promise<unknown>): void {
  if (globalThis.__webhookBackground === "off") return;
  const run = () => fn().catch((err) => console.warn("[webhooks]", (err as Error)?.message ?? err));
  try {
    after(run);
  } catch {
    void run();
  }
}
