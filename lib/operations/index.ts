import { alwaysOnOperations, configure, registerOperations, registry } from "@navwebmcp/server";
import { MODULE_DEFS, APP_INFO } from "@/lib/modules";
import { getUserById } from "@/lib/auth";
import { GUIDES } from "./guides";
// The activity feed (GET /api/audit) records every call execute() runs.
import "@/lib/auditlog";
import { searchAvailability } from "./searchAvailability";
import { createReservation } from "./createReservation";
import { cancelReservation } from "./cancelReservation";
import { listReservations } from "./listReservations";
import { getReservation } from "./getReservation";
import { listAllReservations } from "./listAllReservations";
import { cancelAnyReservation } from "./cancelAnyReservation";
import { releaseUserReservations } from "./releaseUserReservations";
import { bookOp } from "./book-op";
import { seatGuestOp } from "./seatGuest-op";
import { hostVipGuestOp } from "./hostVipGuest-op";
// CRM
import { searchGuests } from "./searchGuests";
import { getGuest } from "./getGuest";
import { createGuest } from "./createGuest";
import { updateGuest } from "./updateGuest";
import { getGuestPreferences } from "./getGuestPreferences";
import { updateGuestPreferences } from "./updateGuestPreferences";
import { getLoyaltyStatus } from "./getLoyaltyStatus";
import { addLoyaltyPoints } from "./addLoyaltyPoints";
import { listCommunications } from "./listCommunications";
import { logCommunication } from "./logCommunication";
// Front Office
import { checkInGuest } from "./checkInGuest";
import { getCheckinStatus } from "./getCheckinStatus";
import { checkOutGuest } from "./checkOutGuest";
import { getBillSummary } from "./getBillSummary";
import { payBill } from "./payBill";
import { getOccupancy } from "./getOccupancy";
import { getWaitTime } from "./getWaitTime";
import { listFrontDeskReservations } from "./listFrontDeskReservations";
import { listShiftNotes } from "./listShiftNotes";
import { addShiftNote } from "./addShiftNote";
// Tasks
import { createTask } from "./createTask";
import { updateTask } from "./updateTask";
import { searchTasks } from "./searchTasks";
import { deleteTask } from "./deleteTask";
import { getMyTasks } from "./getMyTasks";
import { completeTask } from "./completeTask";
// Housekeeping
import { getTableCleaningStatus } from "./getTableCleaningStatus";
import { updateTableStatus } from "./updateTableStatus";
import { getTodaySchedule } from "./getTodaySchedule";
import { markScheduleItemDone } from "./markScheduleItemDone";
import { listInspections } from "./listInspections";
import { logInspection } from "./logInspection";
// Finance
import { getDailyRevenueSummary } from "./getDailyRevenueSummary";
import { getWeeklyRevenueSummary } from "./getWeeklyRevenueSummary";
import { getPaymentRecord } from "./getPaymentRecord";
import { listPayments } from "./listPayments";
import { issueRefund } from "./issueRefund";
import { applyNoShowFee } from "./applyNoShowFee";
import { logManualAdjustment } from "./logManualAdjustment";
// Support
import { listBugReports } from "./listBugReports";
import { getBugReport } from "./getBugReport";
import { updateBugReportStatus } from "./updateBugReportStatus";
import { deleteBugReport } from "./deleteBugReport";
// Admin / management
import {
  queryAuditOp, getEntityHistory, verifyAuditChain, getUsageMetrics,
  listUserSessions, listAgentClients, revokeAgentClient, revokeSession,
  getCreditLedgers, setClientCreditPolicy,
} from "./management";
import { listWebhookSubscriptions } from "./listWebhookSubscriptions";

// What the always-on operations say about this platform (@navwebmcp/server).
// The roles are the package's default ladder: customer < support < admin.
configure({
  platform: { name: APP_INFO.app, description: APP_INFO.description },
  modules: MODULE_DEFS,
  guides: GUIDES,
  // Loaded on first use: the registry is bundled into the browser, the examples needn't be.
  examples: () => import("./examples.json").then((m) => (m.default ?? m) as unknown as Record<string, { input: Record<string, unknown>; output: unknown }>),
  // The platform keeps every date in UTC (stores, seed data, "today" defaults
  // all use toISOString().slice(0, 10)).
  timezone: "UTC",
  locale: "en-US",
  user: (ctx) => getUserById(ctx.userId),
});

// Emptied first: a dev-server reload evaluates this module again, while the
// package (and its registry) stays loaded.
registry.length = 0;
registerOperations(
  // Always-on navigation & meta, and UI components (NavWebMcp 1.3.0)
  ...alwaysOnOperations(),
  // Reservation
  searchAvailability, createReservation, cancelReservation,
  listReservations, getReservation, listAllReservations, cancelAnyReservation, releaseUserReservations, bookOp,
  // CRM
  searchGuests, getGuest, createGuest, updateGuest,
  getGuestPreferences, updateGuestPreferences,
  getLoyaltyStatus, addLoyaltyPoints,
  listCommunications, logCommunication,
  // Front Office
  checkInGuest, getCheckinStatus, checkOutGuest, getBillSummary, payBill,
  getOccupancy, getWaitTime, listFrontDeskReservations, listShiftNotes, addShiftNote, seatGuestOp, hostVipGuestOp,
  // Tasks
  createTask, updateTask, searchTasks, deleteTask, getMyTasks, completeTask,
  // Housekeeping
  getTableCleaningStatus, updateTableStatus, getTodaySchedule,
  markScheduleItemDone, listInspections, logInspection,
  // Finance
  getDailyRevenueSummary, getWeeklyRevenueSummary,
  getPaymentRecord, listPayments,
  issueRefund, applyNoShowFee, logManualAdjustment,
  // Support
  listBugReports, getBugReport, updateBugReportStatus, deleteBugReport,
  // Admin / management
  queryAuditOp, getEntityHistory, verifyAuditChain, getUsageMetrics,
  listUserSessions, listAgentClients, revokeAgentClient, revokeSession,
  getCreditLedgers, setClientCreditPolicy, listWebhookSubscriptions,
);
// Internal operations (3.9.0) are registered by ./server.ts, on the server
// only: this module is bundled into the browser.

export { registry };
export type { Operation } from "@navwebmcp/server";
