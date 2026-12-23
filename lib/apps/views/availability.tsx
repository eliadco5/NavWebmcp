// View: availability (searchAvailability). The site's slot list; Book asks for
// the name (prefilled from getContext), then books through the host with an
// idempotency key per attempt, and shows the confirmation.
import { useEffect, useRef, useState } from "react";
import { AvailabilityList } from "@/components/AvailabilityList";
import type { Slot } from "@/lib/store";
import { ErrorNote, FullscreenButton, Header, SiteLink, Skeleton, formatDate, mount, text, unwrap, useView } from "./shared";

type In = { date?: string; partySize?: number; time?: string };
type Out = { slots?: Slot[]; message?: string };
type Booked = { id: string; date: string; time: string; partySize: number; name: string; status: string; comment?: string };


function AvailabilityView() {
  const view = useView<In, Out>("availability");
  const [picked, setPicked] = useState<Slot>();
  const [name, setName] = useState("");
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ code: string; message: string }>();
  const [booked, setBooked] = useState<Booked>();
  const key = useRef<string | undefined>(undefined);

  // Prefill the booking name with the signed-in user's (always-on getContext).
  useEffect(() => {
    if (!view.app) return;
    void view.call<{ user?: { displayName?: unknown } }>("getContext").then((r) => {
      if (r.success && r.data.user?.displayName) setName((n) => n || text(r.data.user!.displayName));
    });
  }, [view.app, view.call]);

  const args = view.input ?? view.partial ?? {};
  const head = (
    <Header title="Book a table" sub={[formatDate(args.date), args.partySize ? `party of ${args.partySize}` : ""].filter(Boolean).join(" · ")}>
      <SiteLink view={view} />
      <FullscreenButton view={view} />
    </Header>
  );

  if (!view.result) return <>{head}<Skeleton label="Looking for open slots" /></>;
  if (!view.result.success) return <>{head}<ErrorNote error={view.result.error} /></>;
  if (booked) {
    return (
      <>
        {head}
        <div className="view-card stack">
          <div className="inline" style={{ justifyContent: "space-between" }}>
            <h2 style={{ margin: 0 }}>Booked</h2><span className="badge badge-ok">{booked.status}</span>
          </div>
          <dl className="kv">
            <dt>Name</dt><dd>{booked.name}</dd>
            <dt>When</dt><dd>{formatDate(booked.date)} at {booked.time}</dd>
            <dt>Party</dt><dd>{booked.partySize}</dd>
            {booked.comment && <><dt>Comment</dt><dd>{booked.comment}</dd></>}
            <dt>Reference</dt><dd><code>{booked.id}</code></dd>
          </dl>
          <div className="inline">
            <button type="button" className="btn-quiet small" onClick={() => void view.say(`I booked ${booked.id}: ${formatDate(booked.date)} at ${booked.time} for ${booked.partySize}. What else should I know?`)}>
              Ask Claude about it
            </button>
          </div>
        </div>
      </>
    );
  }

  const open = (view.result.data.slots ?? []).filter((s) => s.available);

  async function book() {
    if (!picked || !name.trim()) return;
    setBusy(true); setError(undefined);
    // One key per attempt: a retried or double-sent booking replays instead of booking twice.
    key.current ??= `view-${picked.id}-${Math.random().toString(36).slice(2, 10)}`;
    const r = await view.call<{ reservation: Booked }>("book", {
      date: picked.date, time: picked.time, partySize: args.partySize ?? picked.capacity, name: name.trim(), idempotencyKey: key.current,
      // 3.7.0: the user sees the comment box here, so no offer round.
      ...(comment.trim() && { comment: comment.trim() }), offersShown: true,
    });
    setBusy(false);
    if (!r.success) { setError(r.error); return; }
    const res = unwrap(r.data.reservation);
    setBooked(res);
    void view.context(`The user booked reservation ${res.id} in the view: ${res.date} at ${res.time}, party of ${res.partySize}, name "${res.name}".`);
  }

  return (
    <>
      {head}
      <AvailabilityList slots={open} onBook={(s) => { setPicked(s); key.current = undefined; setError(undefined); }} booking={busy ? picked?.id : undefined} />
      {picked && (
        <div className="view-card stack" style={{ marginTop: 10 }}>
          <strong>{picked.time} · {formatDate(picked.date)}</strong>
          <label className="stack" style={{ gap: 4 }}>
            <span className="muted">Name for the booking</span>
            <input id="guest-name" value={name} maxLength={100} autoComplete="name" onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="stack" style={{ gap: 4 }}>
            <span className="muted">Comment for the restaurant (optional)</span>
            <textarea id="guest-comment" value={comment} maxLength={500} rows={2} placeholder="An occasion, an allergy, a seating wish" onChange={(e) => setComment(e.target.value)} />
          </label>
          <div className="inline">
            <button type="button" className="btn-primary" disabled={busy || !name.trim()} onClick={() => void book()}>{busy ? "Booking…" : "Confirm booking"}</button>
            <button type="button" className="btn-quiet" disabled={busy} onClick={() => setPicked(undefined)}>Back</button>
          </div>
        </div>
      )}
      {error && <div style={{ marginTop: 10 }}><ErrorNote error={error} /></div>}
    </>
  );
}

mount(<AvailabilityView />);
