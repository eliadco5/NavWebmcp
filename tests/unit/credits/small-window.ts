// The credit mechanism tests run against a small agent window (the defaults
// before they were raised for real agent sessions: 16 / 2 / 64, 2 credits/s,
// 3 s long calls), so a burst, a halving or a lock-out takes a few calls to
// show. Import this first. The shipped defaults are pinned in ledger.test.ts.
const SMALL: Record<string, string> = {
  CREDITS_AGENT_INITIAL_WINDOW: '16',
  CREDITS_AGENT_MIN_WINDOW: '2',
  CREDITS_AGENT_MAX_WINDOW: '64',
  CREDITS_AGENT_REFILL_PER_SEC: '2',
  CREDITS_AGENT_LONG_CALL_MS: '3000',
}
for (const [k, v] of Object.entries(SMALL)) process.env[k] = v

/** Put a pinned value back after a test changed or deleted it. */
export function restoreSmallWindow(): void {
  for (const [k, v] of Object.entries(SMALL)) process.env[k] = v
}
