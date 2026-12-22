import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  async headers() {
    return [
      {
        source: "/((?!api|_next/static|_next/image|favicon.ico|pay/).*)",
        headers: [
          {
            key: "Content-Security-Policy",
            // img-src data:/blob: is for "Report a bug": html-to-image renders the
            // page through a data: SVG, and the dialog previews the screenshot as a data: URL.
            value: "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'",
          },
          {
            key: "X-Frame-Options",
            value: "DENY",
          },
        ],
      },
      {
        // 3.7.0: the secure payment page. Same policy, plus only what Stripe's
        // Payment Element and Google Pay need; never cached, never framed, no referrer.
        source: "/pay/:path*",
        headers: [
          {
            key: "Content-Security-Policy",
            value:
              "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://js.stripe.com https://pay.google.com; " +
              "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://*.stripe.com https://www.gstatic.com; " +
              "connect-src 'self' https://api.stripe.com https://google.com https://www.google.com https://pay.google.com; " +
              "frame-src https://js.stripe.com https://hooks.stripe.com https://pay.google.com; frame-ancestors 'none'; form-action 'self'",
          },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Cache-Control", value: "no-store" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "Permissions-Policy", value: "payment=(self \"https://js.stripe.com\" \"https://pay.google.com\")" },
        ],
      },
    ];
  },
};

export default nextConfig;
