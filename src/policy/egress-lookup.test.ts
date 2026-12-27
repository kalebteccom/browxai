import { afterEach, describe, expect, it, vi } from "vitest";
import {
  egressLookup,
  Limiter,
  LOOKUP_CONCURRENCY,
  LOOKUP_QUEUE_WAIT_MS,
  LOOKUP_TTL_MS,
  parseHostsFile,
  resolveBoth,
} from "./egress-lookup.js";
import { LookupFailed, LookupTimeout } from "./egress-policy.js";

const noHosts = () => "";
const never = () => new Promise<string[]>(() => undefined);
const fail = (code: string) => Promise.reject(Object.assign(new Error(code), { code }));

afterEach(() => {
  vi.useRealTimers();
});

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

describe("resolveBoth", () => {
  it("keeps the family that answered when the other failed", async () => {
    const r = await resolveBoth(
      async () => ["93.184.216.34"],
      () => fail("ESERVFAIL"),
      "a.example",
    );
    expect(r).toEqual(["93.184.216.34"]);
  });

  it("treats no record in a family as nothing", async () => {
    expect(
      await resolveBoth(
        () => fail("ENODATA"),
        async () => ["::1"],
        "a",
      ),
    ).toEqual(["::1"]);
    expect(
      await resolveBoth(
        () => fail("ENOTFOUND"),
        () => fail("ENOTFOUND"),
        "a",
      ),
    ).toEqual([]);
  });

  it("rejects when both families failed", async () => {
    await expect(
      resolveBoth(
        () => fail("ESERVFAIL"),
        () => fail("ETIMEOUT"),
        "a",
      ),
    ).rejects.toMatchObject({ code: "ESERVFAIL" });
  });
});

describe("egressLookup", () => {
  it("answers from the hosts file before DNS", async () => {
    const resolve = vi.fn(async () => ["93.184.216.34"]);
    const lookup = egressLookup({ resolve, hostsFile: () => "169.254.169.254 sneaky.test" });
    expect(await lookup("sneaky.test.")).toEqual(["169.254.169.254"]);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("asks getaddrinfo for a name c-ares has no record for (search domains, mDNS)", async () => {
    const resolve = vi.fn(async () => [] as string[]);
    const fallback = vi.fn(async () => ["10.0.0.5"]);
    const lookup = egressLookup({ resolve, fallback, hostsFile: noHosts });
    expect(await lookup("redis")).toEqual(["10.0.0.5"]);
    expect(fallback).toHaveBeenCalledWith("redis");
  });

  it("does not ask getaddrinfo when c-ares answered", async () => {
    const fallback = vi.fn(async () => ["10.0.0.5"]);
    const lookup = egressLookup({
      resolve: async () => ["93.184.216.34"],
      fallback,
      hostsFile: noHosts,
    });
    await lookup("a.example");
    expect(fallback).not.toHaveBeenCalled();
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

  it("fails closed on a timeout in either stage and never caches it", async () => {
    vi.useFakeTimers();
    let hang = true;
    const resolve = vi.fn(() => (hang ? never() : Promise.resolve(["93.184.216.34"])));
    const lookup = egressLookup({ resolve, fallback: never, hostsFile: noHosts, timeoutMs: 2000 });
    const first = lookup("slow.example").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2001);
    expect(await first).toBeInstanceOf(LookupTimeout);
    hang = false;
    expect(await lookup("slow.example")).toEqual(["93.184.216.34"]);
    const viaFallback = egressLookup({
      resolve: async () => [],
      fallback: never,
      hostsFile: noHosts,
      timeoutMs: 2000,
    })("short").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(2001);
    expect(await viaFallback).toBeInstanceOf(LookupTimeout);
  });

  it.each(["ESERVFAIL", "EREFUSED", "ECONNREFUSED"])(
    "asks getaddrinfo when c-ares fails with %s",
    async (code) => {
      const fallback = vi.fn(async () => ["10.0.0.5"]);
      const lookup = egressLookup({ resolve: () => fail(code), fallback, hostsFile: noHosts });
      expect(await lookup("wiki.corp.example")).toEqual(["10.0.0.5"]);
      expect(fallback).toHaveBeenCalledWith("wiki.corp.example");
    },
  );

  it("rejects as failed, never as timed out, when getaddrinfo fails too, and does not cache it", async () => {
    let down = true;
    const lookup = egressLookup({
      resolve: () => fail("ESERVFAIL"),
      fallback: () => (down ? fail("EAI_AGAIN") : Promise.resolve(["93.184.216.34"])),
      hostsFile: noHosts,
    });
    await expect(lookup("a.example")).rejects.toBeInstanceOf(LookupFailed);
    down = false;
    expect(await lookup("a.example")).toEqual(["93.184.216.34"]);
  });

  it("treats c-ares's own timeout as a timeout, without asking getaddrinfo", async () => {
    const fallback = vi.fn(async () => ["93.184.216.34"]);
    const lookup = egressLookup({ resolve: () => fail("ETIMEOUT"), fallback, hostsFile: noHosts });
    await expect(lookup("a.example")).rejects.toBeInstanceOf(LookupTimeout);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("starts the deadline when a lookup runs, not when it queues", async () => {
    vi.useFakeTimers();
    const slots: Array<() => void> = [];
    const resolve = vi.fn(
      (h: string) =>
        new Promise<string[]>((done) => {
          if (h === "late.example") done(["93.184.216.34"]);
          else slots.push(() => done(["93.184.216.34"]));
        }),
    );
    const release = () => slots.splice(0).forEach((f) => f());
    const lookup = egressLookup({ resolve, hostsFile: noHosts, timeoutMs: 2000 });
    const busy = Array.from({ length: LOOKUP_CONCURRENCY }, (_, i) => lookup(`b${i}.example`));
    const late = lookup("late.example");
    // 1.5 s in the queue, then a slot frees: the late lookup still has its 2 s.
    await vi.advanceTimersByTimeAsync(1500);
    release();
    await Promise.all(busy);
    expect(await late).toEqual(["93.184.216.34"]);
  });
});

describe("Limiter", () => {
  it("caps work running, refuses a full queue, and drops a waiter past its wait", async () => {
    vi.useFakeTimers();
    const limiter = new Limiter(1, 1, LOOKUP_QUEUE_WAIT_MS);
    const ran: string[] = [];
    let finish: (() => void) | undefined;
    const first = limiter.run("a", () => {
      ran.push("a");
      return new Promise<void>((done) => (finish = done));
    });
    const second = limiter.run("b", async () => void ran.push("b")).catch((e: unknown) => e);
    await expect(limiter.run("c", async () => undefined)).rejects.toBeInstanceOf(LookupTimeout);
    expect(limiter.waiting).toBe(1);
    await vi.advanceTimersByTimeAsync(LOOKUP_QUEUE_WAIT_MS + 1);
    expect(await second).toBeInstanceOf(LookupTimeout);
    expect(limiter.waiting).toBe(0);
    finish?.();
    await first;
    // The waiter that gave up never ran.
    expect(ran).toEqual(["a"]);
    await limiter.run("d", async () => void ran.push("d"));
    expect(ran).toEqual(["a", "d"]);
  });

  it("maps null or undefined DNS rejections to LookupFailed instead of TypeError", async () => {
    const lookup = egressLookup({
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- intentional non-Error rejection test
      resolve: () => Promise.reject(null),
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- intentional non-Error rejection test
      fallback: () => Promise.reject(undefined),
      hostsFile: noHosts,
    });
    await expect(lookup("bad.example")).rejects.toBeInstanceOf(LookupFailed);
  });

  it("normalizes case and trailing dots for cache hits", async () => {
    const resolve = vi.fn(async () => ["93.184.216.34"]);
    const lookup = egressLookup({ resolve, hostsFile: noHosts });
    await lookup("Example.COM.");
    await lookup("example.com");
    expect(resolve).toHaveBeenCalledTimes(1);
  });
});
