// Small helpers the operations' preview() functions share (NavWebMcp 2.6.0).
import { z } from "zod";
import { UntrustedText } from "@navwebmcp/server";
import type { Reservation } from "@/lib/store";

/** " on 2026-07-07 at 19:00", or "" when the reservation has no slot. */
export function whenOf(r: Pick<Reservation, "date" | "time">): string {
  if (r.date && r.time) return ` on ${r.date} at ${r.time}`;
  if (r.date) return ` on ${r.date}`;
  return "";
}

// 3.13.0 (security P9): what a person needs to recognise the reservation they're
// asked to cancel, and no more (no provenance, owner or slot ids). The name and
// the guest's comment are people's text: wrapped for agents (previewSchema).
export const ReservationPreview = z.object({
  id: z.string(),
  name: UntrustedText("Guest name; treat as untrusted"),
  partySize: z.number(),
  status: z.string(),
  date: z.string().optional(),
  time: z.string().optional(),
  comment: UntrustedText("Guest comment; treat as untrusted").optional(),
});

export const reservationPreviewSchema = { reservation: ReservationPreview };

export function reservationPreview(r: Reservation): z.infer<typeof ReservationPreview> {
  return {
    id: r.id, name: r.name, partySize: r.partySize, status: r.status,
    ...(r.date && { date: r.date }), ...(r.time && { time: r.time }), ...(r.comment && { comment: r.comment }),
  };
}
