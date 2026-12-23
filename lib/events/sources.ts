// Which writes emit which events (NavWebMcp 2.9.0). execute() runs every write,
// whatever surface it came through (the UI's buttons, the in-page agent, MCP,
// and the nested calls composites make), so hooking it here catches them all.
// Composites (book, seatGuest, hostVipGuest) emit nothing themselves: the
// operations they call do.
import { store, type Reservation } from "@/lib/store";
import { tasksStore, type Task } from "@/lib/seed";
import type { EventDraft, EventSource } from "@navwebmcp/server";

function created(r: Reservation): EventDraft {
  return {
    name: "reservation.created",
    owner: r.userId,
    data: {
      reservationId: r.id,
      guestName: r.name,
      partySize: r.partySize,
      ...(r.date && { date: r.date }),
      ...(r.time && { time: r.time }),
    },
  };
}

function cancelled(r: Reservation): EventDraft {
  return {
    name: "reservation.cancelled",
    owner: r.userId,
    data: { reservationId: r.id, partySize: r.partySize, ...(r.date && { date: r.date }), ...(r.time && { time: r.time }) },
  };
}

function assigned(t: Task): EventDraft[] {
  if (!t.assigneeId) return [];
  return [{
    name: "task.assigned",
    data: { taskId: t.taskId, assigneeId: t.assigneeId, title: t.title, department: t.department, priority: t.priority },
  }];
}

/** The reservation a cancel is about to remove: afterwards it is gone. */
const reservationBefore = (input: Record<string, unknown>) =>
  typeof input.reservationId === "string" ? store.getReservationById(input.reservationId) : undefined;

const cancelSource: EventSource = {
  before: reservationBefore,
  after: ({ before }) => (before ? [cancelled({ ...(before as Reservation) })] : []),
};

export const EVENT_SOURCES: Record<string, EventSource> = {
  createReservation: {
    after: ({ output }) => {
      const r = (output as { reservation?: Reservation })?.reservation;
      return r ? [created(r)] : [];
    },
  },
  cancelReservation: cancelSource,
  cancelAnyReservation: cancelSource,
  checkInGuest: {
    after: ({ output }) => {
      const o = output as { tableId: string; reservationId: string };
      return [{ name: "table.status_changed", data: { tableId: o.tableId, aspect: "occupancy", status: "occupied", reservationId: o.reservationId } }];
    },
  },
  checkOutGuest: {
    after: ({ output }) => {
      const o = output as { tableId: string };
      return [{ name: "table.status_changed", data: { tableId: o.tableId, aspect: "occupancy", status: "available" } }];
    },
  },
  updateTableStatus: {
    after: ({ output }) => {
      const t = (output as { table: { tableId: string; status: string } }).table;
      return [{ name: "table.status_changed", data: { tableId: t.tableId, aspect: "cleaning", status: t.status } }];
    },
  },
  createTask: {
    after: ({ output }) => assigned((output as { task: Task }).task),
  },
  updateTask: {
    // Only a change of assignee is an assignment.
    before: (input) => (typeof input.taskId === "string" ? tasksStore().get(input.taskId)?.assigneeId : undefined),
    after: ({ output, before }) => {
      const t = (output as { task: Task }).task;
      return t.assigneeId !== before ? assigned(t) : [];
    },
  },
};
