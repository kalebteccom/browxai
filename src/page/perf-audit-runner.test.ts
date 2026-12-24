import { EventEmitter } from "node:events";
import type { CDPSession } from "playwright-core";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CaptureBytesInFlight } from "../util/capture-limits.js";
import {
  AUDIT_MAX_RESPONSES,
  AUDIT_MAX_URL_CHARS,
  collectAuditData,
  runPerfAudit,
} from "./perf-audit-runner.js";

/** A CDP session that runs `during` once the trace starts and ends the trace when told. */
function fakeCdp(during: (cdp: EventEmitter) => void, onSend?: (method: string) => void) {
  const cdp = new EventEmitter();
  const sent: string[] = [];
  Object.assign(cdp, {
    send: async (method: string) => {
      sent.push(method);
      onSend?.(method);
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

  it.each([
    ["count", AUDIT_MAX_RESPONSES + 2, "https://x.test/", AUDIT_MAX_RESPONSES],
    ["URL length", 3, "x".repeat(AUDIT_MAX_URL_CHARS / 2), 2],
  ])("keeps responses up to the %s limit and counts the rest", async (_label, sent, url, kept) => {
    const { cdp } = fakeCdp((c) => {
      for (let i = 0; i < sent; i++) {
        c.emit("Network.responseReceived", {
          requestId: String(i),
          response: { url, status: 200 },
        });
      }
    });
    const data = await collectAuditData(cdp, 1);
    expect(data.responses).toHaveLength(kept);
    expect(data.omittedResponses).toBe(sent - kept);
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
    let heldInCoverage = 0;
    const { cdp } = fakeCdp(
      (c) => void c.emit("Tracing.dataCollected", { value: [{ name: "one" }] }),
      (method) => {
        if (method === "Profiler.takePreciseCoverage") heldInCoverage = budget.current();
      },
    );
    const data = await collectAuditData(cdp, 1, budget);
    expect(data.traceEvents).toEqual([{ name: "one" }]);
    // Counted for as long as the audit still collects.
    expect(heldInCoverage).toBeGreaterThan(0);
    expect(budget.current()).toBe(0);
    expect(cdp.eventNames()).toEqual([]);
  });
});

describe("runPerfAudit", () => {
  it.each([
    ["unused-code", 1],
    ["long-tasks", 0],
  ])("with only %s asked for, warns %i time(s) about missing coverage", async (category, times) => {
    const workspace = mkdtempSync(join(tmpdir(), "browx-audit-"));
    try {
      const { cdp } = fakeCdp(
        () => undefined,
        (method) => {
          if (method === "Profiler.startPreciseCoverage") throw new Error("not supported");
        },
      );
      const { report } = await runPerfAudit(cdp, workspace, "s1", {
        categories: [category],
        durationMs: 1,
      });
      expect(report.warnings.filter((w) => w.includes("did not report coverage"))).toHaveLength(
        times,
      );
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
