// This app's MCP Apps views (3.1.0; React on the SDK since 3.2.0), installed
// into @navwebmcp/server's Apps support by lib/adapters/mcp.ts. The documents
// are built by `npm run gen:apps` into views.generated.ts.
import { installApps, type AppsConfig } from "@navwebmcp/server/mcp";
import { VIEW_HTML } from "./views.generated";

export type ViewName = keyof typeof VIEW_HTML;

export const APPS: AppsConfig & { views: Record<ViewName, AppsConfig["views"][string]> } = {
  views: {
    availability: {
      uri: "ui://navwebmcp/availability",
      title: "Availability",
      description: "Open slots for a date and party size; pick one to book it.",
      html: VIEW_HTML.availability,
    },
    reservations: {
      uri: "ui://navwebmcp/reservations",
      title: "Reservations",
      description: "Reservations as cards, with a cancel that shows the server's preview before anything happens.",
      html: VIEW_HTML.reservations,
    },
    report: {
      uri: "ui://navwebmcp/report",
      title: "Report",
      description: "Any read result as figures, tables and a bar chart; a dashboard of several.",
      html: VIEW_HTML.report,
    },
    confirm: {
      uri: "ui://navwebmcp/confirm",
      title: "Approve",
      description: "A write's preview from the server, approved or declined by the user in the chat.",
      html: VIEW_HTML.confirm,
    },
  },
  /** The operations whose result a view renders. */
  viewOfOp: {
    searchAvailability: "availability",
    listReservations: "reservations",
    getReservation: "reservations",
    getDailyRevenueSummary: "report",
    getWeeklyRevenueSummary: "report",
    getOccupancy: "report",
  },
  /** Operations only a view calls (a click in it). */
  appActions: ["book", "cancelReservation"],
  dashboardView: "report",
  reviewView: "confirm",
};

installApps(APPS);
