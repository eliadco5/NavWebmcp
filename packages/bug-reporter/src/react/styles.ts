// Inline base styles, so the reporter looks the same in any app without a
// stylesheet. Each piece of UI spreads these and overrides what it needs.
import type { CSSProperties } from "react";

export const FONT = "system-ui, -apple-system, sans-serif";

export const card: CSSProperties = {
  background: "#fff", color: "#1a1a2e", borderRadius: 12, boxShadow: "0 1px 4px rgba(0,0,0,.08)",
  padding: 20, fontFamily: FONT, boxSizing: "border-box",
};

export const button: CSSProperties = {
  cursor: "pointer", font: "inherit", border: "none", borderRadius: 6, padding: "8px 16px",
};

export const field: CSSProperties = {
  font: "inherit", border: "1px solid #cdd1d9", borderRadius: 6, padding: "8px 12px",
  width: "100%", background: "#fff", boxSizing: "border-box",
};

export const badge: CSSProperties = {
  display: "inline-block", fontSize: 11, fontWeight: 600, padding: "2px 8px", borderRadius: 99,
};
export const badgeOk: CSSProperties = { ...badge, background: "#dcfce7", color: "#166534" };
export const badgeErr: CSSProperties = { ...badge, background: "#fee2e2", color: "#991b1b" };
