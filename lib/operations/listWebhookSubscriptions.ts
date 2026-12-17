import { z } from "zod";
import { defineOperation, fail, ok } from "@navwebmcp/server";
import { webhookAdmin } from "@/lib/events/webhooks/admin-port";
import { Id, ShortText } from "./schemas";

const WebhookOut = () => z.object({
  id: ShortText(40).describe("The subscription id (X-MCP-Subscription-Id on every delivery)"),
  name: ShortText(128).describe("Event type"),
  arguments: z.record(z.string(), z.unknown()),
  url: ShortText(2048).describe("Callback URL, without query or fragment"),
  userId: Id(),
  clientId: ShortText(256).describe("The agent client that last subscribed or refreshed"),
  createdAt: z.string(),
  refreshBefore: z.string().describe("When it expires unless refreshed"),
  pending: z.number().int().describe("Events waiting for a successful delivery"),
  status: z.object({
    active: z.boolean(),
    lastDeliveryAt: z.string().optional(),
    lastError: z.enum(["connection_refused", "timeout", "tls_error", "http_4xx", "http_5xx", "challenge_failed"]).nullable(),
    failedSince: z.string().optional(),
  }),
});

/** 3.4.0: who receives events by webhook, and how delivery is going. */
export const listWebhookSubscriptions = defineOperation({
  name: "listWebhookSubscriptions",
  list: { key: "subscriptions", id: "id" },
  title: "List Webhook Subscriptions",
  description:
    "MCP Events webhook subscriptions: the event type and arguments, where they are delivered, who subscribed, " +
    "when they expire, and delivery health (last delivery, last error, events still pending). Admin only.",
  permission: "read",
  roles: ["admin"],
  module: "admin.access",
  tags: ["webhooks", "events", "subscriptions", "agents", "delivery"],
  inputSchema: {
    userId: Id().optional().describe("Only this user's"),
    failingOnly: z.boolean().optional().describe("Only those whose last delivery failed"),
  },
  outputSchema: { count: z.number().int(), subscriptions: z.array(WebhookOut()) },
  audit: { target: () => null },
  async handler({ userId, failingOnly }) {
    const list = webhookAdmin();
    if (!list) return fail("HANDLER_ERROR", "Webhook subscriptions aren't available on this surface.");
    const subscriptions = (await list()).filter((s) => (!userId || s.userId === userId) && (!failingOnly || s.status.lastError !== null));
    return ok({ count: subscriptions.length, subscriptions });
  },
});
