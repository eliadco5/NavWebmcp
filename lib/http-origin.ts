// Cross-site request refusal for the cookie-authenticated routes (NavWebMcp
// 3.11.2, security phase P2). Server-only in practice, but has no Node imports.
//
// A session cookie is SameSite=Lax, so a page on a sibling subdomain (same
// site, another origin) still sends it with a POST. The cookie therefore can't
// show that this app's own page made the request; these checks do:
//
//   - Origin: a browser sends it with every POST, PUT, PATCH and DELETE. One
//     that is present and isn't this app's origin is refused. Routes that only
//     this app's own pages call (admin, approvals) also refuse a missing one.
//   - Content-Type: a JSON body must say application/json. A cross-origin
//     page can only send that after a CORS preflight, which these routes don't
//     answer, so a forged "simple" request (text/plain, a form) never parses.
import { appOrigin } from "@/lib/access/signin";

const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

function forbidden(message: string): Response {
  return Response.json({ success: false, error: { code: "FORBIDDEN", message } }, { status: 403 });
}

export interface CrossSiteOptions {
  /** Refuse a request without an Origin header too (routes only this app's pages call). */
  requireOrigin?: boolean;
}

/** null when the request may proceed; else the 403 to send. Safe methods always pass. */
export function crossSiteRefusal(req: Request, options: CrossSiteOptions = {}): Response | null {
  if (SAFE.has(req.method.toUpperCase())) return null;
  const origin = req.headers.get("origin");
  // 3.13.2 (scan 2026-12-25): "null" is not an absent header. A page chooses
  // to send it (a sandboxed frame, a data: URL), so it is a cross-origin
  // request, refused whether or not the route requires an Origin.
  if (origin === "null") return forbidden("Cross-origin request refused (Origin: null).");
  if (origin === null) {
    return options.requireOrigin ? forbidden("Send this from the app's own pages (no Origin).") : null;
  }
  return origin === appOrigin(req) ? null : forbidden("Cross-origin request refused.");
}

/** True when the request carries a body. */
function hasBody(req: Request): boolean {
  if (req.body === null) return false;
  const length = req.headers.get("content-length");
  return length === null || Number(length) > 0;
}

/** null when the body (if any) is declared JSON; else the 415 to send. */
export function nonJsonRefusal(req: Request): Response | null {
  if (!hasBody(req)) return null;
  const type = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type === "application/json") return null;
  return Response.json(
    { success: false, error: { code: "INVALID_INPUT", message: "Send the body as application/json." } },
    { status: 415 },
  );
}

/** Both checks, for a cookie-authenticated route that takes a JSON body. */
export function cookieWriteRefusal(req: Request, options: CrossSiteOptions = {}): Response | null {
  return crossSiteRefusal(req, options) ?? nonJsonRefusal(req);
}
