import type { AttachmentKind } from "@navwebmcp/bug-reporter/schema";

// Binary attachments of bug reports (screenshots, rrweb replay, screen video).
// Kept apart from the reports themselves: reports are small and listed often,
// these are megabytes and read only when someone opens a report.

export const ATTACHMENT_RULES: Record<AttachmentKind, { maxBytes: number; mimes: RegExp }> = {
  screenshot: { maxBytes: 1_000_000, mimes: /^image\/(jpeg|png)$/ },
  before: { maxBytes: 1_000_000, mimes: /^image\/(jpeg|png)$/ },
  after: { maxBytes: 1_000_000, mimes: /^image\/(jpeg|png)$/ },
  /** gzip-compressed JSON array of rrweb events */
  replay: { maxBytes: 3_500_000, mimes: /^application\/(gzip|json)$/ },
  /** Under Vercel's 4.5 MB request body limit. */
  video: { maxBytes: 4_000_000, mimes: /^video\/webm$/ },
};

export interface Attachment { mime: string; data: Buffer }

/** Where attachments are kept. Methods may be sync or async. */
export interface AttachmentStore {
  put(reportId: string, kind: AttachmentKind, att: Attachment): Promise<void> | void;
  get(reportId: string, kind: AttachmentKind): Promise<Attachment | null> | Attachment | null;
  delete(reportId: string, kinds: readonly AttachmentKind[]): Promise<void> | void;
}

/** Why an attachment is refused, or null when it's fine. */
export function checkAttachment(kind: AttachmentKind, mime: string, bytes: number): string | null {
  const rule = ATTACHMENT_RULES[kind];
  if (!rule.mimes.test(mime)) return `Unsupported type ${mime || "(none)"} for ${kind}.`;
  if (bytes === 0) return "Empty attachment.";
  if (bytes > rule.maxBytes) return `${kind} is ${bytes} bytes; the limit is ${rule.maxBytes}.`;
  return null;
}

export const DEFAULT_MEMORY_CAP_BYTES = 50_000_000;

/** 3.13.2: the attachment store has no room; nothing was evicted for it. */
export class AttachmentStoreFull extends Error {
  constructor(public capBytes: number) {
    super(`The attachment store is full (${capBytes} bytes); nothing was evicted for this one.`);
    this.name = "AttachmentStoreFull";
  }
}

/** The in-memory store: synchronous, plus bytes() in use. */
export interface MemoryAttachmentStore extends AttachmentStore {
  put(reportId: string, kind: AttachmentKind, att: Attachment): void;
  get(reportId: string, kind: AttachmentKind): Attachment | null;
  delete(reportId: string, kinds: readonly AttachmentKind[]): void;
  bytes(): number;
}

/** In-process store with a total-size cap; when full, new attachments are
 *  refused (AttachmentStoreFull), never others evicted (3.13.2).
 *  Fine for one instance and for tests. Lost on restart. */
export function memoryAttachmentStore(opts: { capBytes?: number } = {}): MemoryAttachmentStore {
  const cap = opts.capBytes ?? DEFAULT_MEMORY_CAP_BYTES;
  const map = new Map<string, Attachment>();
  let bytes = 0;
  const key = (id: string, kind: AttachmentKind) => `${id}:${kind}`;
  const drop = (k: string) => {
    const v = map.get(k);
    if (v) { bytes -= v.data.length; map.delete(k); }
  };
  return {
    put(id, kind, att) {
      const k = key(id, kind);
      // 3.13.2 (scan 2026-12-25): a full store refuses the new attachment; it
      // never evicts another report's (one reporter could push out everyone's).
      // Replacing this report's own attachment of the same kind is fine.
      const replaced = map.get(k)?.data.length ?? 0;
      if (bytes - replaced + att.data.length > cap) throw new AttachmentStoreFull(cap);
      drop(k);
      map.set(k, att);
      bytes += att.data.length;
    },
    get: (id, kind) => map.get(key(id, kind)) ?? null,
    delete(id, kinds) {
      for (const kind of kinds) drop(key(id, kind));
    },
    bytes: () => bytes,
  };
}

/** The node-redis v4 calls this store makes. Pass your own client. */
export interface RedisLike {
  set(key: string, value: string, opts: { EX: number }): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(keys: string[]): Promise<unknown>;
}

export interface RedisAttachmentStoreOptions {
  /** The client, or null when Redis isn't configured or is unavailable right now;
   *  then `fallback` is used. Called per operation. */
  client: () => Promise<RedisLike | null> | RedisLike | null;
  /** Redis key for one attachment. Default "bugatt:<reportId>:<kind>". */
  key?: (reportId: string, kind: AttachmentKind) => string;
  /** Default 7 days. */
  ttlSeconds?: number;
  /** Used when client() gives null. Default: an in-memory store. */
  fallback?: AttachmentStore;
}

/** One Redis key per attachment, with a TTL. mime and bytes go in one value,
 *  so a put or get is atomic per attachment. */
export function redisAttachmentStore(opts: RedisAttachmentStoreOptions): AttachmentStore {
  const key = opts.key ?? ((id, kind) => `bugatt:${id}:${kind}`);
  const ttl = opts.ttlSeconds ?? 7 * 24 * 60 * 60;
  const fallback = opts.fallback ?? memoryAttachmentStore();
  return {
    async put(id, kind, att) {
      const redis = await opts.client();
      if (!redis) return fallback.put(id, kind, att);
      await redis.set(key(id, kind), JSON.stringify({ mime: att.mime, b64: att.data.toString("base64") }), { EX: ttl });
    },
    async get(id, kind) {
      const redis = await opts.client();
      if (!redis) return fallback.get(id, kind);
      const raw = await redis.get(key(id, kind));
      if (!raw) return null;
      const { mime, b64 } = JSON.parse(raw) as { mime: string; b64: string };
      return { mime, data: Buffer.from(b64, "base64") };
    },
    async delete(id, kinds) {
      const redis = await opts.client();
      if (!redis) return fallback.delete(id, kinds);
      await redis.del(kinds.map((k) => key(id, k)));
    },
  };
}
