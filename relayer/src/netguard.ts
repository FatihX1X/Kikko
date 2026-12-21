import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Fetching links for the hosted Kikko for Claude: its x402 tools open web
 * links a user names, from the relayer's own servers. Only public https
 * addresses are reached, never the relayer's own network.
 */

/** True for loopback, private, link-local, shared, multicast and reserved addresses. */
export function isPrivateAddress(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(v) === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
    if (mapped) return isPrivateAddress(mapped[1]);
    if (v === "::" || v === "::1") return true;
    // fc00::/7 unique local, fe80::/10 link-local, ff00::/8 multicast, 64:ff9b:: NAT64.
    return /^(f[cd]|fe[89ab]|ff)/.test(v) || v.startsWith("64:ff9b:");
  }
  if (isIP(v) !== 4) return true;
  const [a, b] = v.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** Fetches a public https link: no private addresses, no credentials in it, no redirects, 20 seconds at most. */
export async function publicFetch(url: URL, init: RequestInit): Promise<Response> {
  if (url.protocol !== "https:") throw new Error("Only https:// links can be paid");
  if (url.username || url.password) throw new Error("Links with a user name or password cannot be paid");
  if (url.port && url.port !== "443") throw new Error("Only links on the standard https port can be paid");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) throw new Error("That link is not on the public internet");
  const res = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(20_000) });
  if (res.status >= 300 && res.status < 400) throw new Error("The link redirects elsewhere; use the address it leads to");
  return res;
}
