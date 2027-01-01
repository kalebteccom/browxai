import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  runSchedule,
  validateScheduleArgs,
  defaultScheduleDir,
  MAX_CAPTURES_PER_CALL,
  MAX_DURATION_MS,
  type ScheduleClock,
  type SnapFn,
} from "./screenshot-schedule.js";
import { SessionRegistry, type SessionEntry } from "../session/registry.js";

let WS: string;
beforeEach(() => {
  WS = mkdtempSync(join(tmpdir(), "browx-sched-"));
});
afterEach(() => {
  rmSync(WS, { recursive: true, force: true });
});

/** Tiny PNG-ish payload — the controller writes bytes verbatim. */
function fakePng(seed = 0): Buffer {
  const b = Buffer.alloc(32);
  b[0] = 0x89;
  b[1] = 0x50;
  b[2] = 0x4e;
  b[3] = 0x47;
  b[4] = seed & 0xff;
  return b;
}

/** Virtual clock — no real timers; sleeps advance `now` deterministically. */
function virtualClock(): ScheduleClock & { advance(ms: number): void } {
  let t = 1_000_000;
  return {
    now: () => t,
    sleep: (ms) => {
      t += Math.max(0, ms);
      return Promise.resolve();
    },
    advance: (ms) => {
      t += ms;
    },
  };
}

describe("validateScheduleArgs", () => {
  it.each([
    { name: "everyMs below the floor", args: { everyMs: 50, count: 2 }, error: /everyMs/ },
    { name: "everyMs above the ceiling", args: { everyMs: 60_001, count: 2 }, error: /everyMs/ },
    {
      name: "neither count nor durationMs supplied",
      args: { everyMs: 200 },
      error: /either `count`/,
    },
    {
      name: "both count and durationMs supplied (mutex)",
      args: { everyMs: 200, count: 3, durationMs: 1000 },
      error: /mutually exclusive/,
    },
    { name: "count below 1", args: { everyMs: 200, count: 0 }, error: /count/ },
    {
      name: "count above MAX_CAPTURES_PER_CALL",
      args: { everyMs: 200, count: MAX_CAPTURES_PER_CALL + 1 },
      error: /count/,
    },
    {
      name: "durationMs < everyMs (cadence couldn't fire even once)",
      args: { everyMs: 500, durationMs: 100 },
      error: /durationMs/,
    },
    {
      name: "durationMs above MAX_DURATION_MS",
      args: { everyMs: 500, durationMs: MAX_DURATION_MS + 1 },
      error: /durationMs/,
    },
    {
      name: "count * everyMs exceeding MAX_DURATION_MS (1000 * 60_000ms)",
      args: { everyMs: 60_000, count: 1000 },
      error: /MAX_DURATION_MS/,
    },
    {
      name: "count * everyMs just above MAX_DURATION_MS (61 * 60_000ms)",
      args: { everyMs: 60_000, count: 61 },
      error: /MAX_DURATION_MS/,
    },
  ])("rejects $name", ({ args, error }) => {
    expect(() => validateScheduleArgs({ ...args, intoDir: "x" })).toThrow(error);
  });

  it("accepts count * everyMs right at MAX_DURATION_MS (60 * 60_000ms)", () => {
    expect(() => validateScheduleArgs({ everyMs: 60_000, count: 60, intoDir: "x" })).not.toThrow();
  });
});

describe("runSchedule — happy paths", () => {
  it("count-bounded: writes exactly N files holding the snap bytes, with matching paths/capturedAt", async () => {
    let i = 0;
    const snap: SnapFn = () => Promise.resolve(fakePng(i++));
    const clock = virtualClock();
    const r = await runSchedule(
      snap,
      {
        everyMs: 200,
        count: 3,
        intoDir: "shots/run-a",
      },
      WS,
      clock,
    );
    expect(r.count).toBe(3);
    expect(r.paths).toHaveLength(3);
    expect(r.capturedAt).toHaveLength(3);
    expect(r.warnings).toEqual([]);
    expect(r.intoDir).toBe(join(WS, "shots/run-a"));
    for (const p of r.paths) expect(existsSync(p)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(r.paths[0]!).mode & 0o777).toBe(0o600);
      expect(statSync(r.intoDir).mode & 0o777).toBe(0o700);
    }
    // capturedAt should be roughly 0, 200, 400 (virtual clock is exact).
    expect(r.capturedAt[0]).toBe(0);
    expect(r.capturedAt[1]).toBe(200);
    expect(r.capturedAt[2]).toBe(400);
    // the files hold the bytes the snap returned, in order
    expect(readFileSync(r.paths[0]!)[4]).toBe(0);
    expect(readFileSync(r.paths[2]!)[4]).toBe(2);
  });

  it("duration-bounded: stops when wall-clock exceeds durationMs", async () => {
    const snap: SnapFn = () => Promise.resolve(fakePng());
    const clock = virtualClock();
    const r = await runSchedule(
      snap,
      {
        everyMs: 200,
        durationMs: 700,
        intoDir: "shots/dur",
      },
      WS,
      clock,
    );
    // 0ms, 200ms, 400ms, 600ms → 4 captures; the next tick would land at 800ms.
    expect(r.count).toBe(4);
    expect(r.capturedAt.every((t) => t < 700)).toBe(true);
  });

  it("file extension follows the format", async () => {
    const snap: SnapFn = () => Promise.resolve(fakePng());
    const clock = virtualClock();
    const r = await runSchedule(
      snap,
      {
        everyMs: 200,
        count: 2,
        intoDir: "shots/fmt",
        format: "jpeg",
      },
      WS,
      clock,
    );
    for (const p of r.paths) expect(p.endsWith(".jpg")).toBe(true);
  });
});

describe("runSchedule — error & safety paths", () => {
  it("a single failed snap surfaces as a warning and the schedule continues", async () => {
    let n = 0;
    const snap: SnapFn = () => {
      const i = n++;
      if (i === 1) return Promise.reject(new Error("transient renderer hiccup"));
      return Promise.resolve(fakePng(i));
    };
    const clock = virtualClock();
    const r = await runSchedule(
      snap,
      {
        everyMs: 200,
        count: 3,
        intoDir: "shots/err",
      },
      WS,
      clock,
    );
    expect(r.count).toBe(2); // 2 successful writes
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/transient renderer hiccup/);
  });

  it("rejects a path that escapes the workspace", async () => {
    const snap: SnapFn = () => Promise.resolve(fakePng());
    await expect(
      runSchedule(
        snap,
        {
          everyMs: 200,
          count: 2,
          intoDir: "../escape",
        },
        WS,
        virtualClock(),
      ),
    ).rejects.toThrow(/\$BROWX_WORKSPACE/);
  });
});

describe("runSchedule: abort on session close / deadline", () => {
  it("stops immediately mid-run when AbortSignal fires and makes no further snap calls", async () => {
    const ac = new AbortController();
    let calls = 0;
    const snap: SnapFn = () => {
      calls += 1;
      if (calls === 2) ac.abort();
      return Promise.resolve(fakePng(calls));
    };
    const r = await runSchedule(
      snap,
      { everyMs: 200, count: 10, intoDir: "shots/abort-mid" },
      WS,
      virtualClock(),
      ac.signal,
    );
    expect(calls).toBe(2);
    // Capture #2 aborted before disk write, so only capture #1 landed.
    expect(r.count).toBe(1);
    expect(r.warnings.some((w) => /aborted/.test(w))).toBe(true);
  });

  it("wakes from sleep and stops when SessionRegistry closes the session", async () => {
    let calls = 0;
    const snap: SnapFn = () => {
      calls += 1;
      return Promise.resolve(fakePng(calls));
    };
    const registry = new SessionRegistry(
      async (id) =>
        ({
          id,
          permission: { current: () => ({ mode: "raise" }) },
          notification: { current: () => ({ mode: "allow" }) },
          fsPicker: { current: () => ({ mode: "raise" }) },
          video: { active: false },
          session: {},
        }) as unknown as SessionEntry,
      async () => undefined,
    );
    const entry = await registry.get("s-sched");
    const running = runSchedule(
      snap,
      { everyMs: 60_000, count: 50, intoDir: "shots/close-stop" },
      WS,
      undefined,
      entry.closeSignal,
    );
    // Wait for first capture to land and enter the 60s sleep, then close the session.
    await new Promise((r) => setTimeout(r, 20));
    await registry.close("s-sched");
    const result = await running;
    expect(calls).toBe(1);
    expect(result.count).toBe(1);
    expect(result.warnings.some((w) => /aborted/.test(w))).toBe(true);
  });
});

describe("defaultScheduleDir", () => {
  it("uses a filesystem-friendly ISO timestamp", () => {
    const d = defaultScheduleDir("sess-A", new Date("2026-06-08T12:34:56.789Z"));
    expect(d).toBe("screenshots/sess-A-2026-06-08T12-34-56-789Z");
    // no `:` or `.` survives — windows/macOS-safe
    expect(d.includes(":")).toBe(false);
    expect(d.includes(".")).toBe(false);
  });

  it("sanitizes hostile sessionIds against path separators, traversal, and Windows chars", () => {
    for (const bad of ["a:b/c", "../escape", "..\\evil", "CON", "x<>|?*y"]) {
      const d = defaultScheduleDir(bad, new Date("2026-06-08T12:34:56.789Z"));
      expect(d.startsWith("screenshots/")).toBe(true);
      const leaf = d.slice("screenshots/".length);
      expect(leaf).not.toMatch(/[:/\\<>|?*]/);
      expect(leaf).not.toContain("..");
    }
  });
});
