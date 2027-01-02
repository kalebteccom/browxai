import { EventEmitter } from "node:events";
import type { CDPSession } from "playwright-core";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CaptureBytesInFlight } from "../util/capture-limits.js";
import {
  AUDIT_MAX_RESPONSE_FIELD_BYTES,
  AUDIT_MAX_RESPONSES,
  AUDIT_MAX_URL_CHARS,
  capUtf8Bytes,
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

  it("caps oversized mimeType and cacheControl strings by UTF-8 bytes without splitting surrogates", async () => {
    const oversizedMime = "image/" + "😀".repeat(AUDIT_MAX_RESPONSE_FIELD_BYTES);
    const oversizedCache = "public, " + "é".repeat(AUDIT_MAX_RESPONSE_FIELD_BYTES);
    const { cdp } = fakeCdp((c) => {
      c.emit("Network.responseReceived", {
        requestId: "r1",
        response: {
          url: "https://x.test/a.png",
          status: 200,
          mimeType: oversizedMime,
          headers: { "Cache-Control": oversizedCache },
        },
      });
    });
    const data = await collectAuditData(cdp, 1);
    const meta = data.responses[0]!;
    expect(meta.mimeType).toBeDefined();
    expect(meta.cacheControl).toBeDefined();
    expect(Buffer.byteLength(meta.mimeType!, "utf8")).toBeLessThanOrEqual(
      AUDIT_MAX_RESPONSE_FIELD_BYTES,
    );
    expect(Buffer.byteLength(meta.cacheControl!, "utf8")).toBeLessThanOrEqual(
      AUDIT_MAX_RESPONSE_FIELD_BYTES,
    );
    expect(meta.mimeType!.startsWith("image/😀")).toBe(true);
    expect(meta.cacheControl!.startsWith("public, é")).toBe(true);
    // Round-tripping through UTF-8 replaces any lone surrogate with U+FFFD.
    expect(Buffer.from(meta.mimeType!, "utf8").toString("utf8")).toBe(meta.mimeType);
    expect(Buffer.from(meta.cacheControl!, "utf8").toString("utf8")).toBe(meta.cacheControl);
  });

  it("masks a registered value in a header before the byte cap cuts it", async () => {
    const SECRET = "SEKRETvalue1";
    const secrets = {
      size: () => 1,
      maskSlack: () => SECRET.length - 1,
      applyMaskInText: (t: string) => t.split(SECRET).join("<S>"),
    };
    const head = "private, ";
    const cache = `${head}${"a".repeat(AUDIT_MAX_RESPONSE_FIELD_BYTES - head.length - 4)}${SECRET}`;
    const { cdp } = fakeCdp((c) => {
      c.emit("Network.responseReceived", {
        requestId: "r1",
        response: { url: "https://x.test/a", status: 200, headers: { "cache-control": cache } },
      });
    });
    const data = await collectAuditData(cdp, 1, undefined, secrets);
    const kept = data.responses[0]!.cacheControl!;
    expect(Buffer.byteLength(kept, "utf8")).toBeLessThanOrEqual(AUDIT_MAX_RESPONSE_FIELD_BYTES);
    expect(kept).not.toContain(SECRET.slice(0, 4));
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

describe("capUtf8Bytes", () => {
  it("returns short values unchanged and truncates multi-byte characters cleanly", () => {
    expect(capUtf8Bytes("text/html", 16)).toBe("text/html");
    expect(capUtf8Bytes("a😀b", 4)).toBe("a");
    expect(capUtf8Bytes("a😀b", 5)).toBe("a😀");
    expect(capUtf8Bytes("€€", 5)).toBe("€");
    expect(capUtf8Bytes("éé", 3)).toBe("é");
    expect(capUtf8Bytes("abc", 0)).toBe("");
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

  it("holds the global capture budget until after audit trace evidence is written to disk", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "browx-audit-budget-"));
    try {
      const budget = new CaptureBytesInFlight(1_000_000);
      let filesAtRelease = -1;
      let releasedBytes = 0;
      const origRelease = budget.release.bind(budget);
      budget.release = (n: number) => {
        if (n > 0) {
          releasedBytes = n;
          const perfDir = join(workspace, "perf");
          filesAtRelease = existsSync(perfDir) ? readdirSync(perfDir).length : 0;
        }
        origRelease(n);
      };

      const { cdp } = fakeCdp((c) => {
        c.emit("Tracing.dataCollected", { value: [{ name: "RunTask", dur: 60_000 }] });
      });
      await runPerfAudit(cdp, workspace, "s1", {
        categories: ["long-tasks"],
        durationMs: 1,
        inFlight: budget,
      });
      expect(releasedBytes).toBeGreaterThan(0);
      expect(filesAtRelease).toBeGreaterThanOrEqual(1);
      expect(budget.current()).toBe(0);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe("runPerfAudit while a coverage run is on", () => {
  it("leaves that run alone and says unused code was not checked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "browx-audit-coverage-"));
    try {
      const { cdp, sent } = fakeCdp(() => undefined);
      const r = await runPerfAudit(cdp, dir, "s", { durationMs: 1, coverageInUse: true });
      expect(sent.filter((m) => /^(Profiler|CSS)\./.test(m))).toEqual([]);
      expect(r.evidence.coveragePath).toBeUndefined();
      expect(r.report.warnings).toEqual([expect.stringContaining("Call `coverage_stop` first")]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the audit's trace categories", () => {
  it("include the one that puts a script stack on a forced layout", async () => {
    let params: unknown;
    const { cdp } = fakeCdp(() => undefined);
    const send = cdp.send.bind(cdp) as (m: string, p?: unknown) => Promise<unknown>;
    Object.assign(cdp, {
      send: (m: string, p?: unknown) => {
        if (m === "Tracing.start") params = p;
        return send(m, p);
      },
    });
    await collectAuditData(cdp, 1);
    expect(params).toMatchObject({
      traceConfig: {
        includedCategories: expect.arrayContaining([
          "disabled-by-default-devtools.timeline.stack",
        ]) as unknown,
      },
    });
  });
});
