// What describe_tool says about using an operation beyond its schemas
// (NavWebMcp 2.8.0): what it changes, what must be true first, what to call
// next, and how to undo it. One short line each; agents read these to call the
// right thing the first time. tests/unit/discovery.test.ts checks every write
// has sideEffects and every operation named here exists.

import type { OpGuide } from "@navwebmcp/server";

export type { OpGuide };

export const GUIDES: Record<string, OpGuide> = {
  // reservation
  searchAvailability: { nextSteps: ["createReservation: slots[].id as slotId", "book: same date, time and partySize"] },
  createReservation: { sideEffects: "Creates a reservation and takes the slot.", preconditions: "slotId from searchAvailability, still open.", nextSteps: ["getReservation: reservation.id"], compensatedBy: "cancelReservation" },
  cancelReservation: { sideEffects: "Cancels the reservation and frees its slot.", preconditions: "The caller owns it; not checked in." },
  listReservations: { nextSteps: ["getReservation: reservations[].id", "cancelReservation: reservations[].id"] },
  getReservation: { nextSteps: ["cancelReservation: reservation.id"] },
  listAllReservations: { nextSteps: ["cancelAnyReservation: reservations[].id", "getEntityHistory: type reservation, id"] },
  cancelAnyReservation: { sideEffects: "Cancels anyone's reservation and frees its slot." },
  releaseUserReservations: { sideEffects: "Cancels every pending reservation of one user and frees their slots.", preconditions: "Find the user holding many tables with listAllReservations." },
  book: { sideEffects: "Creates a reservation.", compensatedBy: "cancelReservation" },
  // CRM
  searchGuests: { nextSteps: ["getGuest: guests[].guestId"] },
  getGuest: { nextSteps: ["getGuestPreferences: guestId", "getLoyaltyStatus: guestId"] },
  createGuest: { sideEffects: "Creates a guest profile.", nextSteps: ["updateGuestPreferences: guest.guestId"] },
  updateGuest: { sideEffects: "Changes the guest's contact details." },
  getGuestPreferences: { nextSteps: ["updateGuestPreferences: guestId"] },
  updateGuestPreferences: { sideEffects: "Replaces the fields passed; others are kept." },
  getLoyaltyStatus: { nextSteps: ["addLoyaltyPoints: guestId"] },
  addLoyaltyPoints: { sideEffects: "Adds points; the tier may change." },
  listCommunications: { nextSteps: ["logCommunication: guestId"] },
  logCommunication: { sideEffects: "Adds an entry to the guest's history." },
  // front office
  checkInGuest: { sideEffects: "Marks the reservation checked in and the table occupied.", preconditions: "A free table (getOccupancy).", nextSteps: ["getCheckinStatus: reservationId"], compensatedBy: "checkOutGuest" },
  getCheckinStatus: {},
  checkOutGuest: { sideEffects: "Closes the bill and frees the table.", preconditions: "The reservation is checked in.", nextSteps: ["getBillSummary: reservationId"] },
  getBillSummary: { nextSteps: ["payBill: reservationId"] },
  payBill: { sideEffects: "Charges the card or wallet the user entered on the secure page and marks the bill paid.", preconditions: "A closed bill (after checkOutGuest). Leave paymentMethod out: the user enters it on the page at input.ask[].url, never in the chat.", nextSteps: ["getPaymentRecord: paymentId"] },
  getOccupancy: { nextSteps: ["checkInGuest: tables[].tableId as tableId", "seatGuest: reservationId"] },
  getWaitTime: {},
  listFrontDeskReservations: { nextSteps: ["seatGuest: reservations[].reservationId", "checkOutGuest: reservations[].reservationId"] },
  listShiftNotes: { nextSteps: ["addShiftNote"] },
  addShiftNote: { sideEffects: "Adds a note to today's handover." },
  seatGuest: { sideEffects: "Checks the reservation in at a free table.", compensatedBy: "checkOutGuest" },
  hostVipGuest: { sideEffects: "Seats the guest, awards loyalty points and logs a visit note.", compensatedBy: "checkOutGuest" },
  // tasks
  createTask: { sideEffects: "Creates a task.", nextSteps: ["updateTask: task.taskId"], compensatedBy: "deleteTask" },
  updateTask: { sideEffects: "Changes the fields passed." },
  searchTasks: { nextSteps: ["updateTask: tasks[].taskId", "completeTask: tasks[].taskId"] },
  deleteTask: { sideEffects: "Deletes the task for good." },
  getMyTasks: { nextSteps: ["completeTask: tasks[].taskId"] },
  completeTask: { sideEffects: "Marks the task completed.", preconditions: "The task is assigned to the caller." },
  // housekeeping
  getTableCleaningStatus: { nextSteps: ["updateTableStatus: tables[].tableId"] },
  updateTableStatus: { sideEffects: "Changes the table's cleaning status." },
  getTodaySchedule: { nextSteps: ["markScheduleItemDone: scheduleItems[].id as scheduleId"] },
  markScheduleItemDone: { sideEffects: "Marks the schedule item done." },
  listInspections: { nextSteps: ["logInspection"] },
  logInspection: { sideEffects: "Adds an inspection record." },
  // finance
  getDailyRevenueSummary: {},
  getWeeklyRevenueSummary: {},
  getPaymentRecord: { nextSteps: ["issueRefund: paymentId"] },
  listPayments: { nextSteps: ["getPaymentRecord: payments[].paymentId"] },
  issueRefund: { sideEffects: "Refunds money on the payment; can't be undone.", preconditions: "Not already refunded in full." },
  applyNoShowFee: { sideEffects: "Charges the fee once per reservation." },
  logManualAdjustment: { sideEffects: "Adds an adjustment to the revenue ledger." },
  // support
  listBugReports: { nextSteps: ["getBugReport: reports[].id"] },
  getBugReport: { nextSteps: ["updateBugReportStatus: id"] },
  updateBugReportStatus: { sideEffects: "Moves the report to the new status." },
  deleteBugReport: { sideEffects: "Removes the report and its attachments for good." },
  // admin
  queryAudit: { nextSteps: ["getEntityHistory: a record's type and id"] },
  getEntityHistory: {},
  verifyAuditChain: {},
  getUsageMetrics: { nextSteps: ["getCreditLedgers"] },
  listUserSessions: { nextSteps: ["revokeSession: sessions[].sid as sessionId"] },
  listAgentClients: { nextSteps: ["revokeAgentClient: clients[].clientId"] },
  listWebhookSubscriptions: { nextSteps: ["revokeAgentClient: subscriptions[].clientId (also ends its webhook subscriptions)"] },
  revokeAgentClient: { sideEffects: "The agent's token stops working on its next call." },
  revokeSession: { sideEffects: "Ends the session and the agent tokens it authorised." },
  getCreditLedgers: { nextSteps: ["setClientCreditPolicy: kind and id"] },
  setClientCreditPolicy: { sideEffects: "Changes how the caller is metered from its next call." },
};

/** The step's operation name ("createReservation: slots[].id" → "createReservation"). */
export const stepOp = (step: string) => step.split(":")[0].trim();
