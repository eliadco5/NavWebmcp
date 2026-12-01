// This platform's module tree and name, for explore() and search()
// (@navwebmcp/server reads them through configure(), in lib/operations/index.ts).
import type { ModuleNode } from "@navwebmcp/server";

export { platformManifest } from "@navwebmcp/server";

// Flat module registry — add new modules here as the platform grows.
export const MODULE_DEFS: ModuleNode[] = [
  // Reservation
  { path: "reservation", title: "Reservation", description: "Create and manage table reservations, search availability, and handle cancellations." },
  { path: "reservation.availability", title: "Availability", description: "Search for open time slots by date and party size." },
  { path: "reservation.booking", title: "Booking", description: "Create and cancel reservations. Write operations — confirmation required for destructive actions." },
  { path: "reservation.search", title: "Search", description: "Look up existing reservations by ID or list all reservations for the current user." },
  { path: "reservation.admin", title: "Admin", description: "Cross-user reservation management. Available to support and admin roles only." },
  // CRM
  { path: "crm", title: "CRM", description: "Customer relationship management — guest profiles, preferences, loyalty status, and communication history." },
  { path: "crm.guests", title: "Guests", description: "Create and retrieve guest profiles, search by name or email." },
  { path: "crm.preferences", title: "Preferences", description: "Read and update guest dining preferences, dietary restrictions, and special notes." },
  { path: "crm.loyalty", title: "Loyalty", description: "View loyalty tier, point balance, and redemption history." },
  { path: "crm.communications", title: "Communications", description: "Log and retrieve guest communication history (calls, emails, notes). Support and admin only." },
  // Front Office
  { path: "frontoffice", title: "Front Office", description: "Day-of operations — check-in/check-out, current occupancy, shift notes, and walk-in handling." },
  { path: "frontoffice.checkin", title: "Check-In", description: "Process guest arrivals: confirm reservation, assign table, and mark as seated." },
  { path: "frontoffice.checkout", title: "Check-Out", description: "Close a table: generate bill summary and mark table as available." },
  { path: "frontoffice.occupancy", title: "Occupancy", description: "Real-time view of table occupancy and wait times." },
  { path: "frontoffice.shifts", title: "Shifts", description: "Shift handover notes and daily briefings. Support and admin only." },
  // Tasks
  { path: "tasks", title: "Tasks", description: "Operational task tracking — assign, update, and close tasks for staff across departments." },
  { path: "tasks.management", title: "Management", description: "Create, assign, and update tasks. Search open tasks by department or assignee." },
  { path: "tasks.assignments", title: "Assignments", description: "View tasks assigned to the current user; mark tasks as done." },
  // Housekeeping
  { path: "housekeeping", title: "Housekeeping", description: "Venue cleanliness — room/table status, cleaning schedules, and inspection logs." },
  { path: "housekeeping.status", title: "Status", description: "View current cleaning status for all tables and rooms." },
  { path: "housekeeping.schedule", title: "Schedule", description: "View today's cleaning schedule and mark items as completed." },
  { path: "housekeeping.inspections", title: "Inspections", description: "Log and retrieve inspection results. Support and admin only." },
  // Finance
  { path: "finance", title: "Finance", description: "Revenue and billing — daily summaries, payment records, refunds, and no-show fees. Admin only." },
  { path: "finance.revenue", title: "Revenue", description: "Daily and weekly revenue summaries by cover, category, and payment method." },
  { path: "finance.payments", title: "Payments", description: "Look up individual payment records and generate receipts." },
  { path: "finance.adjustments", title: "Adjustments", description: "Issue refunds, apply no-show fees, and log manual adjustments." },
  // Support
  { path: "support", title: "Support", description: "Product support — bug reports users filed from the in-app 'Report a bug' inspector. Admin only." },
  { path: "support.bugs", title: "Bug Reports", description: "List, read, and triage user bug reports, including captured console/network logs and the business calls needed to reproduce." },

  { path: "admin", title: "Admin", description: "Management and compliance — the audit trail, usage metrics, and who is connected (people and agents). Admin only." },
  { path: "admin.audit", title: "Audit", description: "Search the tamper-evident audit trail, get the full history of a record (who created or changed it: a person or an agent), and verify the trail's integrity." },
  { path: "admin.monitoring", title: "Monitoring", description: "Usage metrics: human vs agent activity, adoption, top operations, error rates and latency against the SLO." },
  { path: "admin.access", title: "Access", description: "Sign-in sessions and connected agent clients, and revoking them." },
];

export const APP_INFO = {
  app: "AgentBridge Hospitality",
  description:
    "A full-service hospitality platform covering reservations, CRM, front-office operations, " +
    "task management, housekeeping, and finance. " +
    "Use explore() to navigate the module tree and discover available functions.",
};
