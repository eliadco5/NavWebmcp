# @navwebmcp/search

A small BM25F ranker for a few hundred to a few thousand documents, each with some named fields that you weight. It returns the best matches first, and for each one the fields the query matched on. It has no dependencies, runs in the browser and in Node, and is about 2 kB gzipped.

```bash
npm install @navwebmcp/search
```

## Use

```ts
import { buildIndex, rank } from "@navwebmcp/search";

// Field weights; their order is the order `matchedOn` lists fields.
const WEIGHTS = { title: 3, tags: 2, body: 1 } as const;

const index = buildIndex([
  { id: "refund", fields: { title: "Issue a refund", tags: "finance payments", body: "Give money back to a guest." } },
  { id: "book",   fields: { title: "Book a table", body: "Reserve a slot for a party." } },
], WEIGHTS);

rank(index, "refund a guest");
// → [{ id: "refund", score: 1.69…, matchedOn: ["title", "body"] }]
```

Words are split on camelCase and snake_case, lower-cased, and stripped of common English stop words ("show me", "please", …). They're also lightly stemmed, so "refunds", "refunded" and "refunding" all match "refund". Ties are broken by `id`, so results are stable. Build the index once and rank many queries against it.

NavWebMcp uses it for `search({ query })`, ranking operations by name, title, tags, description and module. On its query set, the ranker puts the right operation first 97 % of the time.

## API

| Export | |
|---|---|
| `buildIndex(docs, weights, { stopWords?, k1?, b? })` | Index `{ id, fields }` documents. `k1` (1.2) and `b` (0.75) are the usual BM25 parameters |
| `rank(index, query, limit = 10)` | `{ id, score, matchedOn }[]`, best first |
| `tokenize(text, stopWords?)`, `stem(word)` | The text processing, if you want it elsewhere |
| `DEFAULT_STOP_WORDS` | The stop words, a `Set` you can extend |

## Example

`node examples/run.mjs` indexes a small help centre and ranks a few questions.

Part of [NavWebMcp](https://github.com/eliadco5/NavWebmcp). MIT.
