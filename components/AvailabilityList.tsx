"use client";

import type { Slot } from "@/lib/store";

interface Props {
  slots: Slot[];
  onBook: (slot: Slot) => void;
  loading?: boolean;
  /** The slot being booked, if any: its button says so and the others wait. */
  booking?: string;
}

// Shared with the MCP Apps availability view (lib/apps/views/availability.tsx):
// colours come from app/base.css's tokens, so it follows the chat's theme there.
export function AvailabilityList({ slots, onBook, loading, booking }: Props) {
  if (loading) return <p className="muted" style={{ padding: "12px 0" }}>Searching…</p>;
  if (slots.length === 0) return <p className="muted" style={{ padding: "12px 0" }}>No slots found for selected date and party size.</p>;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {slots.map((slot) => (
        <div key={slot.id} className="row">
          <div>
            <span style={{ fontWeight: 600 }}>{slot.time}</span>
            <span className="muted" style={{ marginLeft: 12, fontSize: 13 }}>
              Up to {slot.capacity} guests
            </span>
          </div>
          <button
            className="btn-primary"
            onClick={() => onBook(slot)}
            disabled={booking !== undefined}
            style={{ fontSize: 13 }}
          >
            {booking === slot.id ? "Booking…" : "Book"}
          </button>
        </div>
      ))}
    </div>
  );
}
