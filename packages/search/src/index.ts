// @navwebmcp/search: a small BM25F ranker over named, weighted fields.
// Dependency free, runs in the browser and in Node.
//
// Each document has a few named fields (a title, tags, a description, ...),
// each with a weight: a word in a title says more than one in a sentence.
// `rank()` answers a free-text query with the best documents first, and for
// each the fields the query's words matched on. Words are split on camelCase
// and snake_case, lower-cased, stripped of common English stop words, and
// lightly stemmed ("refunds", "refunded", "refunding" all match "refund").
//
// Extracted from NavWebMcp 2.8.0's search({ query }), which ranks operations
// by name, title, tags, description and module.

/** Field name → weight. The order of the keys is the order `matchedOn` lists fields. */
export type FieldWeights<F extends string = string> = Readonly<Record<F, number>>;

export interface SearchDoc<F extends string = string> {
  /** The document's identity; returned as the hit's `id`. */
  id: string;
  fields: Partial<Record<F, string>>;
}

export interface RankedHit<F extends string = string> {
  id: string;
  score: number;
  /** The fields any query word matched on, in the order of the weights. */
  matchedOn: F[];
}

export interface IndexOptions {
  /** Words ignored in documents and queries. Default: DEFAULT_STOP_WORDS. */
  stopWords?: ReadonlySet<string>;
  /** BM25 term-frequency saturation (default 1.2) and length normalisation (default 0.75). */
  k1?: number;
  b?: number;
}

interface Indexed<F extends string> {
  id: string;
  tf: Map<string, Map<F, number>>;
  /** Weighted length, for BM25's length normalisation. */
  len: number;
}

export interface SearchIndex<F extends string = string> {
  readonly fields: readonly F[];
  readonly weights: FieldWeights<F>;
  readonly docs: Indexed<F>[];
  readonly df: Map<string, number>;
  readonly avgLen: number;
  readonly stopWords: ReadonlySet<string>;
  readonly k1: number;
  readonly b: number;
}

/** Common English words that say nothing about which document is meant. */
export const DEFAULT_STOP_WORDS: ReadonlySet<string> = new Set((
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
export function tokenize(text: string, stopWords: ReadonlySet<string> = DEFAULT_STOP_WORDS): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9']+/)
    .map((w) => w.replace(/'s$/, "").replace(/'/g, ""))
    .filter((w) => w.length > 1 && !stopWords.has(w))
    .map(stem);
}

/** Index `docs` for ranking by the given field weights. */
export function buildIndex<F extends string>(docs: SearchDoc<F>[], weights: FieldWeights<F>, options: IndexOptions = {}): SearchIndex<F> {
  const fields = Object.keys(weights) as F[];
  const stopWords = options.stopWords ?? DEFAULT_STOP_WORDS;
  const indexed: Indexed<F>[] = [];
  const df = new Map<string, number>();
  for (const d of docs) {
    const tf = new Map<string, Map<F, number>>();
    let len = 0;
    for (const f of fields) {
      const text = d.fields[f];
      if (!text) continue;
      for (const t of tokenize(text, stopWords)) {
        let byField = tf.get(t);
        if (!byField) tf.set(t, (byField = new Map()));
        byField.set(f, (byField.get(f) ?? 0) + 1);
        len += weights[f];
      }
    }
    for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
    indexed.push({ id: d.id, tf, len });
  }
  const avgLen = indexed.reduce((s, d) => s + d.len, 0) / Math.max(1, indexed.length);
  return { fields, weights, docs: indexed, df, avgLen, stopWords, k1: options.k1 ?? 1.2, b: options.b ?? 0.75 };
}

/** BM25F: each query term's weighted term frequency, saturated, times its IDF. Best first, ties by id. */
export function rank<F extends string>(index: SearchIndex<F>, query: string, limit = 10): RankedHit<F>[] {
  const terms = [...new Set(tokenize(query, index.stopWords))];
  if (terms.length === 0) return [];
  const { k1, b, weights } = index;
  const n = index.docs.length;
  const hits: RankedHit<F>[] = [];
  for (const d of index.docs) {
    let score = 0;
    const matched = new Set<F>();
    for (const t of terms) {
      const byField = d.tf.get(t);
      if (!byField) continue;
      let wtf = 0;
      for (const [f, c] of byField) {
        wtf += weights[f] * c;
        matched.add(f);
      }
      const df = index.df.get(t) ?? 0;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      score += idf * ((wtf * (k1 + 1)) / (wtf + k1 * (1 - b + (b * d.len) / index.avgLen)));
    }
    if (score > 0) hits.push({ id: d.id, score, matchedOn: index.fields.filter((f) => matched.has(f)) });
  }
  hits.sort((x, y) => y.score - x.score || x.id.localeCompare(y.id));
  return hits.slice(0, limit);
}
