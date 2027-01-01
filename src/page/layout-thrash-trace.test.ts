import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CDPSession } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CaptureBytesInFlight, PERF_TRACE_MAX_MB_ENV } from "../util/capture-limits.js";
import { SecretRegistry } from "../util/secrets.js";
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

  it("holds the global capture budget until after the trace file is written to disk", async () => {
    const budget = new CaptureBytesInFlight(1_000_000);
    let filesAtRelease = -1;
    let releasedBytes = 0;
    const origRelease = budget.release.bind(budget);
    budget.release = (n: number) => {
      if (n > 0) {
        releasedBytes = n;
        const perfDir = join(ws, "perf");
        filesAtRelease = existsSync(perfDir) ? readdirSync(perfDir).length : 0;
      }
      origRelease(n);
    };

    const cdp = tracing([{ name: "LayoutShift", ph: "I", args: { pad: "a".repeat(200) } }]);
    const out = await runLayoutThrashTrace(cdp, ws, "s", { durationMs: 1, inFlight: budget });
    expect(existsSync(out.tracePath)).toBe(true);
    expect(releasedBytes).toBeGreaterThan(0);
    expect(filesAtRelease).toBe(1);
    expect(budget.current()).toBe(0);
  });

  it("writes the trace file owner-only (0o600 on POSIX)", async () => {
    const cdp = tracing([{ name: "LayoutShift", ph: "I", args: {} }]);
    const out = await runLayoutThrashTrace(cdp, ws, "s", { durationMs: 1 });
    if (process.platform !== "win32") {
      expect(statSync(out.tracePath).mode & 0o777).toBe(0o600);
      expect(statSync(join(ws, "perf")).mode & 0o777).toBe(0o700);
    }
  });

  it("redacts registered secrets and built-in token patterns in trace JSON and origins", async () => {
    const secrets = new SecretRegistry();
    const sessionSecret = "super-secret-session-value-99";
    secrets.register({ name: "API_TOKEN", value: sessionSecret });
    const builtInKey = `sk-ant-${"a".repeat(28)}`;
    const cdp = tracing([
      {
        name: "LayoutShift",
        ph: "I",
        args: {
          note: `leak=${sessionSecret}\n${builtInKey}`,
          [builtInKey]: "keyed",
          data: {
            stackTrace: [
              {
                functionName: "tick",
                url: `https://example.test/${sessionSecret}/${builtInKey}.js`,
                lineNumber: 1,
                columnNumber: 2,
              },
            ],
          },
        },
      },
    ]);
    const out = await runLayoutThrashTrace(cdp, ws, `sess-${sessionSecret}`, {
      durationMs: 1,
      secrets,
    });
    const raw = readFileSync(out.tracePath, "utf8");
    expect(raw).not.toContain(sessionSecret);
    expect(raw).not.toContain(builtInKey);
    expect(raw).toContain("<API_TOKEN>");
    expect(raw).toContain("[REDACTED:anthropic-key]");
    expect(out.eventsByOrigin[0]?.originatingStack).toBe(
      "tick@https://example.test/<API_TOKEN>/[REDACTED:anthropic-key].js:1:2",
    );
  });

  it("redacts newly added built-in patterns (Stripe, PEM) in trace JSON even without a registry", async () => {
    const fakeStripe = `sk_live_${"FakeStripeKey0123456789abcdefgh"}`;
    const fakePem = "-----BEGIN PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END PRIVATE KEY-----";
    const cdp = tracing([
      { name: "LayoutShift", ph: "I", args: { stripe: fakeStripe, pem: fakePem } },
    ]);
    const out = await runLayoutThrashTrace(cdp, ws, "s", { durationMs: 1 });
    const raw = readFileSync(out.tracePath, "utf8");
    expect(raw).not.toContain(fakeStripe);
    expect(raw).not.toContain("MIIEowIBAAKCAQEA");
    expect(raw).toContain("[REDACTED:stripe-key]");
    expect(raw).toContain("[REDACTED:private-key]");
  });
});
