import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { registerReadObserveCaptureTools } from "../tools/read-observe-capture-tools.js";
import {
  defaultOnDir,
  runScreenshotOn,
  validateOnArgs,
  MAX_TRIGGERS_PER_WINDOW,
  type SnapFn,
  type TriggerSource,
  type OnClock,
  type Trigger,
} from "./screenshot-on.js";

let WS: string;
beforeEach(() => {
  WS = mkdtempSync(join(tmpdir(), "browx-on-"));
});
afterEach(() => {
  rmSync(WS, { recursive: true, force: true });
});

function fakePng(seed = 0): Buffer {
  const b = Buffer.alloc(32);
  b[0] = 0x89;
  b[1] = 0x50;
  b[2] = 0x4e;
  b[3] = 0x47;
  b[4] = seed & 0xff;
  return b;
}

/** Test source — exposes a `fire()` method so tests can deterministically
 *  push trigger events. The disposer is recorded so the test can assert the
 *  controller cleaned up. */
function makeSource(): TriggerSource & {
  fire: (t?: Trigger) => void;
  subscribedTo: Trigger | null;
  disposed: boolean;
} {
  let onFireCb: (() => void) | null = null;
  let subscribedTo: Trigger | null = null;
  let disposed = false;
  return {
    subscribe(trigger, onFire) {
      subscribedTo = trigger;
      onFireCb = onFire;
      return () => {
        disposed = true;
        onFireCb = null;
      };
    },
    get subscribedTo() {
      return subscribedTo;
    },
    get disposed() {
      return disposed;
    },
    fire() {
      if (onFireCb) onFireCb();
    },
  };
}

/** Controllable clock: window-end timer is queued; the test calls `tick()`
 *  to run it. `setTimeout` for the drain is a real timer (10ms), kept short. */
function virtualClock(): OnClock & { advance(ms: number): void; runWindowEnd(): void } {
  let t = 1_000_000;
  let pendingEnd: { fn: () => void; at: number } | null = null;
  return {
    now: () => t,
    setTimeout(fn, ms) {
      pendingEnd = { fn, at: t + ms };
      return () => {
        pendingEnd = null;
      };
    },
    advance(ms) {
      t += ms;
    },
    runWindowEnd() {
      if (pendingEnd) {
        t = pendingEnd.at;
        const f = pendingEnd.fn;
        pendingEnd = null;
        f();
      }
    },
  };
}

describe("validateOnArgs", () => {
  it.each<[string, Parameters<typeof validateOnArgs>[0], RegExp]>([
    ["an unknown trigger", { trigger: "bogus" as never, durationMs: 100, intoDir: "x" }, /trigger/],
    [
      "durationMs below the floor",
      { trigger: "navigation", durationMs: 0, intoDir: "x" },
      /durationMs/,
    ],
    [
      "durationMs above the ceiling",
      { trigger: "navigation", durationMs: 600_001, intoDir: "x" },
      /durationMs/,
    ],
  ])("validateOnArgs rejects %s", (_name, args, error) => {
    expect(() => validateOnArgs(args)).toThrow(error);
  });
});

describe("runScreenshotOn — happy path", () => {
  it('captures on "navigation" fires inside the window', async () => {
    const trigger: Trigger = "navigation";
    const snap: SnapFn = () => Promise.resolve(fakePng());
    const source = makeSource();
    const clock = virtualClock();
    const p = runScreenshotOn(
      snap,
      source,
      {
        trigger,
        durationMs: 1000,
        intoDir: `evt/${trigger}`,
      },
      WS,
      clock,
    );
    // settle subscription
    await new Promise((r) => setImmediate(r));
    expect(source.subscribedTo).toBe(trigger);
    source.fire();
    source.fire();
    // let the in-flight snap promises settle
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    clock.runWindowEnd();
    const r = await p;
    expect(r.trigger).toBe(trigger);
    expect(r.paths.length).toBeGreaterThanOrEqual(1);
    expect(source.disposed).toBe(true);
    for (const fp of r.paths) expect(existsSync(fp)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(r.paths[0]!).mode & 0o777).toBe(0o600);
      expect(statSync(join(WS, `evt/${trigger}`)).mode & 0o777).toBe(0o700);
    }
  });
});

describe("runScreenshotOn — bounded & safe", () => {
  it("returns with zero captures when nothing fires inside the window", async () => {
    const snap: SnapFn = () => Promise.resolve(fakePng());
    const source = makeSource();
    const clock = virtualClock();
    const p = runScreenshotOn(
      snap,
      source,
      {
        trigger: "navigation",
        durationMs: 500,
        intoDir: "evt/silent",
      },
      WS,
      clock,
    );
    await new Promise((r) => setImmediate(r));
    clock.runWindowEnd();
    const r = await p;
    expect(r.paths).toEqual([]);
    expect(r.capturedAt).toEqual([]);
    expect(source.disposed).toBe(true);
  });

  it("enforces MAX_TRIGGERS_PER_WINDOW and surfaces a warning when reached", async () => {
    const snap: SnapFn = () => Promise.resolve(fakePng());
    const source = makeSource();
    const clock = virtualClock();
    const p = runScreenshotOn(
      snap,
      source,
      {
        trigger: "console-error",
        durationMs: 5000,
        intoDir: "evt/storm",
      },
      WS,
      clock,
    );
    await new Promise((r) => setImmediate(r));
    // Drive the trigger one-at-a-time and yield between fires so the snap
    // settles (otherwise the in-flight `snapping` guard drops them).
    for (let i = 0; i < MAX_TRIGGERS_PER_WINDOW + 25; i++) {
      source.fire();
      // microtask + macrotask yield so the synchronous writeFileSync inside
      // the snap-resolution finishes and `snapping` resets to false.
      await new Promise((r) => setImmediate(r));
    }
    const r = await p;
    expect(r.paths.length).toBe(MAX_TRIGGERS_PER_WINDOW);
    expect(r.warnings.some((w) => /MAX_TRIGGERS_PER_WINDOW/.test(w))).toBe(true);
    expect(source.disposed).toBe(true);
  });

  it("rejects a path that escapes the workspace", async () => {
    const snap: SnapFn = () => Promise.resolve(fakePng());
    const source = makeSource();
    await expect(
      runScreenshotOn(
        snap,
        source,
        {
          trigger: "navigation",
          durationMs: 100,
          intoDir: "../escape",
        },
        WS,
        virtualClock(),
      ),
    ).rejects.toThrow(/\$BROWX_WORKSPACE/);
  });

  it("surfaces snap errors as warnings (window still closes cleanly)", async () => {
    let n = 0;
    const snap: SnapFn = () => {
      const i = n++;
      if (i === 0) return Promise.reject(new Error("snap fail"));
      return Promise.resolve(fakePng(i));
    };
    const source = makeSource();
    const clock = virtualClock();
    const p = runScreenshotOn(
      snap,
      source,
      {
        trigger: "dialog",
        durationMs: 1000,
        intoDir: "evt/err",
      },
      WS,
      clock,
    );
    await new Promise((r) => setImmediate(r));
    source.fire();
    await new Promise((r) => setImmediate(r));
    source.fire();
    await new Promise((r) => setImmediate(r));
    clock.runWindowEnd();
    const r = await p;
    expect(r.warnings.some((w) => /snap fail/.test(w))).toBe(true);
    expect(r.paths.length).toBe(1); // 1 success
  });
});

describe("runScreenshotOn — abort", () => {
  const args = { trigger: "navigation", durationMs: 60_000, intoDir: "evt/abort" } as const;

  it("ends the window, releases the source and writes nothing further", async () => {
    let finishSnap: (b: Buffer) => void = () => undefined;
    const snap: SnapFn = () => new Promise((r) => (finishSnap = r));
    const source = makeSource();
    const abort = new AbortController();
    let timerCancelled = false;
    const clock: OnClock = {
      now: () => 0,
      setTimeout: () => () => {
        timerCancelled = true;
      },
    };
    const p = runScreenshotOn(snap, source, { ...args, signal: abort.signal }, WS, clock);
    source.fire();
    abort.abort();
    const r = await p;
    finishSnap(fakePng());
    await new Promise((res) => setImmediate(res));
    expect(source.disposed).toBe(true);
    expect(timerCancelled).toBe(true);
    expect(r.paths).toEqual([]);
    expect(r.warnings).toEqual([expect.stringContaining("aborted")]);
  });

  it("subscribes to nothing when the signal has already aborted", async () => {
    const source = makeSource();
    const abort = new AbortController();
    abort.abort();
    const snap: SnapFn = () => Promise.resolve(fakePng());
    await runScreenshotOn(snap, source, { ...args, signal: abort.signal }, WS, virtualClock());
    expect(source.subscribedTo).toBeNull();
  });
});

describe("screenshot_on subscribe failure", () => {
  it("cancels the window timer when the source cannot subscribe", async () => {
    let cancelled = 0;
    const clock = { now: () => 0, setTimeout: () => () => void cancelled++ };
    const source = {
      subscribe: (): (() => void) => {
        throw new Error("page is gone");
      },
    };
    await expect(
      runScreenshotOn(
        () => Promise.resolve(fakePng()),
        source,
        { trigger: "dialog", durationMs: 60_000, intoDir: "shots" },
        WS,
        clock,
      ),
    ).rejects.toThrow("page is gone");
    expect(cancelled).toBe(1);
  });
});

describe("screenshot_on handler", () => {
  type Handler = (
    args: Record<string, unknown>,
    ctx?: { signal: AbortSignal },
  ) => Promise<{ content: Array<{ text?: string }> }>;

  /** A session with a page and no CDP connection. */
  function setup(closeSignal?: AbortSignal) {
    const listeners = new Set<string>();
    const page = {
      on: (event: string) => void listeners.add(event),
      off: (event: string) => void listeners.delete(event),
    };
    let handler: Handler | undefined;
    registerReadObserveCaptureTools({
      z,
      register: (name: string, _def: unknown, h: Handler) => {
        if (name === "screenshot_on") handler = h;
      },
      gateCheck: () => null,
      entryFor: async () => ({
        id: "s1",
        closeSignal,
        session: { engine: "stub", playwright: () => ({ page, context: {} }) },
      }),
      cfgActionTimeout: () => 120_000,
      workspace: { root: WS },
    } as never);
    const call = async (trigger: Trigger, signal?: AbortSignal) => {
      const res = await handler!({ trigger, durationMs: 60_000 }, signal ? { signal } : undefined);
      return JSON.parse(res.content[0]!.text!) as Record<string, unknown>;
    };
    return { call, listeners };
  }

  it.each(["session close", "request cancel"])("stops on %s", async (source) => {
    const abort = new AbortController();
    const onClose = source === "session close";
    const { call, listeners } = setup(onClose ? abort.signal : undefined);
    const pending = call("dialog", onClose ? undefined : abort.signal);
    await expect.poll(() => listeners.size).toBe(1);
    abort.abort();
    expect(await pending).toMatchObject({ ok: true, paths: [] });
    expect(listeners.size).toBe(0);
  });

  it("needs CDP for network-mutation only", async () => {
    const { call } = setup();
    expect(await call("network-mutation")).toMatchObject({
      ok: false,
      error: expect.stringContaining("no CDP connection"),
    });
  });
});

describe("defaultOnDir", () => {
  it("sanitizes hostile sessionIds against path separators, traversal, and Windows chars", () => {
    for (const bad of ["a:b/c", "../escape", "..\\evil", "NUL", "a<>|?*b"]) {
      const d = defaultOnDir(bad, new Date("2026-06-08T12:34:56.789Z"));
      expect(d.startsWith("screenshots/")).toBe(true);
      const leaf = d.slice("screenshots/".length);
      expect(leaf).not.toMatch(/[:/\\<>|?*]/);
      expect(leaf).not.toContain("..");
    }
  });
});
