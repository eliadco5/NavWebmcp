// node examples/run.mjs — rank a small help centre.
import { buildIndex, rank } from "@navwebmcp/search";

const WEIGHTS = { title: 3, tags: 2, body: 1 };
const articles = [
  { id: "reset-password", fields: { title: "Reset your password", tags: "account login sign in", body: "Can't log in? Use the link on the sign-in page to choose a new password." } },
  { id: "refunds", fields: { title: "Refunds", tags: "billing payments", body: "Get your money back: we refund orders cancelled within 14 days, to the card you paid with." } },
  { id: "cancel-order", fields: { title: "Cancel an order", tags: "orders", body: "Orders can be cancelled until they ship." } },
  { id: "shipping", fields: { title: "Shipping times", tags: "orders delivery", body: "Most orders arrive in 3 to 5 working days." } },
];
const index = buildIndex(articles, WEIGHTS);

for (const q of ["I can't log in", "how do I get my money back?", "cancelled my order, refund?", "when will it arrive"]) {
  const hits = rank(index, q, 3).map((h) => `${h.id} (${h.score.toFixed(2)}, ${h.matchedOn.join("+")})`);
  console.log(`${q.padEnd(30)} → ${hits.join(", ") || "no match"}`);
}
