import { describe, expect, it } from "vitest";
import { watchWindow } from "./watch.js";
import type { ActionContext } from "./actionresult.js";

function makeWatchContext(opts: { throwOnSample?: boolean; onClose?: () => void } = {}) {
  let opened = 0;
  let closed = 0;
  const ctx = {
    network: {
      openActionTap: () => ({
        open: async () => {
          opened++;
        },
        close: async () => {
          closed++;
          opts.onClose?.();
          return { summary: { total: 0, byType: {}, failed: 0 }, requests: [] };
        },
      }),
    },
    refs: {
      sample: async (fn: () => Promise<unknown>) => {
        if (opts.throwOnSample) throw new Error("sample exploded");
        return fn();
      },
    },
    snapshot: {
      a11yTree: async () => ({
        role: "WebArea",
        ref: "e0",
        children: [{ role: "alert", name: "Saved", ref: "e1", children: [] }],
      }),
    },
    testAttributes: [],
    console: {
      errorsSince: () => [],
      pageErrorsSince: () => [],
      warningCountSince: () => 0,
    },
    ws: {
      since: () => [],
    },
  } as unknown as ActionContext;
  return { ctx, opened: () => opened, closed: () => closed };
}

describe("watchWindow resilience", () => {
  it("clamps non-finite durationMs and sampleMs instead of spinning or producing NaN", async () => {
    const { ctx, opened, closed } = makeWatchContext();
    const res = await watchWindow(ctx, { durationMs: Number.NaN, sampleMs: Number.NaN });
    expect(res.durationMs).toBe(1);
    expect(res.samples).toBeGreaterThanOrEqual(1);
    expect(opened()).toBe(1);
    expect(closed()).toBe(1);
  });

  it("closes the network ActionTap in finally even when sampling throws", async () => {
    const { ctx, opened, closed } = makeWatchContext();
    // Force a synchronous throw from refs.sample before the inner .catch attaches.
    (ctx as unknown as { refs: { sample: () => never } }).refs = {
      sample: () => {
        throw new Error("sync sample crash");
      },
    };
    await expect(watchWindow(ctx, { durationMs: 20, sampleMs: 50 })).rejects.toThrow(
      "sync sample crash",
    );
    expect(opened()).toBe(1);
    expect(closed()).toBe(1);
  });

  it("does not overshoot a short durationMs by a full sampleMs interval", async () => {
    const { ctx } = makeWatchContext();
    const t0 = Date.now();
    const res = await watchWindow(ctx, { durationMs: 25, sampleMs: 5_000 });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(res.durationMs).toBe(25);
  });
});
