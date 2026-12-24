// The keys the app signs and seals with (NavWebMcp 3.11.1). Server-only in
// practice, but has no Node imports: instrumentation.ts reads it at startup.
//
// Each key comes from its own variable, else AUTH_SECRET. Outside production
// (`next dev`, the tests) a missing one falls back to a built-in development
// key, so a checkout runs with nothing set. In production it never does: the
// built-in keys are in this repository, so anything signed with them could be
// forged by whoever reads it. A missing key there is null, and every caller
// fails closed: nothing is issued, nothing is accepted.
//
// Deterministic on purpose, never random: a key picked at cold start would
// differ between instances, and a cookie minted on one would fail on another.

export type SecretKind = "auth" | "confirmation" | "webhook" | "audit";

const SOURCES: Record<SecretKind, readonly string[]> = {
  auth: ["AUTH_SECRET"],
  confirmation: ["CONFIRMATION_SECRET", "AUTH_SECRET"],
  webhook: ["EVENTS_WEBHOOK_KEY", "AUTH_SECRET"],
  audit: ["AUDIT_HMAC_KEY", "AUTH_SECRET"],
};

const DEVELOPMENT_KEYS: Record<SecretKind, string> = {
  auth: "agentbridge-demo-insecure-default-do-not-reuse",
  confirmation: "agentbridge-demo-insecure-confirmation-key",
  webhook: "agentbridge-demo-insecure-webhook-key",
  audit: "agentbridge-demo-insecure-audit-key",
};

export function isProduction(): boolean {
  return process.env.NODE_ENV === "production";
}

/** The variable a key comes from, "development" for the built-in one, or null when there is none. */
export function secretSource(kind: SecretKind): string | null {
  // An empty value counts as unset: `AUTH_SECRET=` is a mistake, not a key.
  const name = SOURCES[kind].find((n) => process.env[n]);
  if (name) return name;
  return isProduction() ? null : "development";
}

/** The key, or null in production when none is configured. */
export function secretFor(kind: SecretKind): string | null {
  const source = secretSource(kind);
  if (source === null) return null;
  return source === "development" ? DEVELOPMENT_KEYS[kind] : process.env[source]!;
}

export class MissingSecretError extends Error {
  constructor(kind: SecretKind) {
    super(`${SOURCES[kind].join(" or ")} is not set: in production the app signs nothing without it.`);
    this.name = "MissingSecretError";
  }
}

/** The key, or throw MissingSecretError. */
export function requireSecret(kind: SecretKind): string {
  const s = secretFor(kind);
  if (s === null) throw new MissingSecretError(kind);
  return s;
}

/** What an operator must fix about the keys, as messages (empty: fine). */
export function secretWarnings(): string[] {
  const out: string[] = [];
  if (!process.env.AUTH_SECRET) {
    out.push(isProduction()
      ? "AUTH_SECRET is not set: nobody can sign in, and no session, agent token, OAuth code or service token is issued or accepted."
      : "AUTH_SECRET is not set: sessions and tokens are signed with the built-in development key (never in production).");
  }
  const others: Array<[SecretKind, string]> = [
    ["confirmation", "CONFIRMATION_SECRET (or AUTH_SECRET) is not set: operations that need a confirmation, and paging cursors, are refused."],
    ["webhook", "EVENTS_WEBHOOK_KEY (or AUTH_SECRET) is not set: event webhooks can't be subscribed or delivered."],
    ["audit", "AUDIT_HMAC_KEY (or AUTH_SECRET) is not set: the audit hash chain is unkeyed, so whoever can write the store can rewrite it undetected."],
  ];
  for (const [kind, message] of others) if (secretSource(kind) === null) out.push(message);
  return out;
}
