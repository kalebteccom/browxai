import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  endWhenDetected,
  resolveUntil,
  startUntil,
  untilSchema,
  withUntilWatch,
} from "./await-human-until.js";
import type { BrowxBridge } from "../helper/bridge.js";
import { UntilSpecError, type DetectionWatch } from "../page/until-conditions.js";

const schema = untilSchema(z);

function fakeWatch(armed: boolean): DetectionWatch & { stop: ReturnType<typeof vi.fn> } {
  return {
    armed,
    settled: new Promise(() => undefined),
    holds: () => false,
    next: () => new Promise(() => undefined),
    inspect: () => ({ armed, probes: 0, reason: null }),
    stop: vi.fn(async () => undefined),
  };
}

describe("untilSchema", () => {
  it("takes auto, none and the structured conditions", () => {
    expect(schema.parse(undefined)).toBeUndefined();
    expect(schema.parse("auto")).toBe("auto");
    expect(schema.parse("none")).toBe("none");
    const c = {
      urlMatches: "https://app.test/**",
      urlLeft: true,
      cookie: { name: "sid", domain: "app.test" },
      selectorVisible: "#avatar",
      selectorGone: "#pw",
      settleMs: 500,
    };
    expect(schema.parse(c)).toEqual(c);
  });

  it.each([
    ["an unknown string", "always"],
    ["an unknown key", { urlMatches: "x", eval: "1" }],
    ["urlLeft false", { urlLeft: false }],
    ["a settle window under 500 ms", { urlLeft: true, settleMs: 100 }],
    ["a settle window over 30 s", { urlLeft: true, settleMs: 60_000 }],
    ["a cookie with no name", { cookie: { domain: "app.test" } }],
  ])("refuses %s", (_what, value) => {
    expect(schema.safeParse(value).success).toBe(false);
  });
});

describe("resolveUntil", () => {
  it("defaults acknowledge to auto, and none turns detection off", () => {
    expect(resolveUntil("acknowledge", undefined)).toEqual({ spec: "auto" });
    expect(resolveUntil("acknowledge", "auto")).toEqual({ spec: "auto" });
    expect(resolveUntil("acknowledge", "none")).toEqual({ spec: null });
    expect(resolveUntil("acknowledge", { urlLeft: true })).toEqual({ spec: { urlLeft: true } });
  });

  it.each(["confirm", "choose", "input"])("refuses any until on %s", (kind) => {
    for (const until of ["auto", "none", { urlLeft: true }] as const) {
      const r = resolveUntil(kind, until);
      expect(r).toHaveProperty("error");
      expect((r as { error: string }).error).toContain(`not "${kind}"`);
    }
    expect(resolveUntil(kind, undefined)).toEqual({ spec: null });
  });

  it("refuses an object that names no condition", () => {
    expect(resolveUntil("acknowledge", {})).toHaveProperty("error");
    expect(resolveUntil("acknowledge", { settleMs: 1_000 })).toHaveProperty("error");
  });
});

describe("startUntil", () => {
  it("returns no watch for none, or for a session with no factory", async () => {
    const humanWatch = vi.fn();
    expect(await startUntil({ humanWatch }, null)).toEqual({ watch: null });
    expect(humanWatch).not.toHaveBeenCalled();
    expect(await startUntil({}, "auto")).toEqual({ watch: null });
  });

  it("stops and drops an auto watch that did not arm", async () => {
    const w = fakeWatch(false);
    expect(await startUntil({ humanWatch: async () => w }, "auto")).toEqual({ watch: null });
    expect(w.stop).toHaveBeenCalled();
  });

  it("keeps an armed watch", async () => {
    const w = fakeWatch(true);
    expect(await startUntil({ humanWatch: async () => w }, { urlLeft: true })).toEqual({
      watch: w,
    });
  });

  it("turns a selector that does not parse into an error, and any other failure into no watch", async () => {
    const bad = await startUntil(
      {
        humanWatch: async () => {
          throw new UntilSpecError("await_human: until.selectorGone is not a valid selector");
        },
      },
      { selectorGone: "###" },
    );
    expect(bad).toEqual({ error: "await_human: until.selectorGone is not a valid selector" });
    const failed = await startUntil(
      {
        humanWatch: async () => {
          throw new Error("target closed");
        },
      },
      "auto",
    );
    expect(failed).toEqual({ watch: null });
  });
});

describe("until.cookie on an attached session", () => {
  it("is refused before a watch starts; other conditions still run", async () => {
    const humanWatch = vi.fn(async () => fakeWatch(true));
    const r = await startUntil({ humanWatch, mode: "attached" }, { cookie: { name: "sid" } });
    expect(r).toHaveProperty("error");
    expect((r as { error: string }).error).toContain("attached session");
    expect(humanWatch).not.toHaveBeenCalled();
    expect(await startUntil({ humanWatch, mode: "attached" }, { urlLeft: true })).toHaveProperty(
      "watch",
    );
    expect(
      await startUntil({ humanWatch, mode: "incognito" }, { cookie: { name: "sid" } }),
    ).toHaveProperty("watch");
  });
});

describe("withUntilWatch", () => {
  it("stops the watch when the body throws", async () => {
    const w = fakeWatch(true);
    const run = withUntilWatch(
      { humanWatch: async () => w },
      "auto",
      (e) => e,
      async () => {
        throw new Error("injected");
      },
    );
    await expect(run).rejects.toThrow("injected");
    expect(w.stop).toHaveBeenCalledTimes(1);
  });

  it("stops the watch after a normal end, and runs nothing on a refusal", async () => {
    const w = fakeWatch(true);
    const body = vi.fn(async (watch: DetectionWatch | null) => (watch === w ? "ran" : "no"));
    expect(await withUntilWatch({ humanWatch: async () => w }, "auto", (e) => e, body)).toBe("ran");
    expect(w.stop).toHaveBeenCalledTimes(1);
    const refused = await withUntilWatch(
      {
        humanWatch: async () => {
          throw new UntilSpecError("bad selector");
        },
      },
      { selectorGone: "[[" },
      (e) => `refused: ${e}`,
      body,
    );
    expect(refused).toBe("refused: bad selector");
    expect(body).toHaveBeenCalledTimes(1);
  });
});

describe("endWhenDetected", () => {
  const D1 = { rule: "auto", url: "https://app.test/home" } as const;
  const D2 = { rule: "auto", url: "https://app.test/dashboard" } as const;

  it("asks the watch at the countdown's end, and waits for the next detection when it lapsed", async () => {
    let nextResolve!: (d: typeof D2) => void;
    const watch = {
      ...fakeWatch(true),
      settled: Promise.resolve(D1),
      holds: vi.fn(() => false),
      next: vi.fn(() => new Promise<typeof D2>((r) => (nextResolve = r))),
    };
    const outcomes = ["lapsed", "completed"];
    const calls: unknown[] = [];
    const bridge = {
      completeDetected: vi.fn(async (_t: string, d: unknown, still?: () => boolean) => {
        calls.push(d);
        still?.();
        return outcomes.shift();
      }),
    } as unknown as BrowxBridge;
    endWhenDetected(bridge, "t", watch);
    await vi.waitFor(() => expect(watch.next).toHaveBeenCalledTimes(1));
    expect(watch.holds).toHaveBeenCalled();
    nextResolve(D2);
    await vi.waitFor(() => expect(calls).toEqual([D1, D2]));
    expect(watch.stop).not.toHaveBeenCalled();
  });

  it("stops the watch on a veto", async () => {
    const watch = { ...fakeWatch(true), settled: Promise.resolve(D1) };
    const bridge = { completeDetected: vi.fn(async () => "vetoed") } as unknown as BrowxBridge;
    endWhenDetected(bridge, "t", watch);
    await vi.waitFor(() => expect(watch.stop).toHaveBeenCalled());
  });

  it("swallows rejections from watch.settled, completeDetected, and watch.next without unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      const settledFail = {
        ...fakeWatch(true),
        settled: Promise.reject(new Error("page crashed")),
      };
      const bridgeOk = {
        completeDetected: vi.fn(async () => "completed"),
      } as unknown as BrowxBridge;
      endWhenDetected(bridgeOk, "t1", settledFail);

      const completeFail = {
        ...fakeWatch(true),
        settled: Promise.resolve(D1),
        stop: vi.fn(async () => {
          throw new Error("stop failed");
        }),
      };
      const bridgeFail = {
        completeDetected: vi.fn(async () => {
          throw new Error("bridge closed");
        }),
      } as unknown as BrowxBridge;
      endWhenDetected(bridgeFail, "t2", completeFail);

      const nextFail = {
        ...fakeWatch(true),
        settled: Promise.resolve(D1),
        next: vi.fn(() => Promise.reject(new Error("watch torn down"))),
      };
      const bridgeLapsed = {
        completeDetected: vi.fn(async () => "lapsed"),
      } as unknown as BrowxBridge;
      endWhenDetected(bridgeLapsed, "t3", nextFail);

      await new Promise((r) => setTimeout(r, 25));
      expect(bridgeOk.completeDetected).not.toHaveBeenCalled();
      expect(bridgeFail.completeDetected).toHaveBeenCalledTimes(1);
      expect(nextFail.next).toHaveBeenCalledTimes(1);
      expect(settledFail.stop).toHaveBeenCalledTimes(1);
      expect(completeFail.stop).toHaveBeenCalledTimes(1);
      expect(nextFail.stop).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
