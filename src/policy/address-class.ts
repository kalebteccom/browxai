// Address classification for the egress guard. Pure: no DNS, no browser.
//
// Two classes are refused. Cloud metadata and link-local addresses always
// (169.254.0.0/16 with 169.254.169.254, Alibaba's 100.100.100.200, Azure's
// 168.63.129.16, AWS's fd00:ec2::254, GCP's fd20:ce::254, Oracle's fd00:c1::a9fe:a9fe, fe80::/10, and the
// metadata hostnames). Loopback, RFC 1918, CGNAT 100.64.0.0/10 (Tailscale),
// 0.0.0.0/8, 192.0.0.0/24, 198.18.0.0/15, multicast, 240.0.0.0/4, unique-local,
// site-local and multicast IPv6 only when the deployment denies the private
// network.
//
// An IPv6 address that carries an IPv4 address (IPv4-mapped, IPv4-compatible,
// NAT64, 6to4, Teredo) is judged by the IPv4 address it reaches. An IPv4 host
// is read the way the WHATWG URL parser reads one, so `2852039166`,
// `0xa9.0xfe.0xa9.0xfe` and `0251.0376.0251.0376` all mean 169.254.169.254
// even when they did not come through `new URL`.

import { trimTrailingDots } from "../util/trailing-dots.js";

/** Why an address is refused in every deployment. */
export const METADATA_OR_LINK_LOCAL = "cloud-metadata or link-local";

/** Why an address is refused when the deployment denies the private network. */
export const LOOPBACK_OR_PRIVATE = "loopback, private-network or CGNAT";

export type AddressClass = typeof METADATA_OR_LINK_LOCAL | typeof LOOPBACK_OR_PRIVATE;

export type Ipv4 = [number, number, number, number];

const METADATA_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);
const LOCAL_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
]);

/** One IPv4 part as the URL parser reads it: `0x` hex, leading-zero octal, or decimal. */
function ipv4Part(part: string): number | null {
  if (/^0x[0-9a-f]*$/i.test(part)) return part.length === 2 ? 0 : parseInt(part.slice(2), 16);
  if (/^0[0-7]+$/.test(part)) return parseInt(part.slice(1), 8);
  if (/^(?:0|[1-9][0-9]*)$/.test(part)) return Number(part);
  return null;
}

/**
 * An IPv4 host in any form the WHATWG URL parser accepts: one to four parts,
 * each hex, octal or decimal, the last part filling the remaining bytes. A
 * single trailing dot is allowed. Null when `host` is not an IPv4 address.
 */
export function parseIpv4(host: string): Ipv4 | null {
  const parts = host.replace(/\.$/, "").split(".");
  if (parts.length > 4 || parts.some((p) => p === "")) return null;
  const nums = parts.map(ipv4Part);
  if (nums.some((n) => n === null)) return null;
  const values = nums as number[];
  const last = values.pop()!;
  if (values.some((n) => n > 255)) return null;
  if (last >= 256 ** (4 - values.length)) return null;
  let n = last;
  values.forEach((v, i) => (n += v * 256 ** (3 - i)));
  return [Math.floor(n / 2 ** 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
}

function stripMatchedBrackets(value: string): string {
  return value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
}

/** The eight 16-bit groups of an IPv6 literal (brackets and a zone id optional), or null. */
export function parseIpv6(host: string): number[] | null {
  const bare = stripMatchedBrackets(host).replace(/%.*$/, "");
  if (!bare.includes(":")) return null;
  const halves = bare.split("::");
  if (halves.length > 2) return null;
  const toGroups = (part: string): number[] | null => {
    if (part === "") return [];
    const groups: number[] = [];
    const pieces = part.split(":");
    for (const [i, piece] of pieces.entries()) {
      if (piece.includes(".")) {
        const dotted = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(piece) ? parseIpv4(piece) : null;
        if (!dotted || i !== pieces.length - 1) return null;
        groups.push(dotted[0] * 256 + dotted[1], dotted[2] * 256 + dotted[3]);
      } else if (/^[0-9a-f]{1,4}$/i.test(piece)) {
        groups.push(parseInt(piece, 16));
      } else {
        return null;
      }
    }
    return groups;
  };
  const head = toGroups(halves[0]!);
  const tail = halves.length === 2 ? toGroups(halves[1]!) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  return fill >= 1 ? [...head, ...new Array<number>(fill).fill(0), ...tail] : null;
}

/** Why an IPv4 address is refused, or null. */
function ipv4Class(ip: Ipv4, denyPrivate: boolean): AddressClass | null {
  const [a, b, c, d] = ip;
  const metadata =
    (a === 169 && b === 254) ||
    (a === 100 && b === 100 && c === 100 && d === 200) ||
    (a === 168 && b === 63 && c === 129 && d === 16);
  if (metadata) return METADATA_OR_LINK_LOCAL;
  if (!denyPrivate) return null;
  const isPrivate =
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224;
  return isPrivate ? LOOPBACK_OR_PRIVATE : null;
}

/** The IPv4 address held in groups `i` and `i + 1`, each XORed with `mask`. */
function v4At(g: number[], i: number, mask = 0): Ipv4 {
  const hi = (g[i] ?? 0) ^ mask;
  const lo = (g[i + 1] ?? 0) ^ mask;
  return [hi >> 8, hi & 255, lo >> 8, lo & 255];
}

/** The IPv4 addresses a local-use NAT64 address (`64:ff9b:1::/48`) can carry.
 *  RFC 6052 places them by prefix length and the operator picks the length,
 *  so every layout inside the /48 is read: /48, /56, /64 and /96. */
function localNat64Ipv4(g: number[]): Ipv4[] {
  const b = (i: number): number => ((g[i >> 1] ?? 0) >> (i % 2 ? 0 : 8)) & 255;
  // Byte offsets into the address; bits 64 to 71 (byte 8) are always skipped.
  return [
    [b(6), b(7), b(9), b(10)],
    [b(7), b(9), b(10), b(11)],
    [b(9), b(10), b(11), b(12)],
    [b(12), b(13), b(14), b(15)],
  ];
}

/**
 * The IPv4 addresses an IPv6 address stands for: IPv4-mapped, IPv4-compatible,
 * NAT64 (`64:ff9b::/96`, and the local-use `64:ff9b:1::/48` in each RFC 6052
 * layout), 6to4 (`2002::/16`, the address in groups 1 and 2) and Teredo
 * (`2001::/32`, the server in groups 2 and 3 and the client, stored inverted, in
 * groups 6 and 7).
 */
function embeddedIpv4(g: number[]): Ipv4[] {
  const at = (i: number): number => g[i] ?? 0;
  const zeros = (from: number, to: number): boolean => g.slice(from, to).every((n) => n === 0);
  if (zeros(0, 5) && at(5) === 0xffff) return [v4At(g, 6)];
  // SIIT IPv4-translated, `::ffff:0:a.b.c.d`.
  if (zeros(0, 4) && at(4) === 0xffff && at(5) === 0) return [v4At(g, 6)];
  if (zeros(0, 6) && at(6) !== 0) return [v4At(g, 6)];
  if (at(0) === 0x64 && at(1) === 0xff9b && zeros(2, 6)) return [v4At(g, 6)];
  if (at(0) === 0x64 && at(1) === 0xff9b && at(2) === 1) return localNat64Ipv4(g);
  if (at(0) === 0x2002) return [v4At(g, 1)];
  if (at(0) === 0x2001 && at(1) === 0) return [v4At(g, 2), v4At(g, 6, 0xffff)];
  return [];
}

/** Why an IPv6 address is refused, or null. An embedded IPv4 address is checked as IPv4. */
function ipv6Class(g: number[], denyPrivate: boolean): AddressClass | null {
  const at = (i: number): number => g[i] ?? 0;
  const zeros = (from: number, to: number): boolean => g.slice(from, to).every((n) => n === 0);
  let embeddedClass: AddressClass | null = null;
  for (const v4 of embeddedIpv4(g)) {
    const found = ipv4Class(v4, denyPrivate);
    if (found === METADATA_OR_LINK_LOCAL) return found;
    embeddedClass ??= found;
  }
  const awsOrGcp =
    ((at(0) === 0xfd00 && at(1) === 0x0ec2) || (at(0) === 0xfd20 && at(1) === 0x00ce)) &&
    zeros(2, 7) &&
    at(7) === 0x254;
  const oracle =
    at(0) === 0xfd00 && at(1) === 0x00c1 && zeros(2, 6) && at(6) === 0xa9fe && at(7) === 0xa9fe;
  const metadata = awsOrGcp || oracle;
  if ((at(0) & 0xffc0) === 0xfe80 || metadata) return METADATA_OR_LINK_LOCAL;
  if (!denyPrivate) return null;
  if (embeddedClass) return embeddedClass;
  const unspecified = zeros(0, 8);
  const loopback = zeros(0, 7) && at(7) === 1;
  const uniqueLocal = (at(0) & 0xfe00) === 0xfc00;
  const siteLocal = (at(0) & 0xffc0) === 0xfec0;
  const localNat64 = at(0) === 0x64 && at(1) === 0xff9b && at(2) === 1;
  const multicast = (at(0) & 0xff00) === 0xff00;
  return unspecified || loopback || uniqueLocal || siteLocal || localNat64 || multicast
    ? LOOPBACK_OR_PRIVATE
    : null;
}

/** A hostname as compared here: lowercase, matched brackets and trailing dots removed. */
export function normaliseHost(hostname: string): string {
  return trimTrailingDots(stripMatchedBrackets(hostname.trim().toLowerCase()));
}

/** One spelling per address: dotted IPv4, eight lowercase hex IPv6 groups, or
 *  the normalised name. Two spellings of one address compare equal. */
export function canonicalHost(hostname: string): string {
  const host = normaliseHost(hostname);
  const v4 = parseIpv4(host);
  if (v4) return v4.join(".");
  const v6 = parseIpv6(host);
  if (v6) return v6.map((n) => n.toString(16)).join(":");
  return host;
}

/** True for a name that always means this machine (`localhost`, `*.localhost`). */
export function isLocalName(hostname: string): boolean {
  const host = normaliseHost(hostname);
  return LOCAL_HOSTNAMES.has(host) || host.endsWith(".localhost");
}

/** True when `host` is an IP literal in any accepted spelling. */
export function isIpLiteral(hostname: string): boolean {
  const host = normaliseHost(hostname);
  return parseIpv4(host) !== null || parseIpv6(host) !== null;
}

/**
 * Why `hostname` is refused, or null: an IPv4 or IPv6 literal in any spelling,
 * or a name that always means a metadata service or the local machine. A DNS
 * name is not resolved here.
 */
export function hostClass(hostname: string, denyPrivate: boolean): AddressClass | null {
  const host = normaliseHost(hostname);
  const v4 = parseIpv4(host);
  if (v4) return ipv4Class(v4, denyPrivate);
  const v6 = parseIpv6(host);
  if (v6) return ipv6Class(v6, denyPrivate);
  if (METADATA_HOSTNAMES.has(host)) return METADATA_OR_LINK_LOCAL;
  if (denyPrivate && isLocalName(host)) {
    return LOOPBACK_OR_PRIVATE;
  }
  return null;
}
