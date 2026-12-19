// The egress guard's policy: which hosts a session's browser may reach. Built in
// and always on. The session wiring is `session/egress-guard.ts`; this module
// only decides.
//
// Cloud metadata and link-local addresses are refused in every deployment.
// Loopback, RFC 1918, CGNAT and unique-local addresses are refused only when
// the deployment says so with `BROWX_DENY_PRIVATE_NETWORK=1` (the reference
// container sets it), because testing a dev server on localhost is a core use.
// `BROWX_EGRESS_ALLOW_HOSTS` names hosts the operator lets through anyway. Both
// are read from the server's environment once at start; `set_config` cannot
// change them, so a page that talks the agent into it cannot either.
//
// A refusal names the host the request named (which the agent or the page
// supplied) and the class of address. It never prints an address DNS returned
// or the browser connected to.

import { lookup as dnsLookup } from "node:dns/promises";
import {
  canonicalHost,
  hostClass,
  isIpLiteral,
  normaliseHost,
  LOOPBACK_OR_PRIVATE,
  type AddressClass,
} from "./address-class.js";

export const DENY_PRIVATE_NETWORK_ENV = "BROWX_DENY_PRIVATE_NETWORK";
export const EGRESS_ALLOW_HOSTS_ENV = "BROWX_EGRESS_ALLOW_HOSTS";

export interface EgressPolicy {
  /** Refuse loopback, private-network, CGNAT and unique-local addresses too. */
  readonly denyPrivate: boolean;
  /** Hosts let through whatever they are or resolve to, in canonical form
   *  (see `allowEntry`). Built by `resolveEgressPolicy`. */
  readonly allow: ReadonlyArray<string>;
}

/** The policy with nothing configured: metadata and link-local refused, the
 *  private network reachable, no exceptions. */
export const BASE_EGRESS_POLICY: EgressPolicy = Object.freeze({ denyPrivate: false, allow: [] });

const ON = /^(?:1|true|yes|on)$/i;
const OFF = /^(?:0|false|no|off)?$/i;

/** Read the policy from the server's environment. Throws on a value it cannot
 *  read, so a typo fails at start and never leaves the guard looser than meant. */
export function resolveEgressPolicy(env: NodeJS.ProcessEnv = process.env): EgressPolicy {
  const raw = (env[DENY_PRIVATE_NETWORK_ENV] ?? "").trim();
  let denyPrivate: boolean;
  if (ON.test(raw)) denyPrivate = true;
  else if (OFF.test(raw)) denyPrivate = false;
  else {
    throw new Error(
      `${DENY_PRIVATE_NETWORK_ENV}: "${raw}" is not a switch. Use 1 to refuse loopback and private-network addresses, or 0 (the default) to allow them.`,
    );
  }
  const allow = (env[EGRESS_ALLOW_HOSTS_ENV] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map(allowEntry);
  return { denyPrivate, allow };
}

/** An allow-list entry in the form requests are compared in: an IDN name in
 *  punycode, an address in one spelling, a `*.` prefix kept. Throws on
 *  anything that is not a bare host. */
function allowEntry(entry: string): string {
  const wild = entry.startsWith("*.");
  const body = wild ? entry.slice(2) : entry;
  if (isIpLiteral(body) && !wild) return canonicalHost(body);
  let host = "";
  try {
    const url = new URL(`http://${body}`);
    const bare = !url.username && !url.password && !url.port && url.pathname === "/";
    host = bare && !url.search && !url.hash ? url.hostname : "";
  } catch {
    host = "";
  }
  if (!host || /[*:/@?#\\\s]/.test(body)) {
    throw new Error(
      `${EGRESS_ALLOW_HOSTS_ENV}: "${entry}" is not a host. List bare hostnames or IP addresses, e.g. "metadata.internal,10.0.0.5,*.svc.cluster.local".`,
    );
  }
  return wild ? `*.${normaliseHost(host)}` : canonicalHost(host);
}

/** One line for the startup log. */
export function describeEgressPolicy(policy: EgressPolicy): string {
  const scope = policy.denyPrivate
    ? "metadata, link-local, loopback and private-network addresses refused"
    : "metadata and link-local addresses refused";
  return policy.allow.length ? `${scope}; allowed hosts=[${policy.allow.join(", ")}]` : scope;
}

/** True when the operator listed `host`: an exact name or address (any
 *  spelling of the address), or a `*.suffix` entry matching a subdomain. An
 *  address entry also lets through a name that resolves to it and a response
 *  that came from it (a proxy on a private address, for one). */
export function hostAllowed(host: string, policy: EgressPolicy): boolean {
  if (policy.allow.length === 0) return false;
  const want = canonicalHost(host);
  return policy.allow.some((entry) =>
    entry.startsWith("*.")
      ? want.endsWith(entry.slice(1)) && want.length > entry.length - 1
      : entry === want,
  );
}

/** What the guard found wrong with a request. */
export interface EgressVerdict {
  /** The address class refused. */
  readonly addressClass: AddressClass;
  /** How it was found: the URL names the address, a DNS answer, or the
   *  address the browser actually connected to. */
  readonly via: "address" | "dns" | "connection";
  /** `scheme://host[:port]` of the refused request, as the request named it. */
  readonly target: string;
}

const NETWORK_SCHEMES = new Set(["http:", "https:", "ws:", "wss:", "ftp:"]);

/** The network URL a request goes to, or null when it never leaves the browser
 *  (`data:`, `blob:`, `about:`) or does not parse. A wrapping scheme such as
 *  `view-source:` is peeled once. */
export function networkUrl(rawUrl: string): URL | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (NETWORK_SCHEMES.has(url.protocol)) return url;
  if (url.protocol === "blob:" || url.protocol === "data:" || url.protocol === "about:") {
    return null;
  }
  try {
    const inner = new URL(url.href.slice(url.protocol.length));
    return NETWORK_SCHEMES.has(inner.protocol) ? inner : null;
  } catch {
    return null;
  }
}

function targetOf(url: URL): string {
  return `${url.protocol}//${url.host}`;
}

/** The refusal for `rawUrl` from its host alone (no DNS), or null. */
export function addressVerdict(rawUrl: string, policy: EgressPolicy): EgressVerdict | null {
  const url = networkUrl(rawUrl);
  if (!url || hostAllowed(url.hostname, policy)) return null;
  const found = hostClass(url.hostname, policy.denyPrivate);
  return found ? { addressClass: found, via: "address", target: targetOf(url) } : null;
}

/** Resolves a hostname to every address it has; an empty list when it does not resolve. */
export type HostLookup = (hostname: string) => Promise<string[]>;

/** The refusal for `rawUrl` from its host and the addresses its name resolves
 *  to, or null. A name that does not resolve passes here: the browser's own
 *  lookup then fails, or the connection check catches where it went. */
export async function resolvedVerdict(
  rawUrl: string,
  policy: EgressPolicy,
  lookup: HostLookup,
): Promise<EgressVerdict | null> {
  const direct = addressVerdict(rawUrl, policy);
  if (direct) return direct;
  const url = networkUrl(rawUrl);
  if (!url || isIpLiteral(url.hostname) || hostAllowed(url.hostname, policy)) return null;
  const addresses = await lookup(normaliseHost(url.hostname)).catch(() => [] as string[]);
  for (const address of addresses) {
    if (hostAllowed(address, policy)) continue;
    const found = hostClass(address, policy.denyPrivate);
    if (found) return { addressClass: found, via: "dns", target: targetOf(url) };
  }
  return null;
}

/** The refusal for a response to `rawUrl` that came from `remoteIp`, or null. */
export function connectionVerdict(
  rawUrl: string,
  remoteIp: string,
  policy: EgressPolicy,
): EgressVerdict | null {
  const url = networkUrl(rawUrl);
  if (!url || !remoteIp || hostAllowed(url.hostname, policy) || hostAllowed(remoteIp, policy)) {
    return null;
  }
  const found = hostClass(remoteIp, policy.denyPrivate);
  return found ? { addressClass: found, via: "connection", target: targetOf(url) } : null;
}

const VIA_TEXT: Record<EgressVerdict["via"], string> = {
  address: "is",
  dns: "resolves to",
  connection: "connected to",
};

/** The one line the agent reads. Names the target and the class, never an
 *  address the agent did not supply. */
export function refusalLine(v: EgressVerdict): string {
  const hint =
    v.addressClass === LOOPBACK_OR_PRIVATE
      ? `${DENY_PRIVATE_NETWORK_ENV} is on; the operator can list the host in ${EGRESS_ALLOW_HOSTS_ENV}`
      : `the operator can list the host in ${EGRESS_ALLOW_HOSTS_ENV}`;
  return `egress-guard: refused ${v.target}, which ${VIA_TEXT[v.via]} a ${v.addressClass} address (${hint})`;
}

/** Longest a pre-flight lookup may take before the request goes ahead. */
export const LOOKUP_TIMEOUT_MS = 2000;
/** How long a lookup answer is reused. Short: a stale answer only weakens the
 *  pre-flight, and the connection check still sees where the browser went. */
export const LOOKUP_TTL_MS = 10_000;

/** A lookup with a deadline and a short cache, shared by one session's checks.
 *  A failure or a timeout answers with no address. */
export function cachedLookup(
  resolve: HostLookup = async (host) =>
    (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address),
  now: () => number = Date.now,
): HostLookup {
  const cache = new Map<string, { at: number; answer: Promise<string[]> }>();
  return (host) => {
    const hit = cache.get(host);
    if (hit && now() - hit.at < LOOKUP_TTL_MS) return hit.answer;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<string[]>((done) => {
      timer = setTimeout(() => done([]), LOOKUP_TIMEOUT_MS);
      timer.unref?.();
    });
    const answer = Promise.race([
      Promise.resolve()
        .then(() => resolve(host))
        .catch(() => [] as string[]),
      deadline,
    ]).finally(() => clearTimeout(timer));
    if (cache.size > 512) cache.clear();
    cache.set(host, { at: now(), answer });
    return answer;
  };
}
