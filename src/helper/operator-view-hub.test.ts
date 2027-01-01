import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  ViewHub,
  type ViewFrame,
  type ViewHandle,
  type ViewSink,
  type ViewSource,
} from "./operator-view-hub.js";
import { MAX_STREAMS } from "./operator-view.js";

type Frame = Record<string, unknown>;

/** A frame source the test drives by hand. */
class FakeSource implements ViewSource {
  starts: Array<{ quality: number; maxWidth: number }> = [];
  stops = 0;
  /** Handles started and not yet stopped. More than one is an orphan stream. */
  active = 0;
  acked = 0;
  failStart = false;
  /** Milliseconds a start takes, as a CDP round trip does. */
  startDelayMs = 0;
  #onFrame: ((f: ViewFrame) => void) | null = null;
  #onClosed: (() => void) | null = null;

  async start(
    picture: { quality: number; maxWidth: number },
    onFrame: (f: ViewFrame) => void,
    onClosed: () => void,
  ): Promise<ViewHandle> {
    if (this.startDelayMs) await new Promise((r) => setTimeout(r, this.startDelayMs));
    if (this.failStart) throw new Error("secret page title that must never leave");
    this.starts.push(picture);
    this.active++;
    // One shared screencast, as on a session's single CDP handle: a stop from
    // any handle ends it for all.
    this.#onFrame = onFrame;
    this.#onClosed = onClosed;
    return {
      stop: async () => {
        this.stops++;
        this.active--;
        this.#onFrame = null;
        this.#onClosed = null;
      },
    };
  }

  get live(): boolean {
    return this.#onFrame !== null;
  }

  emit(data = "AAAA"): void {
    this.#onFrame?.({ data, ack: () => void this.acked++ });
  }

  /** The page behind the source closed. */
  close(): void {
    this.#onClosed?.();
  }
}

class FakeSink implements ViewSink {
  frames: Frame[] = [];
  writable = true;
  canWrite(): boolean {
    return this.writable;
  }
  send(frame: Frame): void {
    this.frames.push(frame);
  }
  of(type: string): Frame[] {
    return this.frames.filter((f) => f.type === type);
  }
}

let sink: FakeSink;
let hub: ViewHub;
let source: FakeSource;

/** Windows of 2 s in which a frame arrives every 250 ms and the daemon acks none:
 *  one goes out, the rest are dropped as slowness. */
async function slowWindows(n: number): Promise<void> {
  for (let i = 0; i < n * 8; i++) {
    source.emit();
    await vi.advanceTimersByTimeAsync(250);
  }
}

async function startView(extra: Frame = {}, session = "default"): Promise<void> {
  hub.handle({ type: "view.start", session, ...extra });
  await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  sink = new FakeSink();
  hub = new ViewHub(sink);
  source = new FakeSource();
  hub.register("default", source);
});

afterEach(() => {
  hub.stopAll("channel-closed");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ViewHub — start and stop", () => {
  it("starts the screencast at the defaults and tells the daemon what it got", async () => {
    await startView();
    expect(source.starts).toEqual([{ quality: 60, maxWidth: 960 }]);
    expect(sink.of("view.started")).toEqual([
      {
        type: "view.started",
        session: "default",
        format: "jpeg",
        maxFps: 5,
        maxWidth: 960,
        quality: 60,
      },
    ]);
  });

  it("refuses by code: bad request, unknown session, engine with no source, too many streams", async () => {
    await startView({ maxFps: "fast" });
    await startView({}, "nobody");
    hub.register("native", null);
    await startView({}, "native");
    expect(sink.of("error").map((e) => [e.code, e.session])).toEqual([
      ["invalid-view", "default"],
      ["unknown-session", "nobody"],
      ["view-unsupported", "native"],
    ]);
    expect(source.starts).toEqual([]);

    for (let i = 0; i < MAX_STREAMS; i++) {
      hub.register(`s${i}`, new FakeSource());
      await startView({}, `s${i}`);
    }
    await startView({});
    expect(sink.of("error").pop()).toEqual({
      type: "error",
      code: "view-limit",
      session: "default",
    });
  });

  it("reports view-failed without the browser's message", async () => {
    source.failStart = true;
    await startView();
    expect(sink.frames).toEqual([{ type: "error", code: "view-failed", session: "default" }]);
    expect(JSON.stringify(sink.frames)).not.toContain("secret");
  });

  it("stops on the daemon's view.stop, and answers a stop for nothing the same way", async () => {
    await startView();
    hub.handle({ type: "view.stop", session: "default" });
    await vi.advanceTimersByTimeAsync(0);
    expect(source.stops).toBe(1);
    expect(sink.of("view.stopped")).toEqual([
      { type: "view.stopped", session: "default", reason: "daemon" },
    ]);
    hub.handle({ type: "view.stop", session: "default" });
    await vi.advanceTimersByTimeAsync(0);
    expect(sink.of("view.stopped")).toHaveLength(2);
  });

  it("stops when the session closes, and refuses a start for it after", async () => {
    await startView();
    await hub.unregister("default");
    expect(source.stops).toBe(1);
    expect(sink.of("view.stopped")).toEqual([
      { type: "view.stopped", session: "default", reason: "session-closed" },
    ]);
    await startView();
    expect(sink.of("error").pop()).toMatchObject({ code: "unknown-session" });
  });

  it("stops every stream when the channel goes down, and never resumes on its own", async () => {
    await startView();
    hub.stopAll("channel-down");
    await vi.advanceTimersByTimeAsync(0);
    expect(source.stops).toBe(1);
    expect(source.live).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(source.starts).toHaveLength(1);
  });
});

describe("ViewHub — concurrent starts and stops", () => {
  it("leaves one stream after two back-to-back view.start for a running session", async () => {
    source.startDelayMs = 20;
    await startView();
    await vi.advanceTimersByTimeAsync(50);
    hub.handle({ type: "view.start", session: "default", maxWidth: 800 });
    hub.handle({ type: "view.start", session: "default", maxWidth: 700 });
    await vi.advanceTimersByTimeAsync(200);
    expect(source.active).toBe(1);
    expect(source.live).toBe(true);
    expect(source.starts.map((p) => p.maxWidth)).toEqual([960, 800, 700]);
    // The one stream is the last request, and view.stop reaches it.
    hub.handle({ type: "view.stop", session: "default" });
    await vi.advanceTimersByTimeAsync(50);
    expect(source.active).toBe(0);
    expect(source.live).toBe(false);
    expect(sink.of("view.stopped")).toHaveLength(1);
  });

  it("counts a session once against the stream limit when it is started twice at once", async () => {
    source.startDelayMs = 20;
    for (let i = 0; i < MAX_STREAMS - 1; i++) {
      hub.register(`s${i}`, new FakeSource());
      await startView({}, `s${i}`);
    }
    hub.handle({ type: "view.start", session: "default" });
    hub.handle({ type: "view.start", session: "default" });
    await vi.advanceTimersByTimeAsync(200);
    expect(sink.of("error")).toEqual([]);
    expect(source.active).toBe(1);
  });

  it("runs a view.stop after the view.start that was in flight, and leaves nothing running", async () => {
    source.startDelayMs = 50;
    hub.handle({ type: "view.start", session: "default" });
    hub.handle({ type: "view.stop", session: "default" });
    await vi.advanceTimersByTimeAsync(200);
    expect(source.active).toBe(0);
    expect(source.live).toBe(false);
  });

  it("ends a stream whose session closes while it is starting", async () => {
    source.startDelayMs = 50;
    hub.handle({ type: "view.start", session: "default" });
    await vi.advanceTimersByTimeAsync(10);
    const closing = hub.unregister("default");
    await vi.advanceTimersByTimeAsync(200);
    await closing;
    expect(source.active).toBe(0);
    expect(sink.of("view.started")).toEqual([]);
  });

  it("does not start a view.start that was queued before the channel dropped", async () => {
    source.startDelayMs = 50;
    await startView();
    await vi.advanceTimersByTimeAsync(100);
    hub.handle({ type: "view.start", session: "default" });
    hub.stopAll("channel-down");
    await vi.advanceTimersByTimeAsync(300);
    expect(source.active).toBe(0);
    expect(source.live).toBe(false);
  });

  it("stops a stream whose page closes", async () => {
    await startView();
    source.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(sink.of("view.stopped")).toEqual([
      { type: "view.stopped", session: "default", reason: "page-closed" },
    ]);
    expect(source.active).toBe(0);
  });
});

describe("ViewHub — frames", () => {
  it("sends a frame with a sequence number, then holds the next until the daemon acks", async () => {
    await startView();
    source.emit("AAAA");
    expect(sink.of("frame")).toHaveLength(1);
    expect(sink.of("frame")[0]).toMatchObject({
      session: "default",
      seq: 1,
      format: "jpeg",
      part: 0,
      parts: 1,
      data: "AAAA",
    });
    await vi.advanceTimersByTimeAsync(400);
    source.emit("BBBB");
    expect(sink.of("frame")).toHaveLength(1);
    hub.handle({ type: "frame.ack", session: "default", seq: 1 });
    await vi.advanceTimersByTimeAsync(400);
    source.emit("CCCC");
    expect(sink.of("frame").map((f) => f.seq)).toEqual([1, 2]);
    expect(sink.of("frame")[1]!.data).toBe("CCCC");
  });

  it("holds a pair of frames close together to the frame rate", async () => {
    await startView({ maxFps: 5 });
    source.emit("AAAA");
    hub.handle({ type: "frame.ack", session: "default", seq: 1 });
    await vi.advanceTimersByTimeAsync(30);
    source.emit("BBBB");
    expect(sink.of("frame")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    source.emit("CCCC");
    expect(sink.of("frame").map((f) => f.data)).toEqual(["AAAA", "CCCC"]);
  });

  it("does not count a frame held to the rate as slowness", async () => {
    await startView({ maxFps: 5 });
    for (let w = 0; w < 6; w++) {
      source.emit("AAAA");
      hub.handle({ type: "frame.ack", session: "default", seq: sink.of("frame").length });
      for (let i = 0; i < 6; i++) {
        await vi.advanceTimersByTimeAsync(20);
        source.emit("BBBB");
      }
      await vi.advanceTimersByTimeAsync(1_900);
    }
    expect(source.starts).toHaveLength(1);
  });

  it("ignores an ack for a sequence number it did not send, or for another session", async () => {
    await startView();
    source.emit();
    hub.handle({ type: "frame.ack", session: "default", seq: 99 });
    hub.handle({ type: "frame.ack", session: "other", seq: 1 });
    hub.handle({ type: "frame.ack", session: "default", seq: "1" });
    await vi.advanceTimersByTimeAsync(300);
    source.emit();
    expect(sink.of("frame")).toHaveLength(1);
  });

  it("drops a frame while the socket is backed up", async () => {
    await startView();
    sink.writable = false;
    source.emit();
    expect(sink.of("frame")).toHaveLength(0);
    sink.writable = true;
    await vi.advanceTimersByTimeAsync(300);
    source.emit();
    expect(sink.of("frame")).toHaveLength(1);
  });

  it("drops a frame too large for the parts allowed", async () => {
    await startView();
    source.emit("A".repeat(40_960 * 17));
    expect(sink.of("frame")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(300);
    source.emit("AAAA");
    expect(sink.of("frame")).toHaveLength(1);
  });

  it("treats a frame as lost after 5 s without an ack, and sends the next", async () => {
    await startView();
    source.emit();
    await vi.advanceTimersByTimeAsync(4_000);
    source.emit();
    expect(sink.of("frame")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_500);
    source.emit();
    expect(sink.of("frame")).toHaveLength(2);
  });

  it("stops a stream whose frames the daemon never acks, after 30 s", async () => {
    await startView();
    source.emit();
    await vi.advanceTimersByTimeAsync(32_000);
    expect(sink.of("view.stopped")).toEqual([
      { type: "view.stopped", session: "default", reason: "stalled" },
    ]);
    expect(source.live).toBe(false);
  });
});

describe("ViewHub: a page that paints nothing for a while", () => {
  it("keeps the stream when a tick lands before the ack of the first frame after the pause", async () => {
    await startView();
    source.emit();
    hub.handle({ type: "frame.ack", session: "default", seq: 1 });
    // Idle for longer than the stall limit, ending just before a window tick.
    await vi.advanceTimersByTimeAsync(41_900);
    source.emit();
    await vi.advanceTimersByTimeAsync(200);
    expect(sink.of("frame")).toHaveLength(2);
    expect(sink.of("view.stopped")).toEqual([]);
    hub.handle({ type: "frame.ack", session: "default", seq: 2 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sink.of("view.stopped")).toEqual([]);
  });

  it("still stops 30 s after the first frame that goes unacked", async () => {
    await startView();
    source.emit();
    hub.handle({ type: "frame.ack", session: "default", seq: 1 });
    await vi.advanceTimersByTimeAsync(40_000);
    // A frame every 6 s, each lost after 5 s: the count runs from the first one.
    for (let i = 0; i < 5; i++) {
      source.emit();
      await vi.advanceTimersByTimeAsync(6_000);
    }
    expect(sink.of("view.stopped")).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sink.of("view.stopped")).toEqual([
      { type: "view.stopped", session: "default", reason: "stalled" },
    ]);
  });
});

describe("ViewHub — the screencast's own flow control", () => {
  it("releases frames to the browser no faster than the stream rate", async () => {
    await startView({ maxFps: 5 });
    source.emit();
    source.emit();
    source.emit();
    // The first goes back at once. The others wait one interval each (200 ms).
    expect(source.acked).toBe(1);
    await vi.advanceTimersByTimeAsync(199);
    expect(source.acked).toBe(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(source.acked).toBe(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(source.acked).toBe(3);
  });

  it("releases frames at the stepped-down rate after the daemon falls behind", async () => {
    await startView({ maxFps: 5, maxWidth: 960 });
    // Four windows of 2 s in which the daemon acks nothing step down the whole ladder.
    await slowWindows(4);
    expect(source.starts.at(-1)).toEqual({ quality: 60, maxWidth: 640 });
    expect(source.starts.length).toBeGreaterThan(1);
    // The emits above came faster than a browser would send them. Let the
    // releases they queued run out before measuring.
    hub.handle({ type: "frame.ack", session: "default", seq: sink.of("frame").length });
    await vi.advanceTimersByTimeAsync(15_000);
    const before = source.acked;
    source.emit();
    source.emit();
    expect(source.acked - before).toBe(1);
    await vi.advanceTimersByTimeAsync(900);
    expect(source.acked - before).toBe(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(source.acked - before).toBe(2);
  });

  it("restarts the screencast at a narrower width when it steps down, and keeps the quality", async () => {
    await startView({ quality: 45 });
    await slowWindows(1);
    expect(source.stops).toBe(1);
    expect(source.starts).toHaveLength(2);
    expect(source.starts[1]!.maxWidth).toBeLessThan(960);
    expect(source.starts[1]!.quality).toBe(45);
  });
});

describe("ViewHub — what leaves", () => {
  it("sends frame data only as frame parts, and never in an error or a stop", async () => {
    await startView();
    source.emit("PIXELS0123");
    await hub.unregister("default");
    for (const f of sink.frames) {
      if (f.type !== "frame") expect(JSON.stringify(f)).not.toContain("PIXELS");
    }
  });
});

describe("ViewHub — hardening regressions", () => {
  it("acks but does not emit frames arriving before view.started is sent", async () => {
    let emittedDuringStart = false;
    const earlySource: ViewSource = {
      async start(_p, onFrame) {
        onFrame({ data: "AAAA", ack: () => void (emittedDuringStart = true) });
        return { stop: async () => undefined };
      },
    };
    hub.register("early", earlySource);
    await startView({}, "early");
    expect(emittedDuringStart).toBe(true);
    expect(sink.of("view.started")).toHaveLength(1);
    expect(sink.of("frame")).toEqual([]);
  });

  it("caps pending delayed CDP acks under a frame burst", async () => {
    await startView({ maxFps: 5 });
    for (let i = 0; i < 10; i++) source.emit();
    // First frame acks immediately; at most 4 timers queue; excess ack immediately.
    expect(source.acked).toBeGreaterThanOrEqual(6);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(source.acked).toBe(10);
  });

  it("does not let replaying an old ack reset stall tracking", async () => {
    await startView();
    source.emit(); // seq 1
    hub.handle({ type: "frame.ack", session: "default", seq: 1 });
    await vi.advanceTimersByTimeAsync(300);
    source.emit(); // seq 2 (never acked)
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(6_000);
      hub.handle({ type: "frame.ack", session: "default", seq: 1 });
      source.emit();
    }
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sink.of("view.stopped")).toEqual([
      { type: "view.stopped", session: "default", reason: "stalled" },
    ]);
  });

  it("does not emit stale view.stopped after stopAll during end()", async () => {
    let resolveStop!: () => void;
    const slowStopSource: ViewSource = {
      async start() {
        return {
          stop: () =>
            new Promise<void>((resolve) => {
              resolveStop = resolve;
            }),
        };
      },
    };
    hub.register("slow", slowStopSource);
    await startView({}, "slow");
    hub.handle({ type: "view.stop", session: "slow" });
    await vi.advanceTimersByTimeAsync(0);
    hub.stopAll("channel-down");
    resolveStop();
    await vi.advanceTimersByTimeAsync(0);
    expect(sink.of("view.stopped")).toEqual([]);
  });

  it("ignores invalid session lengths in register and frame.ack and survives sink throws", async () => {
    hub.register("", source);
    hub.register("x".repeat(129), source);
    await startView({}, "x".repeat(129));
    expect(sink.of("error").pop()).toMatchObject({ code: "invalid-view" });

    const throwingSink: ViewSink = {
      canWrite: () => true,
      send: () => {
        throw new Error("socket gone");
      },
    };
    const safeHub = new ViewHub(throwingSink);
    safeHub.register("default", source);
    safeHub.handle({ type: "view.start", session: "default" });
    await vi.advanceTimersByTimeAsync(0);
    safeHub.handle({ type: "view.stop", session: "default" });
    await vi.advanceTimersByTimeAsync(0);
  });

  it("re-checks MAX_STREAMS after finishing a replaced stream", async () => {
    let resolveOldStop!: () => void;
    let first = true;
    const slowOld: ViewSource = {
      async start() {
        const isFirst = first;
        first = false;
        return {
          stop: async () => {
            if (isFirst) {
              await new Promise<void>((resolve) => {
                resolveOldStop = resolve;
              });
            }
          },
        };
      },
    };
    hub.register("s0", slowOld);
    for (let i = 1; i < MAX_STREAMS; i++) {
      hub.register(`s${i}`, new FakeSource());
      await startView({}, `s${i}`);
    }
    await startView({}, "s0");
    hub.register("s4", new FakeSource());
    // Trigger replacement on s0 (removes s0 while awaiting old stop).
    hub.handle({ type: "view.start", session: "s0" });
    await vi.advanceTimersByTimeAsync(0);
    // s4 claims the freed slot before s0's old stop resolves.
    await startView({}, "s4");
    resolveOldStop();
    await vi.advanceTimersByTimeAsync(0);
    expect(sink.of("error").pop()).toEqual({ type: "error", code: "view-limit", session: "s0" });
  });

  it("does not drop view.stop when the per-session queue is full and bounds overflow stops", async () => {
    source.startDelayMs = 20;
    for (let i = 0; i < 16; i++) {
      hub.handle({ type: "view.start", session: "default" });
    }
    for (let i = 0; i < 5; i++) {
      hub.handle({ type: "view.stop", session: "default" });
    }
    await vi.advanceTimersByTimeAsync(500);
    expect(source.active).toBe(0);
    expect(source.live).toBe(false);
    expect(source.starts.length).toBeLessThanOrEqual(1);
    expect(sink.of("view.stopped")).toEqual([
      { type: "view.stopped", session: "default", reason: "daemon" },
    ]);
  });

  it("does not let a 129-char view.stop stop a valid 128-char session", async () => {
    const id = "s".repeat(128);
    hub.register(id, source);
    await startView({}, id);
    expect(source.active).toBe(1);
    hub.handle({ type: "view.stop", session: id + "x" });
    await vi.advanceTimersByTimeAsync(0);
    expect(source.active).toBe(1);
    expect(source.live).toBe(true);
    expect(sink.of("view.stopped")).toEqual([]);
  });

  it("cleans up the stream immediately when sending view.started throws", async () => {
    const throwingSink: ViewSink = {
      canWrite: () => true,
      send: (frame) => {
        if (frame.type === "view.started") throw new Error("socket gone");
      },
    };
    const localHub = new ViewHub(throwingSink);
    localHub.register("default", source);
    localHub.handle({ type: "view.start", session: "default" });
    await vi.advanceTimersByTimeAsync(0);
    expect(source.active).toBe(0);
    expect(source.stops).toBe(1);
  });

  it("awaits an in-flight retune open before replacing a stream", async () => {
    let call = 0;
    let resolveRetuneStart!: () => void;
    const state: { onFrame: ((f: ViewFrame) => void) | null; onClosed: (() => void) | null } = {
      onFrame: null,
      onClosed: null,
    };
    let active = 0;
    const retuneSource: ViewSource = {
      async start(_picture, frameCb, closedCb) {
        call++;
        if (call === 2) {
          await new Promise<void>((resolve) => {
            resolveRetuneStart = resolve;
          });
        }
        active++;
        state.onFrame = frameCb;
        state.onClosed = closedCb;
        return {
          stop: async () => {
            active--;
            state.onFrame = null;
            state.onClosed = null;
          },
        };
      },
    };
    hub.register("retune", retuneSource);
    await startView({ quality: 45 }, "retune");
    expect(active).toBe(1);
    // One slow window triggers a width step-down and stalls in the deferred 2nd start().
    for (let i = 0; i < 8; i++) {
      state.onFrame?.({ data: "AAAA", ack: () => undefined });
      await vi.advanceTimersByTimeAsync(250);
    }
    expect(call).toBe(2);
    // Replacement view.start arrives while retune start is pending.
    hub.handle({ type: "view.start", session: "retune", quality: 50 });
    await vi.advanceTimersByTimeAsync(0);
    expect(call).toBe(2);
    resolveRetuneStart();
    await vi.advanceTimersByTimeAsync(0);
    expect(call).toBe(3);
    expect(active).toBe(1);
    expect(state.onFrame !== null && state.onClosed !== null).toBe(true);
  });

  it("does not emit stale view.stopped after stopAll when view.stop queued behind start", async () => {
    source.startDelayMs = 50;
    hub.handle({ type: "view.start", session: "default" });
    await vi.advanceTimersByTimeAsync(0);
    hub.handle({ type: "view.stop", session: "default" });
    hub.stopAll("channel-down");
    await vi.advanceTimersByTimeAsync(200);
    expect(source.active).toBe(0);
    expect(sink.of("view.stopped")).toEqual([]);
  });

  it("emits session-closed when unregister races replacement view.start awaiting old.end()", async () => {
    let resolveOldStop!: () => void;
    let first = true;
    let active = 0;
    const slowOld: ViewSource = {
      async start() {
        const isFirst = first;
        first = false;
        active++;
        return {
          stop: async () => {
            if (isFirst) {
              await new Promise<void>((resolve) => {
                resolveOldStop = resolve;
              });
            }
            active--;
          },
        };
      },
    };
    hub.register("slow", slowOld);
    await startView({}, "slow");
    expect(active).toBe(1);
    hub.handle({ type: "view.start", session: "slow" });
    await vi.advanceTimersByTimeAsync(0);
    const closing = hub.unregister("slow");
    resolveOldStop();
    await vi.advanceTimersByTimeAsync(0);
    await closing;
    expect(active).toBe(0);
    expect(sink.of("view.stopped")).toEqual([
      { type: "view.stopped", session: "slow", reason: "session-closed" },
    ]);
  });

  it("emits exactly one view.stopped when unregister and view.stop race replacement start", async () => {
    const runRace = async (order: "unregister-first" | "stop-first") => {
      const localSink = new FakeSink();
      const localHub = new ViewHub(localSink);
      let resolveOldStop!: () => void;
      let first = true;
      let active = 0;
      const slowOld: ViewSource = {
        async start() {
          const isFirst = first;
          first = false;
          active++;
          return {
            stop: async () => {
              if (isFirst) {
                await new Promise<void>((resolve) => {
                  resolveOldStop = resolve;
                });
              }
              active--;
            },
          };
        },
      };
      localHub.register("slow", slowOld);
      localHub.handle({ type: "view.start", session: "slow" });
      await vi.advanceTimersByTimeAsync(0);
      localHub.handle({ type: "view.start", session: "slow" });
      await vi.advanceTimersByTimeAsync(0);
      let closing: Promise<void>;
      if (order === "unregister-first") {
        closing = localHub.unregister("slow");
        localHub.handle({ type: "view.stop", session: "slow" });
      } else {
        localHub.handle({ type: "view.stop", session: "slow" });
        closing = localHub.unregister("slow");
      }
      resolveOldStop();
      await vi.advanceTimersByTimeAsync(0);
      await closing;
      expect(active).toBe(0);
      expect(localSink.of("view.stopped")).toEqual([
        {
          type: "view.stopped",
          session: "slow",
          reason: order === "unregister-first" ? "session-closed" : "daemon",
        },
      ]);
      localHub.stopAll("channel-closed");
    };
    await runRace("unregister-first");
    await runRace("stop-first");
  });

  it("emits session-closed when unregister races replacement view.start during new.begin()", async () => {
    const runRace = async (outcome: "resolve" | "reject") => {
      const localSink = new FakeSink();
      const localHub = new ViewHub(localSink);
      let resolveNewBegin!: () => void;
      let rejectNewBegin!: (err: Error) => void;
      let secondStarted = false;
      let call = 0;
      let active = 0;
      const slowNew: ViewSource = {
        async start() {
          call++;
          if (call === 2) {
            secondStarted = true;
            await new Promise<void>((resolve, reject) => {
              resolveNewBegin = resolve;
              rejectNewBegin = reject;
            });
          }
          active++;
          return {
            stop: async () => {
              active--;
            },
          };
        },
      };
      localHub.register("slow", slowNew);
      localHub.handle({ type: "view.start", session: "slow" });
      await vi.advanceTimersByTimeAsync(0);
      expect(active).toBe(1);
      localHub.handle({ type: "view.start", session: "slow" });
      await vi.advanceTimersByTimeAsync(0);
      expect(secondStarted).toBe(true);
      const closing = localHub.unregister("slow");
      if (outcome === "resolve") resolveNewBegin();
      else rejectNewBegin(new Error("begin failed"));
      await vi.advanceTimersByTimeAsync(0);
      await closing;
      expect(active).toBe(0);
      expect(localSink.of("error")).toEqual([]);
      expect(localSink.of("view.stopped")).toEqual([
        { type: "view.stopped", session: "slow", reason: "session-closed" },
      ]);
      localHub.stopAll("channel-closed");
    };
    await runRace("resolve");
    await runRace("reject");
  });

  it("emits exactly one view.stopped when unregister and view.stop race replacement new.begin()", async () => {
    const runRace = async (
      order: "unregister-first" | "stop-first",
      outcome: "resolve" | "reject",
    ) => {
      const localSink = new FakeSink();
      const localHub = new ViewHub(localSink);
      let resolveNewBegin!: () => void;
      let rejectNewBegin!: (err: Error) => void;
      let secondStarted = false;
      let call = 0;
      let active = 0;
      const slowNew: ViewSource = {
        async start() {
          call++;
          if (call === 2) {
            secondStarted = true;
            await new Promise<void>((resolve, reject) => {
              resolveNewBegin = resolve;
              rejectNewBegin = reject;
            });
          }
          active++;
          return {
            stop: async () => {
              active--;
            },
          };
        },
      };
      localHub.register("slow", slowNew);
      localHub.handle({ type: "view.start", session: "slow" });
      await vi.advanceTimersByTimeAsync(0);
      expect(active).toBe(1);
      localHub.handle({ type: "view.start", session: "slow" });
      await vi.advanceTimersByTimeAsync(0);
      expect(secondStarted).toBe(true);
      let closing: Promise<void>;
      if (order === "unregister-first") {
        closing = localHub.unregister("slow");
        localHub.handle({ type: "view.stop", session: "slow" });
      } else {
        localHub.handle({ type: "view.stop", session: "slow" });
        closing = localHub.unregister("slow");
      }
      if (outcome === "resolve") resolveNewBegin();
      else rejectNewBegin(new Error("begin failed"));
      await vi.advanceTimersByTimeAsync(0);
      await closing;
      expect(active).toBe(0);
      expect(localSink.of("error")).toEqual([]);
      expect(localSink.of("view.stopped")).toEqual([
        {
          type: "view.stopped",
          session: "slow",
          reason: order === "unregister-first" ? "session-closed" : "daemon",
        },
      ]);
      localHub.stopAll("channel-closed");
    };
    await runRace("unregister-first", "resolve");
    await runRace("unregister-first", "reject");
    await runRace("stop-first", "resolve");
    await runRace("stop-first", "reject");
  });
});
