import { describe, it, expect, vi } from "vitest";
import {
  sampleMetric,
  summariseSeries,
  shouldOmitSeries,
  AUTO_SUMMARY_THRESHOLD,
} from "./sample.js";

const fakePage = {} as never;
const fakeRefs = {} as never;

describe("sampleMetric — bounded sampler", () => {
  it("gives up when the page never finishes sampling", async () => {
    vi.useFakeTimers();
    try {
      const stalled = { evaluate: () => new Promise(() => {}) } as never;
      const run = sampleMetric(stalled, fakeRefs, { metric: "scrollTop", durationMs: 100 });
      const failed = expect(run).rejects.toThrow(/sample/);
      await vi.advanceTimersByTimeAsync(5_100);
      await failed;
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects bbox* metrics when there is no target (meaningless for window)", async () => {
    for (const m of ["bboxX", "bboxY", "bboxWidth", "bboxHeight"] as const) {
      await expect(
        sampleMetric(fakePage, fakeRefs, { metric: m, durationMs: 100 }),
      ).rejects.toThrow(/needs a target element/);
    }
  });
});

describe("summariseSeries — reducer", () => {
  it("reduces a flat series (no change → firstChangeTMs null, distinctCount 1)", () => {
    const s = [0, 100, 200, 300].map((tMs) => ({ tMs, value: 6500 }));
    expect(summariseSeries(s)).toEqual({
      count: 4,
      min: 6500,
      max: 6500,
      first: 6500,
      last: 6500,
      distinctCount: 1,
      firstChangeTMs: null,
    });
  });

  it("captures bounds + the tMs of the first deviation from `first`", () => {
    const s = [
      { tMs: 0, value: 10 },
      { tMs: 16, value: 10 },
      { tMs: 32, value: 14 }, // first change
      { tMs: 48, value: 9 }, // new min, but firstChange already set
    ];
    const r = summariseSeries(s);
    expect(r.first).toBe(10);
    expect(r.last).toBe(9);
    expect(r.min).toBe(9);
    expect(r.max).toBe(14);
    expect(r.distinctCount).toBe(3);
    expect(r.firstChangeTMs).toBe(32);
  });

  it("handles an empty series without throwing", () => {
    const r = summariseSeries([]);
    expect(r.count).toBe(0);
    expect(r.distinctCount).toBe(0);
    expect(r.firstChangeTMs).toBeNull();
  });
});

describe("shouldOmitSeries — tri-state series policy", () => {
  it("summary:true always omits, regardless of size", () => {
    expect(shouldOmitSeries(true, 1)).toBe(true);
    expect(shouldOmitSeries(true, 10_000)).toBe(true);
  });

  it("summary:false always includes, even for huge windows", () => {
    expect(shouldOmitSeries(false, AUTO_SUMMARY_THRESHOLD + 5_000)).toBe(false);
  });

  it("unset auto-omits only above the large-window threshold", () => {
    expect(shouldOmitSeries(undefined, AUTO_SUMMARY_THRESHOLD)).toBe(false);
    expect(shouldOmitSeries(undefined, AUTO_SUMMARY_THRESHOLD + 1)).toBe(true);
    expect(shouldOmitSeries(undefined, 5)).toBe(false);
  });
});
