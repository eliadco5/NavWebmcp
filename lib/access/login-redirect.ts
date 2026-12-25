// Whether /login should skip its form (NavWebMcp 3.13.2, Copilot review).
// A signed cookie is not necessarily a live session: after a revocation or a
// sign-out elsewhere, the approval page (and every other route) refuses it and
// sends the person here. Accepting the signature alone redirected them back,
// in a loop that kept them from signing in again. So the same live check.
import { cookies } from "next/headers";
import { authenticateSession } from "@/lib/management/auth";

/** `returnTo` when the cookie is a live session; null to show the form. */
export async function signedInRedirect(returnTo: string): Promise<string | null> {
  try {
    const { user } = await authenticateSession(await cookies());
    return user ? returnTo : null;
  } catch {
    // Can't tell right now (or can't clear the cookie while rendering): show the form.
    return null;
  }
}
