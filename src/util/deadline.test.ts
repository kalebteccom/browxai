import { describe, it, expect, vi } from "vitest";
import {
  withDeadline,
  clampTimeout,
  resolveNavigateTimeout,
  DeadlineError,
  COLD_FIRST_NAVIGATE_TIMEOUT_MS,
  DEFAULT_ACTION_TIMEOUT_MS,
  MAX_ACTION_TIMEOUT_MS,
  MIN_ACTION_TIMEOUT_MS,
  TEARDOWN_PAGE_CALL_MS,
  teardownCall,
} from "./deadline.js";

describe("withDeadline", () => {
  it("resolves with the value when the op beats the deadline", async () => {
    await expect(withDeadline(Promise.resolve(42), 1000, "x")).resolves.toBe(42);
  });

  it("rejects with DeadlineError when the op exceeds the deadline", async () => {
    vi.useFakeTimers();
    try {
      const slow = new Promise((r) => setTimeout(r, 50));
      const assertion = expect(withDeadline(slow, 5, "click")).rejects.toBeInstanceOf(
        DeadlineError,
      );
      await vi.advanceTimersByTimeAsync(50);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("propagates the op's own rejection (not masked by the timer)", async () => {
    await expect(withDeadline(Promise.reject(new Error("boom")), 1000, "x")).rejects.toThrow(
      "boom",
    );
  });

  it("clamps finite ms > 0x7fffffff so setTimeout does not overflow to 1 ms", async () => {
    vi.useFakeTimers();
    try {
      let settled = false;
      const pending = withDeadline(
        new Promise((r) => setTimeout(() => r("ok"), 500)),
        0x7fff_ffff + 10_000,
        "huge",
      ).then((v) => {
        settled = true;
        return v;
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(490);
      await expect(pending).resolves.toBe("ok");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("clampTimeout — ceiling", () => {
  it("uses the fallback when no request is given", () => {
    expect(clampTimeout(undefined, DEFAULT_ACTION_TIMEOUT_MS)).toEqual({
      ms: DEFAULT_ACTION_TIMEOUT_MS,
    });
  });

  it("clamps an over-ceiling (insane) value and emits a deterrent warning", () => {
    const r = clampTimeout(7_200_000, DEFAULT_ACTION_TIMEOUT_MS); // 2h
    expect(r.ms).toBe(MAX_ACTION_TIMEOUT_MS);
    expect(r.warning).toMatch(/exceeds the 1h hard ceiling/);
    expect(r.warning).toMatch(/essentially always a mistake/);
  });

  it("floors a sub-minimum request", () => {
    expect(clampTimeout(0, DEFAULT_ACTION_TIMEOUT_MS).ms).toBe(MIN_ACTION_TIMEOUT_MS);
  });

  it("falls back safely on NaN requested or non-finite fallback", () => {
    expect(clampTimeout(Number.NaN, DEFAULT_ACTION_TIMEOUT_MS)).toEqual({
      ms: DEFAULT_ACTION_TIMEOUT_MS,
    });
    expect(clampTimeout(undefined, Number.NaN)).toEqual({
      ms: DEFAULT_ACTION_TIMEOUT_MS,
    });
    expect(clampTimeout(Number.POSITIVE_INFINITY, DEFAULT_ACTION_TIMEOUT_MS).ms).toBe(
      MAX_ACTION_TIMEOUT_MS,
    );
    expect(clampTimeout(Number.NEGATIVE_INFINITY, DEFAULT_ACTION_TIMEOUT_MS).ms).toBe(
      MIN_ACTION_TIMEOUT_MS,
    );
  });
});

describe("resolveNavigateTimeout", () => {
  it("applies the cold-start floor on a first navigate off about:blank with default budget", () => {
    expect(resolveNavigateTimeout(undefined, DEFAULT_ACTION_TIMEOUT_MS, true)).toEqual({
      ms: COLD_FIRST_NAVIGATE_TIMEOUT_MS,
    });
  });

  it("keeps the 5s default on warm navigations", () => {
    expect(resolveNavigateTimeout(undefined, DEFAULT_ACTION_TIMEOUT_MS, false)).toEqual({
      ms: DEFAULT_ACTION_TIMEOUT_MS,
    });
  });

  it("lets an explicit timeoutMs win both below and above the floor", () => {
    expect(resolveNavigateTimeout(3_000, DEFAULT_ACTION_TIMEOUT_MS, true)).toEqual({ ms: 3_000 });
    expect(resolveNavigateTimeout(20_000, DEFAULT_ACTION_TIMEOUT_MS, true)).toEqual({ ms: 20_000 });
  });

  it("does not raise a configured budget lowered below the 5s default", () => {
    expect(resolveNavigateTimeout(undefined, 2_000, true)).toEqual({ ms: 2_000 });
  });

  it("preserves a configured budget already above the cold-start floor", () => {
    expect(resolveNavigateTimeout(undefined, 30_000, true)).toEqual({ ms: 30_000 });
  });
});

describe("teardownCall", () => {
  it("gives up on a page that never answers, and swallows a failed call", async () => {
    vi.useFakeTimers();
    try {
      let done = false;
      const call = teardownCall(new Promise(() => undefined)).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(TEARDOWN_PAGE_CALL_MS - 1);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await call;
      await expect(teardownCall(Promise.reject(new Error("closed")))).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
