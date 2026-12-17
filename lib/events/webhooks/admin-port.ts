// The admin view's port (NavWebMcp 3.4.0). Client-safe: the operation registry
// is bundled into the browser, and the store is server-only, so the operation
// reaches it through here. lib/events/webhooks/install.ts fills it on the server.
import type { SubscriptionView } from "./store";

type Lister = () => Promise<SubscriptionView[]>;
declare global {
  // eslint-disable-next-line no-var
  var __webhookAdmin: Lister | undefined;
}

export function installWebhookAdmin(list: Lister): void {
  globalThis.__webhookAdmin = list;
}

export function webhookAdmin(): Lister | undefined {
  return globalThis.__webhookAdmin;
}
