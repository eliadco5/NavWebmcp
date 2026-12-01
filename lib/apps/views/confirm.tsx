// View: confirm (review_action). Any write that needs confirmation, shown as the
// server's preview; Approve runs it through invoke with the one-use token
// bound to these exact arguments, Decline tells the model the user said no.
import { useState } from "react";
import { ConfirmCard, ErrorNote, Header, Skeleton, mount, useView, type Confirmation } from "./shared";

type In = { name?: string; args?: Record<string, unknown> };
type Out = { name: string; title?: string; args: Record<string, unknown>; preview: Confirmation["preview"]; expiresAt: string };
/** @navwebmcp/server/mcp CONFIRMATION_TOKEN_META_KEY: the token reaches the view, not the model. */
const TOKEN_KEY = "io.navwebmcp/confirmationToken";

function ConfirmView() {
  const view = useView<In, Out>("confirm");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<"approved" | "declined">();
  const [error, setError] = useState<{ code: string; message: string }>();
  const r = view.result;
  const title = r?.success ? r.data.title ?? r.data.name : view.input?.name ?? view.partial?.name ?? "Approve an action";

  if (!r) return <><Header title={title} sub="Asking the server what this would do…" /><Skeleton rows={2} /></>;
  if (!r.success) return <><Header title={title} /><ErrorNote error={r.error} /></>;
  const { name, args } = r.data;
  const token = view.resultMeta?.[TOKEN_KEY];
  if (typeof token !== "string") return <><Header title={title} /><ErrorNote error={{ code: "NO_TOKEN", message: "The host didn't pass the approval to the view; approve in the chat instead." }} /></>;
  const confirmation: Confirmation = { preview: r.data.preview, token, expiresAt: r.data.expiresAt };

  async function approve() {
    setBusy(true); setError(undefined);
    const res = await view.call("invoke", { name, args: { ...args, confirmationToken: confirmation.token } });
    setBusy(false);
    if (!res.success) { setError(res.error); return; }
    setDone("approved");
    void view.context(`The user approved ${name} in the view (${confirmation.preview.summary}); it ran.`);
  }
  function decline() {
    setDone("declined");
    void view.context(`The user declined ${name} in the view (${confirmation.preview.summary}); nothing was done.`);
  }

  return (
    <>
      <Header title={title} sub={done ? undefined : "Review before anything happens"} />
      {done === "approved" && <div className="note ok" role="status">Done: {confirmation.preview.summary}</div>}
      {done === "declined" && <div className="note" role="status">Declined. Nothing was changed.</div>}
      {!done && <ConfirmCard confirmation={confirmation} busy={busy} onApprove={() => void approve()} onDismiss={decline} />}
      {error && <div style={{ marginTop: 10 }}><ErrorNote error={error} /></div>}
    </>
  );
}

mount(<ConfirmView />);
