// The egress guard's DNS lookup. c-ares (`dns.Resolver`), so a flood of
// lookups cannot starve libuv's small thread pool that `dns.lookup` shares
// with file and crypto work, and with a cap on lookups in flight. A lookup
// that has not answered in `LOOKUP_TIMEOUT_MS` (waiting for a slot included)
// rejects with `LookupTimeout`, and the guard refuses the request. Timeouts
// are never cached; answers are, briefly.
//
// c-ares does not read the hosts file, so the guard reads it itself: a dev
// name the operator mapped there (`myapp.test`) resolves offline, the way the
// browser would resolve it.

import { readFileSync } from "node:fs";
import { Resolver } from "node:dns/promises";
import { LOOKUP_TIMEOUT_MS, LookupTimeout, type HostLookup } from "./egress-policy.js";

/** How long an answer is reused. Short: a stale answer only weakens the
 *  pre-flight, and the connection check still sees where the browser went. */
export const LOOKUP_TTL_MS = 10_000;
/** Lookups in flight at once, per session. */
export const LOOKUP_CONCURRENCY = 16;
/** How often the hosts file is read again. */
const HOSTS_TTL_MS = 30_000;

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
      const key = name.toLowerCase().replace(/\.+$/, "");
      out.set(key, [...(out.get(key) ?? []), address]);
    }
  }
  return out;
}

/** Every address `host` has in DNS, A and AAAA. A name with no record is an
 *  empty list; any other failure, a timeout included, rejects. */
async function resolveBoth(resolver: Resolver, host: string): Promise<string[]> {
  const settle = async (p: Promise<string[]>): Promise<string[]> => {
    try {
      return await p;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "ENOTFOUND" || code === "ENODATA" || code === "NOTFOUND" || code === "NODATA") {
        return [];
      }
      throw err;
    }
  };
  const [v4, v6] = await Promise.all([
    settle(resolver.resolve4(host)),
    settle(resolver.resolve6(host)),
  ]);
  return [...v4, ...v6];
}

export interface LookupDeps {
  resolve?: (host: string) => Promise<string[]>;
  hostsFile?: () => string;
  now?: () => number;
  timeoutMs?: number;
}

/** A session's lookup: hosts file first, then DNS through c-ares, with a
 *  concurrency cap, a deadline that fails closed, and a short answer cache. */
export function egressLookup(deps: LookupDeps = {}): HostLookup {
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? LOOKUP_TIMEOUT_MS;
  const resolver = new Resolver({ timeout: timeoutMs, tries: 1 });
  const resolve = deps.resolve ?? ((host: string) => resolveBoth(resolver, host));
  const readHosts = deps.hostsFile ?? (() => readFileSync(HOSTS_PATH, "utf8"));
  let hosts: { at: number; map: Map<string, string[]> } | null = null;
  const cache = new Map<string, { at: number; answer: string[] }>();
  let inFlight = 0;
  const waiting: Array<() => void> = [];
  const release = (): void => {
    inFlight--;
    waiting.shift()?.();
  };
  const acquire = (): Promise<void> => {
    if (inFlight < LOOKUP_CONCURRENCY) {
      inFlight++;
      return Promise.resolve();
    }
    return new Promise((go) =>
      waiting.push(() => {
        inFlight++;
        go();
      }),
    );
  };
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
  return async (host) => {
    const key = host.toLowerCase().replace(/\.+$/, "");
    const mapped = fromHosts(key);
    if (mapped) return mapped;
    const hit = cache.get(host);
    if (hit && now() - hit.at < LOOKUP_TTL_MS) return hit.answer;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, fail) => {
      timer = setTimeout(() => fail(new LookupTimeout(key)), timeoutMs);
      timer.unref?.();
    });
    const work = (async () => {
      await acquire();
      try {
        return await resolve(host);
      } finally {
        release();
      }
    })();
    // A lookup that loses the race still settles later; nothing waits on it.
    work.catch(() => undefined);
    try {
      const answer = await Promise.race([work, deadline]);
      if (cache.size > 512) cache.clear();
      cache.set(host, { at: now(), answer });
      return answer;
    } catch (err) {
      // A resolver error that is not "no such name" is treated like a timeout:
      // the guard cannot say where the name goes.
      if (err instanceof LookupTimeout) throw err;
      throw new LookupTimeout(key);
    } finally {
      clearTimeout(timer);
    }
  };
}
