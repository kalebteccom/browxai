import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { PerfTracingState } from "../page/perf.js";
import { CaptureBytesInFlight } from "../util/capture-limits.js";
import { registerDeepPerfTools } from "./deep-perf-tools.js";
import type { ToolHost, ToolResponse } from "./host.js";

let ws: string;

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "browx-perf-stop-tool-"));
});

afterEach(() => {
  rmSync(ws, { recursive: true, force: true });
});

function fakeCdp(events: unknown[]) {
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
  return cdp as unknown as Parameters<PerfTracingState["start"]>[0] & EventEmitter;
}

describe("perf_stop global capture budget hold", () => {
  it("keeps inFlight held until writeTraceFile finishes and releases in finally", async () => {
    const budget = new CaptureBytesInFlight(1_000_000);
    const tracePath = join(ws, "perf-traces", "held.json");
    let fileExistedAtRelease = false;
    let releasedBytes = 0;
    const origRelease = budget.release.bind(budget);
    budget.release = (n: number) => {
      if (n > 0) {
        releasedBytes = n;
        fileExistedAtRelease = existsSync(tracePath);
      }
      origRelease(n);
    };

    const perf = new PerfTracingState(budget, "perf_stop");
    const cdp = fakeCdp([{ name: "RunTask", dur: 75_000 }]);
    await perf.start(cdp);

    const handlers: Record<string, (args: Record<string, unknown>) => Promise<ToolResponse>> = {};
    const host = {
      z,
      register: (
        name: string,
        _meta: unknown,
        fn: (args: Record<string, unknown>) => Promise<ToolResponse>,
      ) => {
        handlers[name] = fn;
      },
      gateCheck: () => undefined,
      engineGate: () => undefined,
      entryFor: async () => ({
        id: "s1",
        mode: "incognito",
        perf,
        session: { engine: "chromium", cdp: () => cdp },
      }),
      workspace: { root: ws, sub: (n: string) => join(ws, n), defaultProfile: () => join(ws, "p") },
    } as unknown as ToolHost;

    registerDeepPerfTools(host);
    const res = await handlers.perf_stop!({ path: "perf-traces/held.json" });
    const parsed = JSON.parse((res.content[0] as { text: string }).text) as { ok: boolean };
    expect(parsed.ok).toBe(true);
    expect(releasedBytes).toBeGreaterThan(0);
    expect(fileExistedAtRelease).toBe(true);
    expect(budget.current()).toBe(0);

    // Also releases when writeTraceFile throws (e.g. path escaping workspace).
    await perf.start(cdp);
    const badRes = await handlers.perf_stop!({ path: "../escape.json" });
    const badParsed = JSON.parse((badRes.content[0] as { text: string }).text) as { ok: boolean };
    expect(badParsed.ok).toBe(false);
    expect(budget.current()).toBe(0);
  });
});

describe("perf_audit attached-session tracing refusal", () => {
  it("refuses attached sessions with byob-tracing-unsupported before touching CDP or file-io", async () => {
    const gateCalls: Array<[string, readonly string[] | undefined]> = [];
    const handlers: Record<string, (args: Record<string, unknown>) => Promise<ToolResponse>> = {};
    let cdpCalled = false;
    const host = {
      z,
      register: (
        name: string,
        _meta: unknown,
        fn: (args: Record<string, unknown>) => Promise<ToolResponse>,
      ) => {
        handlers[name] = fn;
      },
      gateCheck: (tool: string, extra?: readonly string[]) => {
        gateCalls.push([tool, extra]);
        return null;
      },
      engineGate: () => null,
      entryFor: async () => ({
        id: "attached-1",
        mode: "attached",
        session: {
          engine: "chromium",
          cdp: () => {
            cdpCalled = true;
            throw new Error("should not reach cdp");
          },
        },
      }),
      workspace: { root: ws, sub: (n: string) => join(ws, n), defaultProfile: () => join(ws, "p") },
    } as unknown as ToolHost;

    registerDeepPerfTools(host);
    const res = await handlers.perf_audit!({});
    const parsed = JSON.parse((res.content[0] as { text: string }).text) as {
      ok: boolean;
      code: string;
      session: string;
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("byob-tracing-unsupported");
    expect(parsed.session).toBe("attached-1");
    expect(cdpCalled).toBe(false);
    expect(gateCalls.some(([, extra]) => extra?.includes("file-io"))).toBe(false);
  });
});
