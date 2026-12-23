"use client";

import { bugSource } from "@navwebmcp/bug-reporter/schema";
import type { ReactNode } from "react";
import type { Reservation } from "@/lib/store";
import { ProvenanceBadge } from "./ProvenanceBadge";

interface Props {
  reservations: Reservation[];
  onCancel?: (id: string) => void;
  cancelling?: string;
  /** Replaces the Cancel button for a reservation (the views show status there). */
  action?: (r: Reservation) => ReactNode;
}

/** A reservation's comment (3.7.0) as text: MCP results wrap free text as
 *  { untrusted }, the site's own calls get the string. React escapes it. */
export function commentText(c: unknown): string | undefined {
  if (typeof c === "string") return c || undefined;
  if (c && typeof c === "object" && typeof (c as { untrusted?: unknown }).untrusted === "string") return (c as { untrusted: string }).untrusted || undefined;
  return undefined;
}

// Shared with the MCP Apps reservations view (lib/apps/views/reservations.tsx):
// colours come from app/base.css's tokens, so it follows the chat's theme there.
export function ReservationList({ reservations, onCancel, cancelling, action }: Props) {
  if (reservations.length === 0) {
    return <p className="muted" style={{ padding: "12px 0" }}>No reservations yet.</p>;
  }

  return (
    <div {...bugSource("listReservations", "reservations")} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {reservations.map((r) => (
        <div key={r.id} className="row" {...bugSource("listReservations", "reservations[]", r.id)}>
          <div>
            <span {...bugSource("listReservations", "reservations[].name", r.id)} style={{ fontWeight: 600 }}>{r.name}</span>
            <span className="muted" style={{ marginLeft: 10, fontSize: 13 }}>
              <span {...bugSource("listReservations", "reservations[].date", r.id)}>{r.date}</span>{" "}
              <span {...bugSource("listReservations", "reservations[].time", r.id)}>{r.time}</span> ·{" "}
              <span {...bugSource("listReservations", "reservations[].partySize", r.id)}>{r.partySize} guests</span>
            </span>
            <span className="faint" style={{ marginLeft: 10, fontSize: 11 }}>
              #{r.id}
            </span>
            <ProvenanceBadge p={r.createdBy} />
            {commentText(r.comment) && (
              <div className="muted" {...bugSource("listReservations", "reservations[].comment", r.id)} style={{ fontSize: 12, marginTop: 2, fontStyle: "italic" }}>
                “{commentText(r.comment)}”
              </div>
            )}
          </div>
          {action ? action(r) : onCancel && (
            <button
              className="btn-danger"
              onClick={() => onCancel(r.id)}
              disabled={cancelling === r.id}
              style={{ fontSize: 13 }}
            >
              {cancelling === r.id ? "Cancelling…" : "Cancel"}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
