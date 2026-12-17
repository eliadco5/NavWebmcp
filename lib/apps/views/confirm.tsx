// View: confirm (review_action). Any write that needs confirmation, shown as the
// server's preview; Approve runs it through invoke with the one-use token
// bound to these exact arguments, Decline tells the model the user said no.
import { useState } from "react";
import { ConfirmCard, ErrorNote, Header, Skeleton, mount, useView, type Confirmation } from "./shared";

type In = { name?: string; args?: Record<string, unknown> };
type Out = { name: string; title?: string; args: Record<string, unknown>; preview: Confirmation["preview"]; expiresAt: string; approvalUrl?: string };
/** @navwebmcp/server/mcp CONFIRMATION_TOKEN_META_KEY: the token reaches the view, not the model. */
const TOKEN_KEY = "io.navwebmcp/confirmationToken";

function ConfirmView() {
  const view = useView<In, Out>("confirm");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<"approved" | "declined">();
  // 3.6.0: a write approved only on the site: open its page first, then run it.
  const [opened, setOpened] = useState(false);
  const [error, setError] = useState<{ code: string; message: string }>();
  const r = view.result;
  const title = r?.success ? r.data.title ?? r.data.name : view.input?.name ?? view.partial?.name ?? "Approve an action";

  if (!r) return <><Header title={title} sub="Asking the server what this would do…" /><Skeleton rows={2} /></>;
  if (!r.success) return <><Header title={title} /><ErrorNote error={r.error} /></>;
  const { name, args, approvalUrl } = r.data;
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
      {!done && approvalUrl && !opened && (
        <ConfirmCard confirmation={confirmation} busy={busy} approveLabel="Approve on the site ↗" onApprove={() => { view.openSite(approvalUrl); setOpened(true); }} onDismiss={decline} />
      )}
      {!done && approvalUrl && opened && (
        <div className="note" role="status">
          <p style={{ margin: "0 0 8px" }}>Approve it on the page that opened, then come back.</p>
          <button type="button" className="btn-primary" disabled={busy} onClick={() => void approve()}>I approved it: run it</button>{" "}
          <button type="button" className="btn-quiet" onClick={() => view.openSite(approvalUrl)}>Open the page again ↗</button>
        </div>
      )}
      {!done && !approvalUrl && <ConfirmCard confirmation={confirmation} busy={busy} onApprove={() => void approve()} onDismiss={decline} />}
      {error && <div style={{ marginTop: 10 }}><ErrorNote error={error} /></div>}
    </>
  );
}

mount(<ConfirmView />);
