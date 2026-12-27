// Outbound requests to URLs someone else chose (NavWebMcp 3.4.0). Server-only.
//
// Used for OAuth client metadata documents (2.12.0) and webhook deliveries
// (3.4.0). The rules are the MCP Events spec's for webhooks:
// - https only;
// - the host's address must be globally routable: private, loopback,
//   link-local, CGNAT, multicast and reserved ranges are refused;
// - the check runs inside the connection's own DNS lookup, so the socket
//   connects to exactly the address that was checked (no DNS-rebinding window
//   between a check and a second resolution). The original hostname still
//   goes in the Host header and the TLS SNI;
// - redirects are never followed (a redirect could point inside);
// - a timeout and a cap on the response body.
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";

/** Why a request failed, in the Events spec's categories (plus "blocked"). */
export type FetchFailure = "connection_refused" | "timeout" | "tls_error" | "blocked";

export class GuardedFetchError extends Error {
  constructor(readonly reason: FetchFailure, message: string) {
    super(message);
  }
}

export interface GuardedResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface GuardedRequest {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  /** Default 3000 ms. */
  timeoutMs?: number;
  /** Default 64 KB; a longer body is cut there. */
  maxBytes?: number;
}

/** The eight 16-bit groups of an IPv6 address (any textual form: "::" runs,
 *  an embedded dotted IPv4 tail, a zone id), or null when it isn't one. */
function ipv6Groups(ip: string): number[] | null {
  let v = ip.toLowerCase().split("%")[0];
  if (!net.isIPv6(v)) return null;
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(v);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    v = v.slice(0, dotted.index) + ((a << 8) | b).toString(16) + ":" + ((c << 8) | d).toString(16);
  }
  const [head, tail] = v.split("::");
  const h = head ? head.split(":") : [];
  const t = tail === undefined ? [] : tail ? tail.split(":") : [];
  const fill = tail === undefined ? [] : Array<string>(8 - h.length - t.length).fill("0");
  const groups = [...h, ...fill, ...t].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

/** Not globally routable (IANA special-purpose registries, the common ranges). */
export function privateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0)
      || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  // Decode the bytes, not the text: URL parsing turns ::ffff:127.0.0.1 into ::ffff:7f00:1.
  const g = ipv6Groups(ip);
  if (!g) return true; // not an address we can read: never "public"
  const first = g[0];
  if (g.slice(0, 5).every((x) => x === 0)) {
    // ::ffff:a.b.c.d (IPv4-mapped): the embedded IPv4 decides. Other ::/96 (::, ::1, the
    // deprecated IPv4-compatible form) are reserved.
    if (g[5] === 0xffff) return privateAddress(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
    return true;
  }
  return (first & 0xfe00) === 0xfc00 // fc00::/7 unique local
    || (first & 0xffc0) === 0xfe80 // fe80::/10 link-local
    || (first & 0xffc0) === 0xfec0 // fec0::/10 site-local (deprecated)
    || (first & 0xff00) === 0xff00 // ff00::/8 multicast
    || (first === 0x64 && g[1] === 0xff9b) // 64:ff9b::/96 NAT64 (and 64:ff9b:1::/48)
    || (first === 0x2001 && g[1] === 0x0db8); // 2001:db8::/32 documentation
}

/** Test and local-development escape hatch: origins (e.g. "http://127.0.0.1:4100")
 *  allowed despite the rules above. Never honoured in production. */
function insecureAllowed(url: URL): boolean {
  if (process.env.VERCEL_ENV === "production") return false;
  const list = (process.env.NAVWEBMCP_INSECURE_OUTBOUND_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.includes(url.origin);
}

declare global {
  // eslint-disable-next-line no-var
  var __guardedFetch: ((url: URL, req: GuardedRequest) => Promise<GuardedResponse>) | undefined; // tests answer in-process
}

/** Whether a URL may be requested at all (scheme and literal address), before any I/O. */
export function checkUrl(url: URL): void {
  if (insecureAllowed(url)) return;
  if (url.protocol !== "https:") throw new GuardedFetchError("blocked", "Only https URLs are allowed.");
  if (url.username || url.password) throw new GuardedFetchError("blocked", "URLs with credentials are not allowed.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) && privateAddress(host)) throw new GuardedFetchError("blocked", "The host is not a public address.");
}

/** A DNS lookup that refuses private answers: the socket connects to what it returns. */
function pinnedLookup(allowPrivate: boolean): net.LookupFunction {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, "", 4);
      const list = addresses as dns.LookupAddress[];
      if (!list.length) return callback(Object.assign(new Error("no address"), { code: "ENOTFOUND" }), "", 4);
      if (!allowPrivate && list.some((a) => privateAddress(a.address))) {
        return callback(Object.assign(new Error("The host is not a public address."), { code: "EBLOCKED" }), "", 4);
      }
      if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, [list[0]]);
      callback(null, list[0].address, list[0].family);
    });
  };
}

function classify(err: NodeJS.ErrnoException): GuardedFetchError {
  const code = err.code ?? "";
  if (code === "EBLOCKED") return new GuardedFetchError("blocked", err.message);
  if (code === "ETIMEDOUT" || code === "ABORT_ERR") return new GuardedFetchError("timeout", "The endpoint didn't answer in time.");
  if (/CERT|SSL|TLS|ERR_TLS|UNABLE_TO_VERIFY|SELF_SIGNED|EPROTO/i.test(code + " " + err.message)) return new GuardedFetchError("tls_error", "TLS failed.");
  return new GuardedFetchError("connection_refused", "The endpoint couldn't be reached.");
}

/** One request under the rules above. Never follows a redirect: a 3xx comes back as is. */
export async function guardedRequest(url: URL, req: GuardedRequest = {}): Promise<GuardedResponse> {
  if (globalThis.__guardedFetch) return globalThis.__guardedFetch(url, req);
  checkUrl(url);
  const allowPrivate = insecureAllowed(url);
  const timeoutMs = req.timeoutMs ?? 3000;
  const maxBytes = req.maxBytes ?? 64 * 1024;
  const lib = url.protocol === "http:" ? http : https;
  return new Promise<GuardedResponse>((resolve, reject) => {
    const r = lib.request(url, {
      method: req.method ?? "GET",
      headers: { ...(req.body !== undefined && { "content-length": String(Buffer.byteLength(req.body)) }), ...req.headers },
      lookup: pinnedLookup(allowPrivate),
      agent: false,
      timeout: timeoutMs,
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        if (size >= maxBytes) return;
        chunks.push(c.subarray(0, maxBytes - size));
        size += c.length;
        if (size >= maxBytes) res.destroy();
      });
      const done = () => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(", ") : v;
        resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks).toString("utf8") });
      };
      res.on("end", done);
      res.on("close", done);
      res.on("error", done);
    });
    const deadline = setTimeout(() => r.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })), timeoutMs);
    r.on("timeout", () => r.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    r.on("error", (err) => { clearTimeout(deadline); reject(classify(err as NodeJS.ErrnoException)); });
    r.on("close", () => clearTimeout(deadline));
    if (req.body !== undefined) r.write(req.body);
    r.end();
  });
}
