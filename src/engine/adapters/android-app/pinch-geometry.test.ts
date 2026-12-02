import { describe, expect, it } from "vitest";
import { computePinchGeometry, computeSystemEdgeMargins } from "./pinch-geometry.js";

const PHONE_1080 = { width: 1080, height: 2400 };

describe("computeSystemEdgeMargins", () => {
  it("applies max(48, 5% width) horizontal and max(96, 6% height) vertical strips", () => {
    expect(computeSystemEdgeMargins(PHONE_1080)).toEqual({
      left: 54,
      right: 54,
      top: 144,
      bottom: 144,
    });
    expect(computeSystemEdgeMargins({ width: 720, height: 1280 })).toEqual({
      left: 48,
      right: 48,
      top: 96,
      bottom: 96,
    });
  });
});

describe("computePinchGeometry", () => {
  it("computes rounded horizontal symmetric coordinates and default timing", () => {
    const plan = computePinchGeometry({
      coords: { x: 540.4, y: 1200.6 },
      scale: 2,
      displaySize: PHONE_1080,
    });

    expect(plan.center).toEqual({ x: 540, y: 1201 });
    expect(plan.startOffset).toBe(40);
    expect(plan.endOffset).toBe(80);
    expect(plan.steps).toBe(12);
    expect(plan.durationMs).toBe(240);
    expect(plan.p0Start).toEqual({ x: 500, y: 1201 });
    expect(plan.p1Start).toEqual({ x: 580, y: 1201 });
    expect(plan.p0End).toEqual({ x: 460, y: 1201 });
    expect(plan.p1End).toEqual({ x: 620, y: 1201 });
    expect(plan.helperArgs).toEqual([500, 1201, 460, 1201, 580, 1201, 620, 1201, 240, 12]);
  });

  it("clamps durationMs to [180, 2000] and steps to [1, 100] and handles pinch-in scale < 1", () => {
    const fast = computePinchGeometry({
      coords: { x: 540, y: 1200 },
      scale: 0.5,
      steps: 2,
      startOffset: 100,
      displaySize: PHONE_1080,
    });
    expect(fast.steps).toBe(2);
    expect(fast.durationMs).toBe(180);
    expect(fast.endOffset).toBe(50);

    const slow = computePinchGeometry({
      coords: { x: 540, y: 1200 },
      scale: 1.5,
      steps: 150,
      startOffset: 60,
      displaySize: PHONE_1080,
    });
    expect(slow.steps).toBe(100);
    expect(slow.durationMs).toBe(2000);
  });

  it("rounds float coordinates before G7 edge validation", () => {
    // Left margin on 1080 is 54 (safe x >= 54).
    // x = 93.4 -> cx = 93 -> p0Start.x = 53 (inside strip -> refused).
    expect(() =>
      computePinchGeometry({
        coords: { x: 93.4, y: 1200 },
        scale: 1,
        startOffset: 40,
        displaySize: PHONE_1080,
      }),
    ).toThrow(/android-pinch-system-edge-refused/);

    // x = 93.6 -> cx = 94 -> p0Start.x = 54 (exact safe boundary -> allowed).
    const ok = computePinchGeometry({
      coords: { x: 93.6, y: 1200 },
      scale: 1,
      startOffset: 40,
      displaySize: PHONE_1080,
    });
    expect(ok.p0Start.x).toBe(54);
  });

  it("refuses endpoints outside display bounds without silently clamping", () => {
    expect(() =>
      computePinchGeometry({
        coords: { x: 20, y: 1200 },
        scale: 2,
        startOffset: 40,
        displaySize: PHONE_1080,
      }),
    ).toThrow(/android-pinch-out-of-bounds/);

    expect(() =>
      computePinchGeometry({
        coords: { x: 1000, y: 1200 },
        scale: 3,
        startOffset: 40,
        displaySize: PHONE_1080,
      }),
    ).toThrow(/android-pinch-out-of-bounds/);
  });

  it("enforces optional frontmost app root window bounds (physical device G6)", () => {
    const appBounds = { x: 200, y: 300, width: 600, height: 1400 };

    const inside = computePinchGeometry({
      coords: { x: 500, y: 1000 },
      scale: 2,
      startOffset: 40,
      displaySize: PHONE_1080,
      appBounds,
    });
    expect(inside.p0End.x).toBe(420);
    expect(inside.p1End.x).toBe(580);

    // Endpoint p1End.x = 760 + 80 = 840 >= 800 (appBounds.x + width).
    expect(() =>
      computePinchGeometry({
        coords: { x: 760, y: 1000 },
        scale: 2,
        startOffset: 40,
        displaySize: PHONE_1080,
        appBounds,
      }),
    ).toThrow(/android-pinch-out-of-bounds/);

    // App bounds refusal also wins even when another endpoint sits in an edge strip:
    // p0Start.x = 50 (in left edge strip < 54), p0End.x = 10 (< appBounds.x = 200).
    expect(() =>
      computePinchGeometry({
        coords: { x: 90, y: 1000 },
        scale: 2,
        startOffset: 40,
        displaySize: PHONE_1080,
        appBounds,
      }),
    ).toThrow(/android-pinch-out-of-bounds/);
  });

  it("refuses endpoints inside left, right, top, and bottom system-gesture edge strips", () => {
    // Left strip (< 54)
    expect(() =>
      computePinchGeometry({
        coords: { x: 100, y: 1200 },
        scale: 2,
        startOffset: 40,
        displaySize: PHONE_1080,
      }),
    ).toThrow(/android-pinch-system-edge-refused/);

    // Right strip (>= 1080 - 54 = 1026)
    expect(() =>
      computePinchGeometry({
        coords: { x: 960, y: 1200 },
        scale: 2,
        startOffset: 40,
        displaySize: PHONE_1080,
      }),
    ).toThrow(/android-pinch-system-edge-refused/);

    // Top strip (< 144)
    expect(() =>
      computePinchGeometry({
        coords: { x: 540, y: 143 },
        scale: 1.5,
        displaySize: PHONE_1080,
      }),
    ).toThrow(/android-pinch-system-edge-refused/);

    // Bottom strip (>= 2400 - 144 = 2256)
    expect(() =>
      computePinchGeometry({
        coords: { x: 540, y: 2256 },
        scale: 1.5,
        displaySize: PHONE_1080,
      }),
    ).toThrow(/android-pinch-system-edge-refused/);
  });

  it("rejects non-finite or non-positive inputs cleanly", () => {
    expect(() =>
      computePinchGeometry({
        coords: { x: Number.NaN, y: 500 },
        scale: 2,
        displaySize: PHONE_1080,
      }),
    ).toThrow(/android-pinch-invalid-args/);

    expect(() =>
      computePinchGeometry({
        coords: { x: 500, y: 500 },
        scale: 0,
        displaySize: PHONE_1080,
      }),
    ).toThrow(/android-pinch-invalid-args/);

    expect(() =>
      computePinchGeometry({
        coords: { x: 500, y: 500 },
        scale: 2,
        displaySize: PHONE_1080,
        appBounds: { x: Number.NaN, y: 0, width: 1000, height: 2000 },
      }),
    ).toThrow(/android-pinch-invalid-args/);

    expect(() =>
      computePinchGeometry({
        coords: { x: 500, y: 500 },
        scale: 2,
        displaySize: PHONE_1080,
        appBounds: { x: 0, y: Number.POSITIVE_INFINITY, width: 1000, height: 2000 },
      }),
    ).toThrow(/android-pinch-invalid-args/);
  });
});
