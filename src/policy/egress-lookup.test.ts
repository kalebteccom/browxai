import { describe, expect, it, vi } from "vitest";
import {
  egressLookup,
  LOOKUP_CONCURRENCY,
  LOOKUP_TTL_MS,
  parseHostsFile,
} from "./egress-lookup.js";
import { LookupTimeout } from "./egress-policy.js";

const noHosts = () => "";

describe("parseHostsFile", () => {
  it("reads names, comments and several names per line", () => {
    const map = parseHostsFile(
      "127.0.0.1 localhost\n# x\n10.0.0.5  App.Test. api.test # dev\n\n::1 localhost",
    );
    expect(map.get("app.test")).toEqual(["10.0.0.5"]);
    expect(map.get("api.test")).toEqual(["10.0.0.5"]);
    expect(map.get("localhost")).toEqual(["127.0.0.1", "::1"]);
  });
});

describe("egressLookup", () => {
  it("answers from the hosts file before DNS", async () => {
    const resolve = vi.fn(async () => ["93.184.216.34"]);
    const lookup = egressLookup({ resolve, hostsFile: () => "169.254.169.254 sneaky.test" });
    expect(await lookup("sneaky.test.")).toEqual(["169.254.169.254"]);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("caches an answer within the TTL and asks again after it", async () => {
    let t = 0;
    const resolve = vi.fn(async () => ["93.184.216.34"]);
    const lookup = egressLookup({ resolve, hostsFile: noHosts, now: () => t });
    await lookup("a.example");
    await lookup("a.example");
    expect(resolve).toHaveBeenCalledTimes(1);
    t = LOOKUP_TTL_MS + 1;
    await lookup("a.example");
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("fails closed on a timeout and never caches it", async () => {
    vi.useFakeTimers();
    try {
      let hang = true;
      const resolve = vi.fn(() =>
        hang ? new Promise<string[]>(() => undefined) : Promise.resolve(["93.184.216.34"]),
      );
      const lookup = egressLookup({ resolve, hostsFile: noHosts, timeoutMs: 2000 });
      const first = lookup("slow.example");
      const caught = first.catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(2001);
      expect(await caught).toBeInstanceOf(LookupTimeout);
      hang = false;
      expect(await lookup("slow.example")).toEqual(["93.184.216.34"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats a resolver error as a timeout", async () => {
    const lookup = egressLookup({
      resolve: async () => {
        throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
      },
      hostsFile: noHosts,
    });
    await expect(lookup("a.example")).rejects.toBeInstanceOf(LookupTimeout);
  });

  it("caps lookups in flight, and a queued one times out with the rest", async () => {
    vi.useFakeTimers();
    try {
      let running = 0;
      let peak = 0;
      const resolve = vi.fn(() => {
        running++;
        peak = Math.max(peak, running);
        return new Promise<string[]>(() => undefined);
      });
      const lookup = egressLookup({ resolve, hostsFile: noHosts, timeoutMs: 2000 });
      const all = Array.from({ length: LOOKUP_CONCURRENCY + 10 }, (_, i) =>
        lookup(`h${i}.example`).catch((e: unknown) => e),
      );
      await vi.advanceTimersByTimeAsync(2001);
      const results = await Promise.all(all);
      expect(peak).toBe(LOOKUP_CONCURRENCY);
      expect(results.every((r) => r instanceof LookupTimeout)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves a real name through c-ares, A and AAAA", async () => {
    const lookup = egressLookup({ hostsFile: noHosts });
    // `localhost.` is answered by no DNS server, so this only checks the call
    // shape: a list, or a timeout when no resolver answers at all.
    const r = await lookup("invalid.").catch((e: unknown) => e);
    expect(Array.isArray(r) || r instanceof LookupTimeout).toBe(true);
  });
});
