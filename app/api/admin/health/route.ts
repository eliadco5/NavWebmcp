import { NextRequest } from "next/server";
import { isDurable, retentionDays, undeliveredAuditEvents } from "@/lib/audit";
import { AUDIT_SINKS } from "@/lib/audit/sinks";
import { otlpEnabled } from "@/lib/telemetry/otlp";
import { getRedis, isRedisDown } from "@/lib/shared-state/redis";
import { requireAdmin, isResponse } from "@/lib/management/guard";
import { deploymentPosture, deploymentWarnings } from "@/lib/deployment";
import { ALL_DESCRIPTORS } from "@/lib/shared-state/registry";
import { jsonSize } from "@navwebmcp/server";

export const dynamic = "force-dynamic";

// GET /api/admin/health — is the management layer running in a SOC2-worthy
// configuration right now? The main thing to watch: `audit.durable` false
// means audit events are only in this instance's memory. 3.11.1 adds how the
// deployment is set up (`deployment`): demo mode, the keys, the payment gateway.
export async function GET(req: NextRequest) {
  const admin = await requireAdmin(req, "admin.health");
  if (isResponse(admin)) return admin;
  const configured = Boolean(process.env.REDIS_URL);
  const connected = Boolean(await getRedis().catch(() => null));
  const durable = await isDurable();
  const posture = deploymentPosture();
  const warnings: string[] = [];
  if (!configured) warnings.push("REDIS_URL is not set: audit trail, sessions and metrics are in-memory per instance.");
  else if (!connected) warnings.push("Redis is configured but unreachable: running on the in-memory fallback.");
  warnings.push(...deploymentWarnings());
  if (AUDIT_SINKS.every((s) => !s.enabled())) warnings.push("No audit export sink is configured (AUDIT_WEBHOOK_URL or OTEL_EXPORTER_OTLP_ENDPOINT): no off-platform copy of the audit trail.");
  return Response.json({
    success: true,
    data: {
      redis: { configured, connected, cooldown: isRedisDown() },
      audit: {
        durable,
        // 3.13.1 (security P10): events kept here that the durable trail doesn't have yet.
        undelivered: undeliveredAuditEvents(),
        retentionDays: retentionDays(),
        hmacKey: posture.secrets.audit === "development" ? "insecure-default" : posture.secrets.audit ?? "unkeyed",
        sinks: AUDIT_SINKS.map((s) => ({ name: s.name, enabled: s.enabled() })),
      },
      deployment: posture,
      // 3.11.4: how large each shared-state section is (every request loads them).
      sharedState: Object.fromEntries(ALL_DESCRIPTORS.map((d) => [d.key, { bytes: jsonSize(d.snapshot()) }])),
      telemetry: { otlpTraces: otlpEnabled("traces"), otlpMetrics: otlpEnabled("metrics") },
      warnings,
    },
  });
}
