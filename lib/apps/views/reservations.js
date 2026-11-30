// View: reservations (listReservations, getReservation). One card per
// reservation; Cancel asks the server first, shows its preview, and only the
// user's second click sends the confirmationToken (3.0.0: no bare confirm).
"use strict";

const state = { loading: true, reservations: [], single: false, error: null, asking: {}, busy: {}, errors: {} };

function render() {
  if (state.loading) return mount(el("h1", null, "Reservations"), el("p", { class: "muted" }, "Loading…"));
  if (state.error) return mount(el("h1", null, "Reservations"), errorNote(state.error));
  const list = state.reservations;
  const head = el("div", { class: "row", style: "justify-content:space-between" },
    el("div", null,
      el("h1", null, state.single ? "Reservation" : "Reservations"),
      el("p", { class: "sub" }, state.single ? "" : `${list.length} ${list.length === 1 ? "reservation" : "reservations"}`)),
    state.single ? null : el("button", { type: "button", onclick: refresh }, "Refresh"));
  if (list.length === 0) return mount(head, el("p", { class: "muted" }, "Nothing booked."));
  mount(head, el("div", { class: "cards" }, list.map(card)));
}

function card(r) {
  const ask = state.asking[r.id];
  const busy = state.busy[r.id];
  const canCancel = r.status === "pending";
  return el("div", { class: "card" },
    el("div", { class: "row", style: "justify-content:space-between" },
      el("strong", { class: isUntrusted(r.name) ? "untrusted" : null }, text(r.name)),
      el("span", { class: "badge" }, r.status)),
    el("div", { class: "muted", style: "margin-top:2px" },
      [r.date ? formatDate(r.date) : "", r.time ? ` at ${r.time}` : "", ` · party of ${r.partySize}`].join("")),
    el("div", { class: "muted", style: "font-size:12px" }, el("code", null, r.id)),
    ask
      ? el("div", { class: "note" },
        el("div", null, ask.summary),
        el("div", { class: "row", style: "margin-top:8px" },
          el("button", { class: "danger", type: "button", disabled: busy, onclick: () => confirmCancel(r) }, busy ? "Cancelling…" : "Cancel reservation"),
          el("button", { type: "button", disabled: busy, onclick: () => { delete state.asking[r.id]; render(); } }, "Keep it")))
      : canCancel
        ? el("div", { class: "row", style: "margin-top:8px" },
          el("button", { type: "button", disabled: busy, onclick: () => askCancel(r) }, busy ? "Checking…" : "Cancel…"))
        : null,
    state.errors[r.id] ? errorNote(state.errors[r.id]) : null);
}

/** First call without approval: the server answers CONFIRMATION_REQUIRED with
 *  what it would do and a token bound to these exact arguments. */
async function askCancel(r) {
  state.busy[r.id] = true; delete state.errors[r.id]; render();
  const res = await App.call("cancelReservation", { reservationId: r.id });
  state.busy[r.id] = false;
  const conf = !res.success && res.error && res.error.confirmation;
  if (conf && conf.token) state.asking[r.id] = { token: conf.token, summary: text(conf.preview && conf.preview.summary) };
  else if (!res.success) state.errors[r.id] = res.error;
  render();
}

async function confirmCancel(r) {
  const ask = state.asking[r.id];
  if (!ask) return;
  state.busy[r.id] = true; render();
  const res = await App.call("cancelReservation", { reservationId: r.id, confirmationToken: ask.token });
  state.busy[r.id] = false;
  delete state.asking[r.id];
  if (res.success) {
    r.status = "cancelled";
    App.context(`The user cancelled reservation ${r.id} in the view, after reading the server's preview.`);
  } else {
    state.errors[r.id] = res.error;
  }
  render();
}

async function refresh() {
  const res = await App.call("listReservations", App.input && App.input.status ? { status: App.input.status } : {});
  if (res.success) { state.reservations = res.data.reservations || []; state.error = null; }
  else state.error = res.error;
  render();
}

App.start({
  name: "navwebmcp-reservations",
  onResult: (r) => {
    state.loading = false;
    if (!r.success) state.error = r.error;
    else if (r.data && r.data.reservation) { state.single = true; state.reservations = [r.data.reservation]; }
    else state.reservations = (r.data && r.data.reservations) || [];
    render();
  },
  onCancel: () => { state.loading = false; state.error = { code: "CANCELLED", message: "The call was cancelled." }; render(); },
});
render();
