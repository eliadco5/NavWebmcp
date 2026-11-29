// Ranked search over operations (NavWebMcp 2.8.0). Client-safe and dependency
// free: BM25F over each operation's name, title, tags, description and its
// module's title and description. Agents think in intents ("refund a guest"),
// not module paths; this answers `search({ query })` with ranked results and
// the fields each one matched on.

/** The fields a match can come from, in the order `matchedOn` lists them. */
export const SEARCH_FIELDS = ["name", "title", "tags", "description", "module"] as const;
export type SearchField = (typeof SEARCH_FIELDS)[number];

/** A field's weight: a word in an operation's name says more than one in a sentence. */
const WEIGHT: Record<SearchField, number> = { name: 3, title: 2.5, tags: 2, description: 1, module: 0.75 };

// Common English words that say nothing about which operation is meant.
const STOP = new Set((
  "a an and any are as at be by can could do does did for from get give has have how i i'd i'm in into is it its " +
  "let me my need of on or our please show should so some tell that the their them there this to up us want was " +
  "we what when where which whom will with would you your all just one"
).split(" "));

/** Very light stemming: enough to match "refunds", "refunded" and "refunding" to "refund". */
export function stem(word: string): string {
  const w = word;
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 4 && /(ss|sh|ch|x)es$/.test(w)) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us")) return w.slice(0, -1);
  let s: string | undefined;
  if (w.length > 5 && w.endsWith("ing")) s = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) s = w.slice(0, -2);
  if (s === undefined) return w;
  // "cancelled" → "cancell" → "cancel", "stopped" → "stop"; "billed" stays "bill".
  if (s.length > 4 && /([b-df-hj-np-rtv-y])\1$/.test(s)) s = s.slice(0, -1);
  return s;
}

/** Words of a text: camelCase and snake_case split, lower-cased, stop words dropped, stemmed. */
export function tokenize(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9']+/)
    .map((w) => w.replace(/'s$/, "").replace(/'/g, ""))
    .filter((w) => w.length > 1 && !STOP.has(w))
    .map(stem);
}

export interface SearchDoc {
  /** The operation name; also the result's identity. */
  id: string;
  fields: Partial<Record<SearchField, string>>;
}

export interface RankedHit {
  id: string;
  score: number;
  matchedOn: SearchField[];
}

interface Indexed {
  id: string;
  tf: Map<string, Map<SearchField, number>>;
  /** Weighted length, for BM25's length normalisation. */
  len: number;
}

export interface SearchIndex {
  docs: Indexed[];
  df: Map<string, number>;
  avgLen: number;
}

export function buildIndex(docs: SearchDoc[]): SearchIndex {
  const indexed: Indexed[] = [];
  const df = new Map<string, number>();
  for (const d of docs) {
    const tf = new Map<string, Map<SearchField, number>>();
    let len = 0;
    for (const f of SEARCH_FIELDS) {
      const text = d.fields[f];
      if (!text) continue;
      for (const t of tokenize(text)) {
        let byField = tf.get(t);
        if (!byField) tf.set(t, (byField = new Map()));
        byField.set(f, (byField.get(f) ?? 0) + 1);
        len += WEIGHT[f];
      }
    }
    for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
    indexed.push({ id: d.id, tf, len });
  }
  const avgLen = indexed.reduce((s, d) => s + d.len, 0) / Math.max(1, indexed.length);
  return { docs: indexed, df, avgLen };
}

const K1 = 1.2;
const B = 0.75;

/** BM25F: each query term's weighted term frequency, saturated, times its IDF. */
export function rank(index: SearchIndex, query: string, limit = 10): RankedHit[] {
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0) return [];
  const n = index.docs.length;
  const hits: RankedHit[] = [];
  for (const d of index.docs) {
    let score = 0;
    const matched = new Set<SearchField>();
    for (const t of terms) {
      const byField = d.tf.get(t);
      if (!byField) continue;
      let wtf = 0;
      for (const [f, c] of byField) {
        wtf += WEIGHT[f] * c;
        matched.add(f);
      }
      const df = index.df.get(t) ?? 0;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      score += idf * ((wtf * (K1 + 1)) / (wtf + K1 * (1 - B + (B * d.len) / index.avgLen)));
    }
    if (score > 0) hits.push({ id: d.id, score, matchedOn: SEARCH_FIELDS.filter((f) => matched.has(f)) });
  }
  hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return hits.slice(0, limit);
}
