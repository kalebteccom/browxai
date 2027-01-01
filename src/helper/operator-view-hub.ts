// The live view streams on the operator channel: one per session the daemon
// asked for, each fed by a frame source and drained into the daemon's socket.
//
// Who can reach what:
//   - Only the daemon, on the authenticated connection, starts or stops a
//     stream. The hub is built by the channel and handed to nothing else. The
//     agent's tools hold no reference to it, and no tool result carries stream
//     state or a frame.
//   - A frame goes to the sink and nowhere else: it is not logged, stored,
//     masked into a result, or kept past the call that sends it.
//
// Nothing queues. At most one frame is in flight to the daemon, a frame that
// arrives while it is still unacked or the socket is backed up is dropped, and
// the screencast itself is held back (its own ack is withheld) so the browser
// does not encode frames nobody will take. A daemon that falls behind steps the
// stream down to 1 fps and 640 px, and one that never acks stops it.

import { log } from "../util/logging.js";
import {
  ACK_TIMEOUT_MS,
  MAX_SESSION_CHARS,
  MAX_STREAMS,
  STALL_STOP_MS,
  ViewAdapter,
  WINDOW_MS,
  frameParts,
  parseViewStart,
  type ViewLevel,
  type ViewParams,
} from "./operator-view.js";

/** One screencast frame from a source. */
export interface ViewFrame {
  /** Base64 JPEG. */
  data: string;
  /** Tell the browser it may send the next frame. */
  ack(): void;
}

export interface ViewHandle {
  stop(): Promise<void>;
}

/** Where a session's frames come from. `start` begins the screencast at the
 *  given picture and `stop` ends it. */
export interface ViewSource {
  start(
    picture: { quality: number; maxWidth: number },
    onFrame: (frame: ViewFrame) => void,
    /** Called once if the source ends by itself, as when its page closes. */
    onClosed: () => void,
  ): Promise<ViewHandle>;
}

/** The channel's side of a stream: the authenticated socket. */
export interface ViewSink {
  /** True while the connection is authenticated and not backed up. */
  canWrite(): boolean;
  send(frame: Record<string, unknown>): void;
}

/** What the session factory registers with. `null` marks a session whose engine
 *  has no frame source, so a `view.start` for it is refused by name. */
export interface LiveViewRegistry {
  register(session: string, source: ViewSource | null): void;
  /** Stops the session's stream, if one runs, and forgets the source. */
  unregister(session: string): Promise<void>;
}

export type ViewStopReason =
  | "daemon"
  | "session-closed"
  | "channel-down"
  | "channel-closed"
  | "stalled"
  | "page-closed"
  | "source-error";

/** Share of a frame interval a frame may arrive early without being dropped. */
const RATE_SLACK = 0.25;
/** Maximum intervals ahead a delayed CDP ack may be scheduled. */
const MAX_ACK_AHEAD_INTERVALS = 2;
/** Maximum pending delayed CDP ack timers per stream; excess frames ack immediately. */
const MAX_PENDING_ACK_TIMERS = 4;
/** Maximum queued start/stop operations per session before excess calls are dropped. */
const MAX_QUEUED_OPS_PER_SESSION = 16;

function isValidSessionId(raw: unknown): raw is string {
  return typeof raw === "string" && raw.length > 0 && raw.length <= MAX_SESSION_CHARS;
}

class Stream {
  readonly adapter: ViewAdapter;
  seq = 0;
  stopped = false;
  #started = false;
  #handle: ViewHandle | null = null;
  #handleGen = 0;
  #stopping: Promise<void> | null = null;
  #inflight: { seq: number; sentAt: number } | null = null;
  /** Highest sequence number acked so replaying an older ack cannot reset stall tracking. */
  #highestAckedSeq = 0;
  /** When the oldest frame sent since the last ack went out (monotonic ms), null once the
   *  daemon has acked. An idle page sends nothing, so time alone is not a stall. */
  #unackedSince: number | null = null;
  #lastCdpAckAt = Number.NEGATIVE_INFINITY;
  /** Earliest monotonic time the frame rate lets the next frame go, give or take the slack. */
  #nextAt = Number.NEGATIVE_INFINITY;
  #width = 0;
  #retuneOp: Promise<void> | null = null;
  readonly #timers = new Set<NodeJS.Timeout>();
  #tick: NodeJS.Timeout | null = null;

  constructor(
    readonly session: string,
    readonly params: ViewParams,
    private readonly source: ViewSource,
    private readonly sink: ViewSink,
    private readonly onEnd: (s: Stream, reason: ViewStopReason) => void,
  ) {
    this.adapter = new ViewAdapter(params);
  }

  /** Allow frames to leave after `view.started` has been sent to the daemon. */
  activate(): void {
    if (!this.stopped) this.#started = true;
  }

  async begin(): Promise<void> {
    this.#width = this.adapter.level.width;
    const gen = ++this.#handleGen;
    const handle = await this.#open(gen);
    if (this.stopped || gen !== this.#handleGen) {
      await handle.stop().catch(() => undefined);
      return;
    }
    this.#handle = handle;
    this.#tick = setInterval(() => this.#onTick(), WINDOW_MS);
    this.#tick.unref();
  }

  #open(gen: number): Promise<ViewHandle> {
    return this.source.start(
      this.#picture(),
      (f) => this.#onFrame(f),
      () => {
        if (gen === this.#handleGen && !this.stopped) this.onEnd(this, "page-closed");
      },
    );
  }

  #picture(): { quality: number; maxWidth: number } {
    return { quality: this.params.quality, maxWidth: this.adapter.level.width };
  }

  #stopHandle(h: ViewHandle): Promise<void> {
    const p = h.stop().catch(() => undefined);
    this.#stopping = p;
    void p.finally(() => {
      if (this.#stopping === p) this.#stopping = null;
    });
    return p;
  }

  /** Release a screencast frame back to the browser no sooner than one frame
   *  interval after the last release. This is what holds the browser to the
   *  stream's rate: it sends the next frame only once it is acked. */
  #release(f: { ack(): void }): void {
    const now = performance.now();
    const interval = 1000 / this.adapter.level.fps;
    const scheduled = Math.max(now, this.#lastCdpAckAt + interval);
    const maxAt = now + interval * MAX_ACK_AHEAD_INTERVALS;
    const at = Math.min(scheduled, maxAt);
    this.#lastCdpAckAt = at;
    if (at <= now || this.#timers.size >= MAX_PENDING_ACK_TIMERS) {
      f.ack();
      return;
    }
    const t = setTimeout(() => {
      this.#timers.delete(t);
      if (!this.stopped) f.ack();
    }, at - now);
    t.unref();
    this.#timers.add(t);
  }

  #onFrame(f: ViewFrame): void {
    if (this.stopped) return;
    this.#release(f);
    if (!this.#started || this.#retuneOp) return;
    const now = performance.now();
    const interval = 1000 / this.adapter.level.fps;
    // Ahead of the frame rate: not sent, and not slowness either. Chromium keeps
    // two frames in flight, so a stream just started or a page that paints in
    // bursts hands over two frames close together. A quarter of an interval of
    // slack keeps ordinary paint jitter from costing a frame.
    if (now < this.#nextAt - interval * RATE_SLACK) return;
    const out = this.#inflight;
    if (out && now - out.sentAt > ACK_TIMEOUT_MS) this.#inflight = null;
    if (this.#inflight || !this.sink.canWrite()) return this.adapter.noteDropped();
    const seq = this.seq + 1;
    const parts = frameParts({ session: this.session, seq, at: Date.now() }, f.data);
    if (!parts) return this.adapter.noteDropped();
    this.seq = seq;
    this.#nextAt = Math.max(this.#nextAt, now) + interval;
    this.#inflight = { seq, sentAt: now };
    this.#unackedSince ??= now;
    try {
      for (const part of parts) this.sink.send(part);
    } catch {
      return this.adapter.noteDropped();
    }
    this.adapter.noteSent();
  }

  ack(seq: number): void {
    if (!Number.isSafeInteger(seq) || seq <= 0 || seq > this.seq) return;
    if (seq <= this.#highestAckedSeq) return;
    this.#highestAckedSeq = seq;
    const out = this.#inflight;
    // A late ack for an earlier frame still shows the viewer is reading.
    if (!out || out.seq !== seq) {
      this.#unackedSince = out ? out.sentAt : null;
      return;
    }
    const now = performance.now();
    this.adapter.noteAck(now - out.sentAt);
    this.#unackedSince = null;
    this.#inflight = null;
  }

  #onTick(): void {
    if (this.stopped) return;
    if (this.#unackedSince !== null && performance.now() - this.#unackedSince > STALL_STOP_MS) {
      return this.onEnd(this, "stalled");
    }
    if (this.adapter.closeWindow() === "same") return;
    void this.#retune(this.adapter.level);
  }

  /** A level change that moves the width restarts the screencast at it. A
   *  change in frame rate needs none: the release timing above follows it. */
  #retune(level: ViewLevel): void {
    if (this.#retuneOp || this.stopped || level.width === this.#width) return;
    const op = this.#runRetune(level).finally(() => {
      if (this.#retuneOp === op) this.#retuneOp = null;
    });
    this.#retuneOp = op;
  }

  async #runRetune(level: ViewLevel): Promise<void> {
    try {
      const prev = this.#handle;
      this.#handle = null;
      this.#handleGen++;
      if (prev) await this.#stopHandle(prev);
      if (this.stopped) return;
      this.#width = level.width;
      const gen = ++this.#handleGen;
      const next = await this.#open(gen);
      if (this.stopped || gen !== this.#handleGen) {
        await next.stop().catch(() => undefined);
        return;
      }
      this.#handle = next;
    } catch {
      this.#handle = null;
      this.#handleGen++;
      this.onEnd(this, "source-error");
    }
  }

  async end(): Promise<void> {
    if (!this.stopped) {
      this.stopped = true;
      this.#handleGen++;
      if (this.#tick) {
        clearInterval(this.#tick);
        this.#tick = null;
      }
      for (const t of this.#timers) clearTimeout(t);
      this.#timers.clear();
      const h = this.#handle;
      this.#handle = null;
      if (h) await this.#stopHandle(h);
    }
    while (this.#stopping || this.#retuneOp) {
      await Promise.all([this.#stopping, this.#retuneOp]);
    }
  }
}

export class ViewHub implements LiveViewRegistry {
  // `null` is a session with no frame source.
  readonly #sources = new Map<string, ViewSource | null>();
  readonly #streams = new Map<string, Stream>();
  /** Per session, the last queued start or stop. A session's starts and stops run
   *  one at a time, in the order they arrived. */
  readonly #chains = new Map<string, Promise<void>>();
  readonly #chainDepth = new Map<string, number>();
  /** Per session, bumped by `#stop` and `unregister` so stale queued starts bail out. */
  readonly #cancelGen = new Map<string, number>();
  /** Sessions that already have one overflow `view.stop` queued past the per-session cap. */
  readonly #stopOverflow = new Set<string>();
  /** Sessions whose active stream ended silently for a cancelled replacement start. */
  readonly #pendingClose = new Map<string, number>();
  /** Bumped by `stopAll`, so a start queued before a disconnect does not run after it. */
  #epoch = 0;

  constructor(private readonly sink: ViewSink) {}

  #bumpCancel(session: string): void {
    this.#cancelGen.set(session, (this.#cancelGen.get(session) ?? 0) + 1);
  }

  register(session: string, source: ViewSource | null): void {
    if (!isValidSessionId(session)) return;
    this.#sources.set(session, source);
  }

  async unregister(session: string): Promise<void> {
    this.#sources.delete(session);
    if (!isValidSessionId(session)) return;
    this.#bumpCancel(session);
    const epoch = this.#epoch;
    // A start in flight sees the source gone and ends its own stream.
    await this.#serial(
      session,
      async () => {
        const s = this.#streams.get(session);
        if (s) {
          this.#pendingClose.delete(session);
          await this.#finish(s, "session-closed");
        } else if (epoch === this.#epoch && this.#pendingClose.get(session) === epoch) {
          this.#pendingClose.delete(session);
          this.#emitStopped(session, "session-closed");
        }
      },
      true,
    );
  }

  /** One frame from the daemon: `view.start`, `view.stop` or `frame.ack`. */
  handle(f: Record<string, unknown>): void {
    if (f.type === "view.start") return void this.#start(f);
    if (f.type === "view.stop") return void this.#stop(f);
    if (f.type === "frame.ack") this.#onAck(f);
  }

  stopAll(reason: ViewStopReason): void {
    this.#epoch++;
    this.#pendingClose.clear();
    for (const s of [...this.#streams.values()]) void this.#finish(s, reason);
  }

  #emitStopped(session: string, reason: ViewStopReason): void {
    log.info("live view stopped", { reason });
    this.#send({ type: "view.stopped", session, reason });
  }

  #send(frame: Record<string, unknown>): boolean {
    try {
      this.sink.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  #serial(session: string, run: () => Promise<void>, allowOverflow = false): Promise<void> {
    const depth = this.#chainDepth.get(session) ?? 0;
    if (!allowOverflow && depth >= MAX_QUEUED_OPS_PER_SESSION) {
      return Promise.resolve();
    }
    this.#chainDepth.set(session, depth + 1);
    const prev = this.#chains.get(session) ?? Promise.resolve();
    const next: Promise<void> = prev
      .then(run)
      .catch(() => undefined)
      .finally(() => {
        const remaining = (this.#chainDepth.get(session) ?? 1) - 1;
        if (remaining <= 0) {
          this.#chainDepth.delete(session);
          this.#cancelGen.delete(session);
          this.#pendingClose.delete(session);
        } else {
          this.#chainDepth.set(session, remaining);
        }
        if (this.#chains.get(session) === next) this.#chains.delete(session);
      });
    this.#chains.set(session, next);
    return next;
  }

  #error(code: string, session?: unknown): void {
    this.#send({
      type: "error",
      code,
      ...(typeof session === "string" ? { session: session.slice(0, MAX_SESSION_CHARS) } : {}),
    });
  }

  #start(f: Record<string, unknown>): Promise<void> {
    const check = parseViewStart(f);
    if (!check.ok) return Promise.resolve(this.#error(check.code, f.session));
    const { session, params } = check;
    if ((this.#chainDepth.get(session) ?? 0) >= MAX_QUEUED_OPS_PER_SESSION) {
      return Promise.resolve(this.#error("view-busy", session));
    }
    const epoch = this.#epoch;
    const cancelGen = this.#cancelGen.get(session) ?? 0;
    return this.#serial(session, () => this.#run(session, params, epoch, cancelGen));
  }

  /** One start, run alone for its session. The source is read again after each
   *  await: the session may have closed or the channel dropped meanwhile. */
  async #run(session: string, params: ViewParams, epoch: number, cancelGen: number): Promise<void> {
    if (epoch !== this.#epoch || cancelGen !== (this.#cancelGen.get(session) ?? 0)) return;
    if (!this.#sources.has(session)) return this.#error("unknown-session", session);
    const source = this.#sources.get(session);
    if (!source) return this.#error("view-unsupported", session);
    const old = this.#streams.get(session);
    if (!old && this.#streams.size >= MAX_STREAMS) return this.#error("view-limit", session);
    const endedOld = old !== undefined && !old.stopped;
    if (old) await this.#finish(old, "daemon", false);
    if (epoch !== this.#epoch) return;
    if (cancelGen !== (this.#cancelGen.get(session) ?? 0)) {
      if (endedOld) this.#pendingClose.set(session, epoch);
      return;
    }
    if (this.#sources.get(session) !== source) return this.#error("unknown-session", session);
    if (!this.#streams.has(session) && this.#streams.size >= MAX_STREAMS) {
      return this.#error("view-limit", session);
    }
    const stream = new Stream(
      session,
      params,
      source,
      this.sink,
      (s, why) => void this.#finish(s, why),
    );
    this.#streams.set(session, stream);
    try {
      await stream.begin();
    } catch {
      // The browser refused the screencast. No detail goes out: it can name the page.
      const alreadyStopped = stream.stopped;
      if (this.#streams.get(session) === stream) this.#streams.delete(session);
      await stream.end();
      if (alreadyStopped || epoch !== this.#epoch) return;
      if (cancelGen !== (this.#cancelGen.get(session) ?? 0)) {
        if (endedOld) this.#pendingClose.set(session, epoch);
        return;
      }
      return this.#error("view-failed", session);
    }
    if (stream.stopped || epoch !== this.#epoch) return;
    if (cancelGen !== (this.#cancelGen.get(session) ?? 0)) {
      await this.#finish(stream, "daemon", false);
      if (endedOld && epoch === this.#epoch) this.#pendingClose.set(session, epoch);
      return;
    }
    if (this.#sources.get(session) !== source) return this.#finish(stream, "session-closed");
    log.info("live view started");
    if (
      !this.#send({
        type: "view.started",
        session,
        format: "jpeg",
        maxFps: params.maxFps,
        maxWidth: params.maxWidth,
        quality: params.quality,
      })
    ) {
      return this.#finish(stream, "channel-down", false);
    }
    stream.activate();
  }

  #stop(f: Record<string, unknown>): Promise<void> {
    if (!isValidSessionId(f.session)) return Promise.resolve();
    const session = f.session;
    this.#bumpCancel(session);
    const overflow = (this.#chainDepth.get(session) ?? 0) >= MAX_QUEUED_OPS_PER_SESSION;
    if (overflow && this.#stopOverflow.has(session)) return Promise.resolve();
    if (overflow) this.#stopOverflow.add(session);
    const epoch = this.#epoch;
    // Queued behind any start in flight, so it stops the stream that start makes.
    return this.#serial(
      session,
      async () => {
        try {
          if (epoch !== this.#epoch) return;
          const s = this.#streams.get(session);
          if (s) {
            this.#pendingClose.delete(session);
            return await this.#finish(s, "daemon");
          }
          if (this.#pendingClose.get(session) === epoch) {
            this.#pendingClose.delete(session);
            return this.#emitStopped(session, "daemon");
          }
          // Stopping what is not running is answered like stopping what was.
          if (this.#sources.has(session)) {
            this.#send({ type: "view.stopped", session, reason: "daemon" });
          }
        } finally {
          if (overflow) this.#stopOverflow.delete(session);
        }
      },
      overflow,
    );
  }

  #onAck(f: Record<string, unknown>): void {
    if (!isValidSessionId(f.session)) return;
    if (typeof f.seq !== "number" || !Number.isSafeInteger(f.seq) || f.seq <= 0) return;
    const s = this.#streams.get(f.session);
    if (s) s.ack(f.seq);
  }

  async #finish(s: Stream, reason: ViewStopReason, tell = true): Promise<void> {
    if (this.#streams.get(s.session) === s) this.#streams.delete(s.session);
    if (s.stopped) return;
    const epoch = this.#epoch;
    await s.end();
    if (!tell) return;
    if (epoch !== this.#epoch || reason === "channel-down" || reason === "channel-closed") return;
    // Sent only while the connection is up; a dropped one carries no frame.
    this.#emitStopped(s.session, reason);
  }
}
