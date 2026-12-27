import { beforeEach, vi } from "vitest";

const SINGLETON_KEYS = [
  "__bookingStore",
  "__auditLog",
  "__loadedToolsStore",
  "__appsHostStore",
  "__crmGuests",
  "__crmPreferences",
  "__crmLoyalty",
  "__crmCommunications",
  "__tasksStore",
  "__tasksSeq",
  "__frontofficeStore",
  "__financePayments",
  "__financeAdjustments",
  "__housekeepingTableStatus",
  "__housekeepingScheduleItems",
  "__housekeepingInspections",
  "__bugReports",
  "__bugAttachments",
  "__featureIntroSeen",
  "__uiRelay",
  "__uiRelayPort",
  "__uiComponentRegistry",
  "__mgmtRecords",
  "__mgmtTouched",
  "__mgmtSoftware",
  "__auditStore",
  "__auditPending",
  "__auditSeen",
  "__auditSuppressed",
  "__auditRecorder",
  "__metrics",
  "__telemetryObserver",
  "__creditsPort",
  "__creditLedgers",
  "__creditsHeld",
  "__creditsInFlight",
  "__loginAttempts",
  "__creditsGate",
  "__creditsLag",
  "__creditsRates",
  "__idempotencyMem",
  "__idempotencyPort",
  "__eventsPort",
  "__eventsMem",
  "__eventsLastPos",
  "__callLimitPort",
  "__callLimitMem",
  "__oidcFetch",
  "__oidcConfig",
  "__idpPlatformCache",
  "__oneUse",
  "__cimdFetch",
  "__cimdCache",
  "__emaJwks",
  "__emaJwksUri",
  "__rateLimits",
  // 3.13.2 (scan 2026-12-25)
  "__mgmtStrictOk",
  "__mgmtStrictSeen",
  "__mgmtStrictReadAt",
  "__webhookPassFailures",
  "__clientReservations",
  "__dcrClients",
  "__bugReportsLocalOnly",
  "__sharedLocks",
] as const;

// 3.11.4: most tests book fixed dates (some now in the past) and many tables
// for one user. The booking window and the per-customer limit are tested on
// their own (tests/unit/shared-state-bounds.test.ts), which set these back.
process.env.BOOKING_PAST_DAYS ??= "36500";
process.env.BOOKING_HORIZON_DAYS ??= "36500";
process.env.RESERVATION_RETENTION_DAYS ??= "36500";
process.env.MAX_ACTIVE_RESERVATIONS ??= "100000";

beforeEach(() => {
  for (const key of SINGLETON_KEYS) {
    delete (globalThis as Record<string, unknown>)[key];
  }
  vi.resetModules();
});
