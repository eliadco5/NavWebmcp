// One customer's bookings, decided against the shared store (NavWebMcp 3.13.2,
// scan 2026-12-25). Client-safe: createReservation is in the browser's
// registry too, so the cross-instance guard is installed by the server
// (lib/shared-state). Without it (one instance, tests), `fn` just runs.
//
// The per-customer limit on active reservations used to be checked against
// this instance's copy of the bookings, loaded when the request began. Two
// instances that loaded the same version could each book up to the limit, and
// their saves were then merged: past it. The server's guard takes a short
// per-person lock shared by every instance, reloads the bookings, runs the
// check and the booking, and saves, before letting go.

declare global {
  // eslint-disable-next-line no-var
  var __bookingGuard: (<T>(userId: string, fn: () => Promise<T>) => Promise<T>) | undefined;
}

export function installBookingGuard(guard: <T>(userId: string, fn: () => Promise<T>) => Promise<T>): void {
  globalThis.__bookingGuard = guard;
}

export function withBookingGuard<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  return globalThis.__bookingGuard ? globalThis.__bookingGuard(userId, fn) : fn();
}

/** The booking couldn't be confirmed saved to the shared store; nothing was booked. */
export class BookingNotSaved extends Error {
  constructor() {
    super("The booking couldn't be saved to the shared store, so it wasn't made.");
    this.name = "BookingNotSaved";
  }
}
