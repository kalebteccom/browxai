import { EventEmitter } from "node:events";
import type { CDPSession } from "playwright-core";
import { describe, expect, it } from "vitest";
import { CaptureBytesInFlight } from "../util/capture-limits.js";
import { collectAuditData } from "./perf-audit-runner.js";

/** A CDP session that runs `during` once the trace starts and ends the trace when told. */
function fakeCdp(during: (cdp: EventEmitter) => void) {
  const cdp = new EventEmitter();
  const sent: string[] = [];
  Object.assign(cdp, {
    send: async (method: string) => {
      sent.push(method);
      if (method === "Tracing.start") during(cdp);
      if (method === "Tracing.end") setImmediate(() => cdp.emit("Tracing.tracingComplete"));
      return {};
    },
  });
  return { cdp: cdp as unknown as CDPSession & EventEmitter, sent };
}

describe("collectAuditData", () => {
  it("gives each response the size its own request finished with", async () => {
    const { cdp } = fakeCdp((c) => {
      for (const id of ["a", "b"]) {
        c.emit("Network.responseReceived", {
          requestId: id,
          response: { url: `https://x.test/${id}`, status: 200, encodedDataLength: 120 },
        });
      }
      c.emit("Network.loadingFinished", { requestId: "a", encodedDataLength: 900_000 });
      c.emit("Network.loadingFinished", { requestId: "unknown", encodedDataLength: 5 });
    });
    const data = await collectAuditData(cdp, 1);
    expect(data.responses.map((r) => [r.url, r.encodedDataLength])).toEqual([
      ["https://x.test/a", 900_000],
      ["https://x.test/b", 120],
    ]);
  });

  it("fails past the byte limit, and leaves no listener, coverage or held bytes", async () => {
    const budget = new CaptureBytesInFlight(100);
    const { cdp, sent } = fakeCdp((c) => {
      c.emit("Tracing.dataCollected", { value: [{ name: "small" }] });
      c.emit("Tracing.dataCollected", { value: [{ name: "x".repeat(200) }] });
    });
    await expect(collectAuditData(cdp, 1, budget)).rejects.toThrow(/^perf_audit: .*discarded/);
    expect(budget.current()).toBe(0);
    expect(sent).toContain("Profiler.stopPreciseCoverage");
    expect(cdp.eventNames()).toEqual([]);
  });

  it("returns the events of a trace within the limit and gives its bytes back", async () => {
    const budget = new CaptureBytesInFlight(100);
    const { cdp } = fakeCdp((c) => {
      c.emit("Tracing.dataCollected", { value: [{ name: "one" }] });
    });
    const data = await collectAuditData(cdp, 1, budget);
    expect(data.traceEvents).toEqual([{ name: "one" }]);
    expect(budget.current()).toBe(0);
    expect(cdp.eventNames()).toEqual([]);
  });
});
