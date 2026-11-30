// View: availability (searchAvailability). Pick an open slot, then book it with
// `book` through the host; the result is a confirmation card.
"use strict";

const state = { input: {}, slots: [], picked: null, name: "", booking: false, booked: null, error: null, loading: true };

function render() {
  const { date, partySize } = state.input;
  const head = [
    el("h1", null, "Book a table"),
    el("p", { class: "sub" }, [date ? formatDate(date) : "", partySize ? ` · party of ${partySize}` : ""].join("")),
  ];
  if (state.loading) return mount(...head, el("p", { class: "muted" }, "Looking for open slots…"));
  if (state.booked) return mount(...head, confirmation(state.booked));

  const open = state.slots.filter((s) => s.available);
  if (open.length === 0) {
    return mount(...head, state.error ? errorNote(state.error) : el("p", { class: "muted" }, "No open slots for this party on this day."));
  }

  const slots = el("div", { class: "grid", role: "group", "aria-label": "Open slots" },
    open.map((s) => el("button", {
      class: "slot", type: "button", "aria-pressed": state.picked === s.id ? "true" : "false",
      onclick: () => { state.picked = s.id; state.key = null; state.error = null; render(); },
    }, s.time)));

  const nameInput = el("input", {
    id: "guest-name", value: state.name, maxlength: 100, placeholder: "Name for the booking", autocomplete: "name",
    oninput: (e) => { state.name = e.target.value; bookBtn.disabled = !canBook(); },
  });
  const bookBtn = el("button", { class: "primary", type: "button", disabled: !canBook(), onclick: book },
    state.booking ? "Booking…" : "Book");

  mount(...head, slots,
    el("div", { class: "row", style: "margin-top:12px" },
      el("label", { for: "guest-name", class: "muted" }, "Name"), nameInput, bookBtn),
    state.error ? errorNote(state.error) : null);
}

function canBook() {
  return !!state.picked && state.name.trim().length > 0 && !state.booking;
}

async function book() {
  const slot = state.slots.find((s) => s.id === state.picked);
  if (!slot || !canBook()) return;
  state.booking = true; state.error = null; render();
  // One key per attempt: a retried or double-sent booking replays instead of booking twice.
  state.key = state.key || `view-${slot.id}-${Math.random().toString(36).slice(2, 10)}`;
  const r = await App.call("book", { date: slot.date, time: slot.time, partySize: state.input.partySize, name: state.name.trim(), idempotencyKey: state.key });
  state.booking = false;
  if (!r.success) { state.error = r.error; return render(); }
  state.booked = r.data.reservation;
  render();
  App.context(`The user booked reservation ${state.booked.id} in the view: ${state.booked.date} at ${state.booked.time}, party of ${state.booked.partySize}, name "${text(state.booked.name)}".`);
}

function confirmation(r) {
  return el("div", { class: "card" },
    el("div", { class: "row" }, el("h2", { style: "margin:0" }, "Booked"), el("span", { class: "badge" }, r.status)),
    el("dl", { class: "kv", style: "margin-top:8px" },
      el("dt", null, "Name"), el("dd", { class: isUntrusted(r.name) ? "untrusted" : null }, text(r.name)),
      el("dt", null, "When"), el("dd", null, `${formatDate(r.date)} at ${r.time}`),
      el("dt", null, "Party"), el("dd", null, String(r.partySize)),
      el("dt", null, "Reference"), el("dd", null, el("code", null, r.id))));
}

App.start({
  name: "navwebmcp-availability",
  onInput: (args) => { state.input = args; render(); },
  onResult: (r) => {
    state.loading = false;
    if (r.success) state.slots = (r.data && r.data.slots) || [];
    else state.error = r.error;
    render();
  },
  onCancel: () => { state.loading = false; state.error = { code: "CANCELLED", message: "The search was cancelled." }; render(); },
}).then(async () => {
  // Prefill the booking name with the signed-in user's (always-on getContext).
  const ctx = await App.call("getContext", {});
  if (ctx.success && ctx.data && ctx.data.user && !state.name) { state.name = text(ctx.data.user.displayName); render(); }
});
render();
