// View: reservations (listReservations, getReservation). The site's reservation
// list; Cancel… asks the server first and shows its preview, and only Cancel
// reservation sends the one-use confirmationToken (3.0.0: no bare confirm).
import { useState } from "react";
import { ReservationList } from "@/components/ReservationList";
import type { Reservation } from "@/lib/store";
import { ConfirmCard, ErrorNote, FullscreenButton, Header, SiteLink, Skeleton, mount, unwrap, useView, type Confirmation } from "./shared";

type In = { status?: string; reservationId?: string };
type Out = { reservations?: Reservation[]; reservation?: Reservation };
type Err = { code: string; message: string };

function badgeClass(status: string) {
  return status === "cancelled" ? "badge badge-err" : status === "checked-in" ? "badge badge-ok" : "badge badge-read";
}

function ReservationsView() {
  const view = useView<In, Out>("reservations");
  const [override, setOverride] = useState<Reservation[]>();
  const [asking, setAsking] = useState<Record<string, Confirmation>>({});
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, Err>>({});
  const [status, setStatus] = useState<Record<string, string>>({});
  const [refreshing, setRefreshing] = useState(false);

  const r = view.result;
  const single = !!(r?.success && r.data.reservation);
  const list = override ?? (r?.success ? unwrap(r.data.reservation ? [r.data.reservation] : r.data.reservations ?? []) : []);
  const title = single ? "Reservation" : "Reservations";

  async function refresh() {
    setRefreshing(true);
    const res = await view.call<Out>("listReservations", view.input?.status ? { status: view.input.status } : {});
    setRefreshing(false);
    if (res.success) { setOverride(unwrap(res.data.reservations ?? [])); setStatus({}); }
  }

  /** First call without approval: the server answers CONFIRMATION_REQUIRED with
   *  what it would do and a token bound to these exact arguments. */
  async function askCancel(id: string) {
    setBusy((b) => ({ ...b, [id]: true }));
    setErrors(({ [id]: _drop, ...e }) => e);
    const res = await view.call("cancelReservation", { reservationId: id });
    setBusy((b) => ({ ...b, [id]: false }));
    const conf = !res.success ? res.error.confirmation : undefined;
    if (conf?.token) setAsking((a) => ({ ...a, [id]: conf }));
    else if (!res.success) setErrors((e) => ({ ...e, [id]: res.error }));
  }

  async function confirmCancel(id: string) {
    const conf = asking[id];
    if (!conf) return;
    setBusy((b) => ({ ...b, [id]: true }));
    const res = await view.call("cancelReservation", { reservationId: id, confirmationToken: conf.token });
    setBusy((b) => ({ ...b, [id]: false }));
    setAsking(({ [id]: _drop, ...a }) => a);
    if (res.success) {
      setStatus((s) => ({ ...s, [id]: "cancelled" }));
      void view.context(`The user cancelled reservation ${id} in the view, after reading the server's preview.`);
    } else setErrors((e) => ({ ...e, [id]: res.error }));
  }

  const head = (
    <Header title={title} sub={!single && r?.success ? `${list.length} ${list.length === 1 ? "reservation" : "reservations"}` : undefined}>
      {!single && r?.success && <button type="button" className="btn-quiet" disabled={refreshing} onClick={() => void refresh()}>{refreshing ? "Refreshing…" : "Refresh"}</button>}
      <SiteLink view={view} />
      <FullscreenButton view={view} />
    </Header>
  );
  if (!r) return <>{head}<Skeleton label="Loading reservations" /></>;
  if (!r.success) return <>{head}<ErrorNote error={r.error} /></>;

  return (
    <>
      {head}
      <ReservationList
        reservations={list}
        action={(res) => {
          const s = status[res.id] ?? res.status;
          return (
            <span className="inline">
              <span className={badgeClass(s)}>{s}</span>
              {s === "pending" && !asking[res.id] && (
                <button type="button" className="btn-danger small" disabled={busy[res.id]} onClick={() => void askCancel(res.id)}>
                  {busy[res.id] ? "Checking…" : "Cancel…"}
                </button>
              )}
            </span>
          );
        }}
      />
      {list.filter((res) => asking[res.id] || errors[res.id]).map((res) => (
        <div key={res.id} style={{ marginTop: 10 }}>
          {asking[res.id] && (
            <ConfirmCard confirmation={asking[res.id]} busy={busy[res.id]} approveLabel="Cancel reservation"
              onApprove={() => void confirmCancel(res.id)} onDismiss={() => setAsking(({ [res.id]: _d, ...a }) => a)} />
          )}
          {errors[res.id] && <ErrorNote error={errors[res.id]} />}
        </div>
      ))}
    </>
  );
}

mount(<ReservationsView />);
