"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

interface LoginFormProps {
  /** "idp" (2.11.0): people sign in with the organisation's SSO, no passwords.
   *  "off" (3.11.1): local sign-in without demo mode, so no account can sign in. */
  mode?: "local" | "idp" | "off";
  sso?: { oidc: boolean; saml: boolean };
  /** A sign-in error to show, from an SSO round trip. */
  error?: string;
  /** Where to go once signed in (2.12.0: back to an OAuth consent). */
  returnTo?: string;
}

export function LoginForm({ mode = "local", sso = { oidc: false, saml: false }, error: initialError, returnTo = "/" }: LoginFormProps) {
  const back = returnTo === "/" ? "" : `?returnTo=${encodeURIComponent(returnTo)}`;
  const router = useRouter();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(initialError ?? null);
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await fetch("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      const data = await res.json();
      if (data.success) {
        // A route handler (OAuth) needs a full navigation, not a client-side one.
        if (returnTo === "/") router.replace("/");
        else window.location.assign(returnTo);
      } else {
        setError(data.error?.message ?? "Login failed.");
      }
    } catch {
      setError("Network error. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="card" style={{ width: 360, padding: 36 }}>
      <h1 style={{ fontSize: 22, fontWeight: 700, marginBottom: 6 }}>AgentBridge Booking</h1>
      <p style={{ fontSize: 13, color: "#6b7280", marginBottom: 24 }}>
        Sign in to book and manage reservations.
      </p>

      {mode === "off" ? (
        <p role="alert" style={{ fontSize: 13, color: "#b91c1c" }}>
          Sign-in isn&apos;t set up on this server: it has no demo accounts and no single sign-on.
        </p>
      ) : mode === "idp" ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {sso.oidc && (
            <a href={`/api/auth/oidc/start${back}`} className="sso-button" data-sso="oidc"
              style={{ display: "block", textAlign: "center", padding: "10px 16px", borderRadius: 6, background: "#4f46e5", color: "#fff", textDecoration: "none", fontSize: 14 }}>
              Sign in with your organisation
            </a>
          )}
          {sso.saml && (
            <a href={`/api/auth/saml/start${back}`} className="sso-button" data-sso="saml"
              style={{ display: "block", textAlign: "center", padding: "10px 16px", borderRadius: 6, background: sso.oidc ? "#f3f4f6" : "#4f46e5", color: sso.oidc ? "#374151" : "#fff", textDecoration: "none", fontSize: 14 }}>
              {sso.oidc ? "Sign in with SAML" : "Sign in with your organisation"}
            </a>
          )}
          {!sso.oidc && !sso.saml && <p style={{ fontSize: 13, color: "#b91c1c" }}>Single sign-on isn&apos;t configured on this server.</p>}
          {error && <p role="alert" style={{ fontSize: 13, color: "#b91c1c" }}>{error}</p>}
        </div>
      ) : (
      <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        <div>
          <label style={{ fontSize: 13, color: "#374151", display: "block", marginBottom: 4 }}>
            Username
          </label>
          <input
            type="text"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            required
          />
        </div>
        <div>
          <label style={{ fontSize: 13, color: "#374151", display: "block", marginBottom: 4 }}>
            Password
          </label>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            required
          />
        </div>
        {error && <p style={{ color: "#ef4444", fontSize: 13 }}>{error}</p>}
        <button
          type="submit"
          disabled={loading}
          style={{ background: "#4f46e5", color: "#fff", marginTop: 4 }}
        >
          {loading ? "Signing in…" : "Sign in"}
        </button>
      </form>
      )}
    </div>
  );
}
