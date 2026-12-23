import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HAR_STOP_DEADLINE_MS, HAR_WRITE_DEADLINE_MS } from "../page/har.js";
import { trackHarRecording, untrackHarRecording } from "../page/har-active.js";
import { TEARDOWN_PAGE_CALL_MS } from "../util/deadline.js";
import { CLIENT_CLOSE_BOUND_MS } from "./serve-clients.js";
import { DRAIN_EXIT_CODE } from "./serve-drain.js";
import {
  onShutdownSignals,
  SIGNAL_EXIT_BOUND_MS,
  serveExit,
  type ExitClock,
} from "./serve-exit.js";

/** A clock the test moves by hand: `advance` runs each timer that comes due. */
function fakeClock() {
  let now = 0;
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const clock: ExitClock = {
    now: () => now,
    after: (ms, fn) => {
      const t = { at: now + ms, fn, live: true };
      timers.push(t);
      return () => {
        t.live = false;
      };
    },
  };
  const advance = (ms: number): void => {
    now += ms;
    for (const t of timers) {
      if (t.live && t.at <= now) {
        t.live = false;
        t.fn();
      }
    }
  };
  return { clock, advance, pending: () => timers.filter((t) => t.live).length };
}

/** Let the shutdown promise chain settle. */
const settle = () => new Promise<void>((r) => setImmediate(r));

function harness(shutdown: () => Promise<void>) {
  const { clock, advance, pending } = fakeClock();
  const exits: number[] = [];
  const lines: Array<{ level: string; msg: string; fields?: Record<string, unknown> }> = [];
  const rec = (level: string) => (msg: string, fields?: Record<string, unknown>) =>
    lines.push({ level, msg, fields });
  let calls = 0;
  const exit = serveExit({
    shutdown: () => {
      calls++;
      return shutdown();
    },
    exit: (code) => exits.push(code),
    clock,
    log: { info: rec("info"), warn: rec("warn"), error: rec("error") },
  });
  return { exit, exits, lines, advance, pending, calls: () => calls };
}

const hang = () => new Promise<void>(() => undefined);

describe("serveExit", () => {
  it("exits 0 once when shutdown resolves after a signal", async () => {
    const h = harness(() => Promise.resolve());
    h.exit.signal("SIGTERM");
    await settle();
    expect(h.exits).toEqual([0]);
    expect(h.pending()).toBe(0);
    h.advance(SIGNAL_EXIT_BOUND_MS);
    expect(h.exits).toEqual([0]);
  });

  it("exits 0 at the bound when shutdown hangs", async () => {
    const h = harness(hang);
    h.exit.signal("SIGTERM");
    await settle();
    h.advance(SIGNAL_EXIT_BOUND_MS - 1);
    expect(h.exits).toEqual([]);
    h.advance(1);
    expect(h.exits).toEqual([0]);
    expect(h.lines.some((l) => l.level === "warn")).toBe(true);
  });

  it("logs a rejected shutdown and still exits 0", async () => {
    const h = harness(() => Promise.reject(new Error("session close failed")));
    h.exit.signal("SIGINT");
    await settle();
    expect(h.exits).toEqual([0]);
    const err = h.lines.find((l) => l.level === "error");
    expect(err?.fields?.error).toBe("session close failed");
    expect(h.pending()).toBe(0);
  });

  it("exits 0 when shutdown throws before it returns a promise", async () => {
    const h = harness(() => {
      throw new Error("sync throw");
    });
    h.exit.signal("SIGTERM");
    await settle();
    expect(h.exits).toEqual([0]);
  });

  it("exits 0 at once on a second signal and never again", async () => {
    const h = harness(hang);
    h.exit.signal("SIGTERM");
    await settle();
    h.exit.signal("SIGINT");
    expect(h.exits).toEqual([0]);
    expect(h.calls()).toBe(1);
    expect(h.pending()).toBe(0);
    h.advance(SIGNAL_EXIT_BOUND_MS);
    h.exit.signal("SIGTERM");
    expect(h.exits).toEqual([0]);
  });

  it("keeps the idle drain exit code and arms no bound", async () => {
    const h = harness(() => Promise.resolve());
    h.exit.drain(DRAIN_EXIT_CODE);
    expect(h.pending()).toBe(0);
    await settle();
    expect(h.exits).toEqual([75]);
    h.exit.signal("SIGTERM");
    await settle();
    expect(h.exits).toEqual([75]);
  });

  it("exits 75 from the drain when shutdown rejects", async () => {
    const h = harness(() => Promise.reject(new Error("x")));
    h.exit.drain(DRAIN_EXIT_CODE);
    await settle();
    expect(h.exits).toEqual([75]);
  });

  it("exits 0 once when a signal arrives during a drain stop", async () => {
    const h = harness(hang);
    h.exit.drain(DRAIN_EXIT_CODE);
    await settle();
    h.exit.signal("SIGTERM");
    expect(h.exits).toEqual([0]);
    expect(h.calls()).toBe(1);
  });

  it("lets the first signal after a lost client pass, and exits at once on the next", async () => {
    const h = harness(hang);
    h.exit.clientGone("standard input closed");
    await settle();
    h.exit.signal("SIGTERM");
    expect(h.exits).toEqual([]);
    expect(h.calls()).toBe(1);
    h.exit.signal("SIGTERM");
    expect(h.exits).toEqual([0]);
  });

  it("shuts down before it exits 1 on an uncaught exception", async () => {
    let resolve!: () => void;
    const h = harness(() => new Promise<void>((r) => (resolve = r)));
    h.exit.crash(new Error("boom"));
    await settle();
    expect(h.calls()).toBe(1);
    expect(h.exits).toEqual([]);
    h.exit.crash(new Error("again"));
    resolve();
    await settle();
    expect(h.exits).toEqual([1]);
    expect(h.calls()).toBe(1);
  });

  it("exits 1 at the bound when the shutdown after an exception hangs", async () => {
    const h = harness(hang);
    h.exit.crash(new Error("boom"));
    await settle();
    h.advance(SIGNAL_EXIT_BOUND_MS);
    expect(h.exits).toEqual([1]);
  });

  it("an exception during a stop does not change its exit code", async () => {
    const h = harness(hang);
    h.exit.signal("SIGTERM");
    await settle();
    h.exit.crash(new Error("boom"));
    expect(h.exits).toEqual([]);
    h.advance(SIGNAL_EXIT_BOUND_MS);
    expect(h.exits).toEqual([0]);
  });

  it("does not exit twice when shutdown settles after the bound", async () => {
    let resolve!: () => void;
    const h = harness(() => new Promise<void>((r) => (resolve = r)));
    h.exit.signal("SIGTERM");
    await settle();
    h.advance(SIGNAL_EXIT_BOUND_MS);
    resolve();
    await settle();
    expect(h.exits).toEqual([0]);
  });
});

describe("the HARs an exit leaves unscrubbed", () => {
  const PATH = "/ws/har/wedged.har";
  const named = (h: ReturnType<typeof harness>) =>
    h.lines.filter((l) => l.level === "warn" && l.msg.includes(PATH)).length;

  it.each([
    ["the bound", (h: ReturnType<typeof harness>) => h.advance(SIGNAL_EXIT_BOUND_MS)],
    ["a second signal", (h: ReturnType<typeof harness>) => h.exit.signal("SIGINT")],
  ])("are named when %s ends the process", async (_label, end) => {
    trackHarRecording(PATH);
    try {
      const h = harness(hang);
      h.exit.signal("SIGTERM");
      await settle();
      expect(named(h)).toBe(0);
      end(h);
      expect(h.exits).toEqual([0]);
      expect(named(h)).toBe(1);
    } finally {
      untrackHarRecording(PATH);
    }
  });

  it("are not reported once the teardown has scrubbed them", async () => {
    trackHarRecording(PATH);
    const h = harness(async () => untrackHarRecording(PATH));
    h.exit.signal("SIGTERM");
    await settle();
    expect(h.exits).toEqual([0]);
    expect(named(h)).toBe(0);
  });
});

describe("SIGNAL_EXIT_BOUND_MS", () => {
  /** Page calls one teardown can wait for, one after another: trace, coverage,
   *  replay DOM stream, human control, binding, live view, the session's own CDP
   *  session, and two for the egress guard. */
  const PAGE_CALLS = 9;
  const BROWSER_CLOSE_MS = 5_000;

  it("covers the slowest teardown of one session", () => {
    const worst =
      CLIENT_CLOSE_BOUND_MS +
      PAGE_CALLS * TEARDOWN_PAGE_CALL_MS +
      HAR_STOP_DEADLINE_MS +
      BROWSER_CLOSE_MS +
      HAR_WRITE_DEADLINE_MS;
    expect(SIGNAL_EXIT_BOUND_MS).toBeGreaterThan(worst);
  });

  it("is below the login agent's ExitTimeOut", () => {
    const plist = readFileSync(
      new URL("../../macos/launchagent.plist.in", import.meta.url),
      "utf8",
    );
    const seconds = /<key>ExitTimeOut<\/key>\s*<integer>(\d+)<\/integer>/.exec(plist)?.[1];
    expect(Number(seconds) * 1000).toBeGreaterThan(SIGNAL_EXIT_BOUND_MS);
  });
});

describe("onShutdownSignals", () => {
  it("adds SIGBREAK on win32 and passes each signal name through", () => {
    const bus = new EventEmitter();
    const seen: string[] = [];
    onShutdownSignals((sig) => seen.push(sig), "win32", bus as unknown as NodeJS.Process);
    bus.emit("SIGINT");
    bus.emit("SIGTERM");
    bus.emit("SIGBREAK");
    expect(seen).toEqual(["SIGINT", "SIGTERM", "SIGBREAK"]);
  });

  it("listens for SIGINT and SIGTERM only on POSIX hosts", () => {
    const bus = new EventEmitter();
    onShutdownSignals(() => undefined, "darwin", bus as unknown as NodeJS.Process);
    expect(bus.listenerCount("SIGBREAK")).toBe(0);
    expect(bus.listenerCount("SIGINT")).toBe(1);
    expect(bus.listenerCount("SIGTERM")).toBe(1);
  });
});
