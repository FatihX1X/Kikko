import { lookup } from "node:dns/promises";
import { request, type RequestOptions } from "node:https";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

/**
 * Opening links from the relayer's own servers: the x402 tools of the hosted
 * Kikko for Claude, and the documents that describe a sign-in client. Only
 * public https addresses are reached, never the relayer's own network.
 */

/** The eight 16-bit groups of an IPv6 address, or null when it is not one. */
function groups(ip: string): number[] | null {
  let host: string;
  try {
    // The URL parser writes every form of an address (mixed, hex, zeros) the same way.
    host = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const [head, tail] = host.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = tail === undefined ? 0 : 8 - left.length - right.length;
  const all = [...left, ...Array<string>(zeros).fill("0"), ...right].map((g) => parseInt(g, 16));
  return all.length === 8 && all.every((g) => g >= 0 && g <= 0xffff) ? all : null;
}

/** True for every address that is not plainly on the public internet: loopback, private, link-local, shared, multicast, reserved. */
export function isPrivateAddress(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(v) === 6) {
    const g = groups(v);
    if (!g) return true;
    // An IPv4 address written as IPv6 (::ffff:a.b.c.d) is judged as itself.
    if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
      return isPrivateAddress(`${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`);
    }
    // Only 2000::/3 is handed out for public use; loopback, local, multicast and NAT64 are all outside it.
    if (g[0] < 0x2000 || g[0] > 0x3fff) return true;
    return (
      g[0] === 0x2002 || // 6to4, which wraps an IPv4 address
      (g[0] === 0x2001 && g[1] < 0x0200) || // Teredo and other protocol ranges
      (g[0] === 0x2001 && g[1] === 0x0db8) || // documentation
      g[0] === 0x3fff // documentation
    );
  }
  if (isIP(v) !== 4) return true;
  const [a, b, c] = v.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

export interface PinnedAddress {
  address: string;
  family: 4 | 6;
}

type Lookup = (host: string) => Promise<{ address: string }[]>;
const systemLookup: Lookup = (host) => lookup(host, { all: true, verbatim: true });

/** Checks a link and picks the public address to reach it at; throws when it is not a plain public https link. */
export async function resolvePublic(url: URL, find: Lookup = systemLookup): Promise<PinnedAddress> {
  if (url.protocol !== "https:") throw new Error("Only https:// links can be opened");
  if (url.username || url.password) throw new Error("Links with a user name or password cannot be opened");
  if (url.port && url.port !== "443") throw new Error("Only links on the standard https port can be opened");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : (await find(host)).map((a) => a.address);
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) throw new Error("That link is not on the public internet");
  // IPv4 first: not every host the relayer runs on has IPv6.
  const address = addresses.find((a) => isIP(a) === 4) ?? addresses[0];
  return { address, family: isIP(address) as 4 | 6 };
}

/** Request options that connect to exactly `pin`, whatever the name resolves to by then; the certificate is still checked for the name. */
export function pinnedOptions(url: URL, pin: PinnedAddress, init: RequestInit): RequestOptions {
  const headers: Record<string, string> = { "accept-encoding": "identity", "user-agent": "Kikko" };
  new Headers(init.headers).forEach((value, name) => (headers[name] = value));
  return {
    protocol: "https:",
    hostname: url.hostname.replace(/^\[|\]$/g, ""),
    path: `${url.pathname}${url.search}`,
    method: init.method ?? "GET",
    headers,
    agent: false,
    lookup: ((_host: string, options: { all?: boolean }, done: (...args: unknown[]) => void) =>
      options.all ? done(null, [pin]) : done(null, pin.address, pin.family)) as RequestOptions["lookup"],
  };
}

function toResponse(res: IncomingMessage): Response {
  const headers = new Headers();
  for (let i = 0; i < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
  const encoding = (res.headers["content-encoding"] ?? "").trim().toLowerCase();
  const unzip =
    encoding === "gzip" || encoding === "x-gzip"
      ? createGunzip()
      : encoding === "deflate"
        ? createInflate()
        : encoding === "br"
          ? createBrotliDecompress()
          : null;
  let body: Readable = res;
  if (unzip) {
    res.on("error", (e) => unzip.destroy(e));
    unzip.on("close", () => res.destroy());
    body = res.pipe(unzip);
    headers.delete("content-encoding");
    headers.delete("content-length");
  }
  const status = res.statusCode ?? 502;
  if (status < 200 || [204, 205, 304].includes(status)) {
    res.resume();
    return new Response(null, { status: status < 200 ? 502 : status, headers });
  }
  return new Response(Readable.toWeb(body) as ReadableStream<Uint8Array>, { status, headers });
}

/**
 * Fetches a public https link: no private addresses, no credentials in it,
 * no redirects, 20 seconds at most (`timeoutMs`). It connects to the address
 * that was checked, so a name that changes its answer in between leads
 * nowhere else. Read the body with a size limit.
 */
export async function publicFetch(url: URL, init: RequestInit, timeoutMs = 20_000): Promise<Response> {
  const signal = AbortSignal.timeout(timeoutMs);
  const pin = await resolvePublic(url);
  const res = await new Promise<Response>((resolve, reject) => {
    const req = request({ ...pinnedOptions(url, pin, init), signal }, (r) => {
      try {
        resolve(toResponse(r));
      } catch (e) {
        r.destroy();
        reject(e as Error);
      }
    });
    req.on("error", (e) => reject(signal.aborted ? new Error("The link took too long to answer") : e));
    req.end(typeof init.body === "string" ? init.body : undefined);
  });
  if (res.status >= 300 && res.status < 400) {
    void res.body?.cancel().catch(() => undefined);
    throw new Error("The link redirects elsewhere; use the address it leads to");
  }
  return res;
}
