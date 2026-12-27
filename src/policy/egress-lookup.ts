// The egress guard's DNS lookup.
//
// First c-ares (`dns.Resolver`, A and AAAA), which runs off libuv's small
// thread pool that file and crypto work share. c-ares does not apply the
// resolv.conf search list, NSS, or mDNS, and Chromium's resolver does, so a
// name c-ares has no record for (`redis`, `kubernetes.default`, `metadata`)
// goes on to `dns.lookup` (getaddrinfo), which does, with a lower cap of its
// own since it runs on that pool. A c-ares query that errors (SERVFAIL, REFUSED,
// no server listening) goes there too: c-ares reads only resolv.conf, and the
// system resolver may have another way to ask (a VPN's split DNS). The hosts
// file is read directly first, so a mapped dev name resolves without either.
//
// Each stage has a cap on lookups running, a bounded queue, and a bound on the
// time a lookup may wait in that queue. The 2 s answer deadline starts when a
// lookup starts running, so a queue that drains slowly does not fail
// requests that were fine; a full queue, a wait past the queue bound, or a
// timeout rejects with `LookupTimeout`, and an error from getaddrinfo other
// than "no such name" with `LookupFailed`. The guard refuses the request on
// both. A lookup whose caller gave up never runs. Failures are never cached;
// answers are, briefly.

import { trimTrailingDots } from "../util/trailing-dots.js";
import { readFileSync } from "node:fs";
import { lookup as dnsLookup, Resolver } from "node:dns/promises";
import {
  LOOKUP_TIMEOUT_MS,
  LookupFailed,
  LookupTimeout,
  type HostLookup,
} from "./egress-policy.js";

/** How long an answer is reused. Short: a stale answer only weakens the
 *  pre-flight, and the connection check still sees where the browser went. */
export const LOOKUP_TTL_MS = 10_000;
/** c-ares lookups running at once, per session. */
export const LOOKUP_CONCURRENCY = 16;
/** getaddrinfo lookups running at once, per session: it shares libuv's pool. */
export const FALLBACK_CONCURRENCY = 2;
/** Lookups that may wait for a slot, per stage. One more is refused. */
export const LOOKUP_QUEUE_MAX = 256;
/** Longest a lookup may wait for a slot before it is refused. */
export const LOOKUP_QUEUE_WAIT_MS = 5000;
/** How often the hosts file is read again. */
const HOSTS_TTL_MS = 30_000;

const NO_SUCH_NAME = new Set(["ENOTFOUND", "ENODATA", "NOTFOUND", "NODATA", "EAI_NONAME"]);

const HOSTS_PATH =
  process.platform === "win32"
    ? `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\drivers\\etc\\hosts`
    : "/etc/hosts";

/** Name to addresses, from hosts-file text. Names are lowercase, no trailing dot. */
export function parseHostsFile(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const raw of text.split(/\r?\n/)) {
    const [address, ...names] = raw.replace(/#.*$/, "").trim().split(/\s+/);
    if (!address || names.length === 0) continue;
    for (const name of names) {
      const key = trimTrailingDots(name.toLowerCase());
      out.set(key, [...(out.get(key) ?? []), address]);
    }
  }
  return out;
}

const codeOf = (err: unknown): string =>
  err !== null && typeof err === "object" && "code" in err && typeof err.code === "string"
    ? err.code
    : "";
const isNoSuchName = (err: unknown): boolean => NO_SUCH_NAME.has(codeOf(err));

/** Every address `host` has in DNS through c-ares. A family with no record,
 *  or one whose query failed while the other answered, adds nothing; both
 *  failing (other than "no such name") rejects. */
export async function resolveBoth(
  resolve4: (h: string) => Promise<string[]>,
  resolve6: (h: string) => Promise<string[]>,
  host: string,
): Promise<string[]> {
  const [v4, v6] = await Promise.allSettled([resolve4(host), resolve6(host)]);
  const ok = (r: PromiseSettledResult<string[]>) =>
    r.status === "fulfilled" || isNoSuchName(r.reason);
  if (!ok(v4) && !ok(v6)) throw (v4 as PromiseRejectedResult).reason;
  const got = (r: PromiseSettledResult<string[]>) => (r.status === "fulfilled" ? r.value : []);
  return [...got(v4), ...got(v6)];
}

/** A cap on work running, with a bounded queue and a bounded wait in it. */
export class Limiter {
  private running = 0;
  private readonly queue: Array<{ go: () => void }> = [];

  private readonly limit: number;
  private readonly queueMax: number;
  private readonly waitMs: number;

  constructor(limit: number, queueMax = LOOKUP_QUEUE_MAX, waitMs = LOOKUP_QUEUE_WAIT_MS) {
    this.limit = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1;
    this.queueMax =
      Number.isFinite(queueMax) && queueMax >= 0 ? Math.floor(queueMax) : LOOKUP_QUEUE_MAX;
    this.waitMs = Number.isFinite(waitMs) && waitMs >= 0 ? waitMs : LOOKUP_QUEUE_WAIT_MS;
  }

  /** Run `work` with a slot. `work` gets the slot only if the wait ended in
   *  time; the deadline inside `work` starts when it starts. */
  async run<T>(host: string, work: () => Promise<T>): Promise<T> {
    if (this.running >= this.limit) {
      if (this.queue.length >= this.queueMax) throw new LookupTimeout(host);
      await new Promise<void>((go, refuse) => {
        const waiter = { go: () => (clearTimeout(timer), go()) };
        const timer = setTimeout(() => {
          const i = this.queue.indexOf(waiter);
          if (i >= 0) this.queue.splice(i, 1);
          refuse(new LookupTimeout(host));
        }, this.waitMs);
        timer.unref?.();
        this.queue.push(waiter);
      });
    } else {
      this.running++;
    }
    try {
      return await work();
    } finally {
      const next = this.queue.shift();
      if (next) next.go();
      else this.running--;
    }
  }

  /** Lookups waiting for a slot, for tests. */
  get waiting(): number {
    return this.queue.length;
  }
}

/** `work` with a deadline that starts now. */
async function withDeadline<T>(host: string, ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, fail) => {
    timer = setTimeout(() => fail(new LookupTimeout(host)), ms);
    timer.unref?.();
  });
  work.catch(() => undefined);
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export interface LookupDeps {
  /** c-ares: an empty list for "no record", a rejection otherwise. */
  resolve?: (host: string) => Promise<string[]>;
  /** getaddrinfo: the same contract. */
  fallback?: (host: string) => Promise<string[]>;
  hostsFile?: () => string;
  now?: () => number;
  timeoutMs?: number;
}

async function getaddrinfo(host: string): Promise<string[]> {
  try {
    return (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address);
  } catch (err) {
    if (isNoSuchName(err)) return [];
    throw err;
  }
}

/** A session's lookup: hosts file, then c-ares, then getaddrinfo for a name
 *  c-ares has no record for or could not ask about. Fails closed; see the file
 *  head. */
export function egressLookup(deps: LookupDeps = {}): HostLookup {
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? LOOKUP_TIMEOUT_MS;
  const resolver = new Resolver({ timeout: timeoutMs, tries: 1 });
  const resolve =
    deps.resolve ??
    ((host: string) =>
      resolveBoth(
        (h) => resolver.resolve4(h),
        (h) => resolver.resolve6(h),
        host,
      ));
  const fallback = deps.fallback ?? getaddrinfo;
  const readHosts = deps.hostsFile ?? (() => readFileSync(HOSTS_PATH, "utf8"));
  const primary = new Limiter(LOOKUP_CONCURRENCY);
  const secondary = new Limiter(FALLBACK_CONCURRENCY, 64);
  let hosts: { at: number; map: Map<string, string[]> } | null = null;
  const cache = new Map<string, { at: number; answer: string[] }>();
  const fromHosts = (key: string): string[] | undefined => {
    if (!hosts || now() - hosts.at > HOSTS_TTL_MS) {
      let map = new Map<string, string[]>();
      try {
        map = parseHostsFile(readHosts());
      } catch {
        // No hosts file: DNS only.
      }
      hosts = { at: now(), map };
    }
    return hosts.map.get(key);
  };
  const stage = async (
    limiter: Limiter,
    key: string,
    fn: (h: string) => Promise<string[]>,
    host: string,
  ) => {
    try {
      return await limiter.run(key, () => withDeadline(key, timeoutMs, fn(host)));
    } catch (err) {
      // c-ares has a timeout of its own, as long as the deadline above, and
      // either can fire first.
      if (err instanceof LookupTimeout) throw err;
      throw codeOf(err) === "ETIMEOUT" ? new LookupTimeout(key) : new LookupFailed(key);
    }
  };
  /** c-ares's answer, empty when it has no record or its query errored. */
  const askCares = async (key: string, host: string): Promise<string[]> => {
    try {
      return await stage(primary, key, resolve, host);
    } catch (err) {
      if (err instanceof LookupFailed) return [];
      throw err;
    }
  };
  return async (host) => {
    const key = trimTrailingDots(host.toLowerCase());
    const mapped = fromHosts(key);
    if (mapped) return mapped;
    const hit = cache.get(key);
    if (hit && now() - hit.at < LOOKUP_TTL_MS) return hit.answer;
    let answer = await askCares(key, host);
    if (answer.length === 0) answer = await stage(secondary, key, fallback, host);
    if (cache.size > 512) cache.clear();
    cache.set(key, { at: now(), answer });
    return answer;
  };
}
