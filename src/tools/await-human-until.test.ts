import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { resolveUntil, startUntil, untilSchema, withUntilWatch } from "./await-human-until.js";
import { UntilSpecError, type DetectionWatch } from "../page/until-conditions.js";

const schema = untilSchema(z);

function fakeWatch(armed: boolean): DetectionWatch & { stop: ReturnType<typeof vi.fn> } {
  return {
    armed,
    settled: new Promise(() => undefined),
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
