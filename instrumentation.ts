// Runs once when the server starts (Next.js instrumentation). 3.11.1: say what
// is wrong with the configuration in the log, where an operator sees it before
// anyone signs in: a missing AUTH_SECRET in production means nobody can.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { deploymentWarnings } = await import("./lib/deployment");
  for (const warning of deploymentWarnings()) console.warn(`[config] ${warning}`);
}
