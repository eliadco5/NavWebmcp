// Server-only: installs the webhook admin view behind its client-safe port.
import { EVENT_TYPES } from "../types";
import { installWebhookAdmin } from "./admin-port";
import { listSubscriptions } from "./store";

installWebhookAdmin(() => listSubscriptions(EVENT_TYPES.map((t) => t.name)));
