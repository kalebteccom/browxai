import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CDPSession } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERF_TRACE_MAX_MB_ENV } from "../util/capture-limits.js";
import { runLayoutThrashTrace } from "./layout-thrash.js";

let ws: string;
beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "browx-thrash-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(ws, { recursive: true, force: true });
});

/** A CDP session whose trace sends `events` in one batch after `Tracing.end`. */
function tracing(events: unknown[]) {
  const cdp = new EventEmitter();
  Object.assign(cdp, {
    send: async (method: string) => {
      if (method === "Tracing.end") {
        setImmediate(() => {
          cdp.emit("Tracing.dataCollected", { value: events });
          cdp.emit("Tracing.tracingComplete");
        });
      }
      return {};
    },
  });
  return cdp as unknown as CDPSession & EventEmitter;
}

describe("runLayoutThrashTrace", () => {
  it("writes the trace and counts its events", async () => {
    const cdp = tracing([{ name: "LayoutShift", ph: "I", args: {} }]);
    const out = await runLayoutThrashTrace(cdp, ws, "s", { durationMs: 1 });
    expect(out.layoutShiftsCount).toBe(1);
    expect(existsSync(out.tracePath)).toBe(true);
    expect(cdp.eventNames()).toEqual([]);
  });

  it("discards a trace past the byte limit and writes nothing", async () => {
    vi.stubEnv(PERF_TRACE_MAX_MB_ENV, "1");
    const cdp = tracing([{ name: "x".repeat(1024 * 1024) }]);
    await expect(runLayoutThrashTrace(cdp, ws, "s", { durationMs: 1 })).rejects.toThrow(
      /^layout_thrash_trace: the trace passed the 1\.0 MiB limit/,
    );
    expect(existsSync(join(ws, "perf"))).toBe(false);
    expect(cdp.eventNames()).toEqual([]);
  });
});
