/// <reference lib="dom" />
// The DOM-replay surface. rrweb's `Replayer` renders the page; everything on
// this side of it speaks the browxai envelope.
//
// Two rules the rest of the player depends on:
//   - the envelope is read here, never assumed. `dom/rrweb` events are filtered
//     out of the log and only `payload` is handed to rrweb, so a log carrying
//     network, console and framework events alongside the DOM stream replays
//     exactly the same as one that does not.
//   - a log with no usable DOM stream is an empty stage, not a crash. `create`
//     returns undefined and the timeline, the step list and jump-to-failure all
//     still work.

import type { ReplayEvent } from "../schema.js";

/** rrweb's own numbering, asserted against the numbers because the payload
 *  crosses as plain JSON and the player never imports rrweb's types. */
const RRWEB_META = 4;
const RRWEB_FULL_SNAPSHOT = 2;
const RRWEB_INCREMENTAL = 3;

export interface RrwebMeta {
  startTime: number;
  endTime: number;
  totalTime: number;
}

export interface RrwebReplayerLike {
  play(timeOffset?: number): void;
  pause(timeOffset?: number): void;
  destroy(): void;
  setConfig(config: Record<string, unknown>): void;
  getMetaData(): RrwebMeta;
  getCurrentTime(): number;
  on(event: string, handler: (...args: unknown[]) => void): unknown;
}

export interface RrwebGlobal {
  Replayer: new (events: unknown[], config?: Record<string, unknown>) => RrwebReplayerLike;
}

interface RrwebPayload {
  type?: number;
  timestamp?: number;
}

/** Take `payload` out of our envelope, drop everything else. An event of any
 *  other type — including one this build has never heard of — is skipped here
 *  and picked up by the timeline as an unknown marker. */
export function domPayloads(events: readonly ReplayEvent[]): RrwebPayload[] {
  const out: RrwebPayload[] = [];
  for (const event of events) {
    if (event.type !== "dom/rrweb") continue;
    const payload = event.payload;
    if (typeof payload === "object" && payload !== null) out.push(payload);
  }
  return out;
}

/** rrweb needs a meta event and a full snapshot before it can build a document,
 *  and refuses a one-event list outright. Checking here is what turns "the
 *  artifact has no DOM stream" into an empty state instead of a thrown
 *  constructor. */
export function isPlayable(payloads: readonly RrwebPayload[]): boolean {
  if (payloads.length < 2) return false;
  return (
    payloads.some((p) => p.type === RRWEB_META) &&
    payloads.some((p) => p.type === RRWEB_FULL_SNAPSHOT)
  );
}

/** `<link>` types that contact a host and render nothing. No
 *  Content-Security-Policy directive covers the first two. */
const HOST_HINTS = new Set(["preconnect", "dns-prefetch", "prefetch", "prerender"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isValidFullSnapshot = (p: unknown): boolean =>
  isRecord(p) &&
  p.type === RRWEB_FULL_SNAPSHOT &&
  typeof p.timestamp === "number" &&
  Number.isFinite(p.timestamp) &&
  isRecord(p.data) &&
  isRecord(p.data.node) &&
  p.data.node.type === 0 &&
  Array.isArray(p.data.node.childNodes);

function trimAsciiControls(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) <= 0x20) start++;
  while (end > start && value.charCodeAt(end - 1) <= 0x20) end--;
  return value.slice(start, end);
}

function normalizedNodeId(id: unknown): string | undefined {
  if (typeof id === "number" || typeof id === "string" || typeof id === "boolean") {
    return String(id);
  }
  if (id === null) return "\0null";
  if (id === undefined) return "\0undef";
  return undefined;
}

interface EpochIds {
  frameIds: Set<string>;
  baseIds: Set<string>;
  metaHttpEquivIds: Set<string>;
}

function createEpochIds(): EpochIds {
  return { frameIds: new Set(), baseIds: new Set(), metaHttpEquivIds: new Set() };
}

const POSITION_SOURCES = new Set<unknown>([1, 6, 12]);

function hasUnsafeMouseMove(payload: RrwebPayload): boolean {
  const data = (payload as { data?: unknown }).data;
  if (payload.type !== RRWEB_INCREMENTAL || !isRecord(data)) return false;
  if (!POSITION_SOURCES.has(data.source)) return false;
  if (!Array.isArray(data.positions) || data.positions.length === 0) return true;
  for (const pos of data.positions) {
    if (
      !isRecord(pos) ||
      typeof pos.timeOffset !== "number" ||
      !Number.isFinite(pos.timeOffset) ||
      pos.timeOffset > 0
    ) {
      return true;
    }
  }
  return false;
}

function hasSubDocAdd(payload: unknown): boolean {
  const stack: unknown[] = [payload];
  // bound: each value of the parsed payload is pushed once, and JSON has no cycles.
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value !== "object" || value === null) continue;
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) stack.push(value[i]);
      continue;
    }
    const record = value as Record<string, unknown>;
    if (
      Array.isArray(record.adds) &&
      record.adds.some((entry) => isRecord(entry) && isRecord(entry.node) && entry.node.type === 0)
    ) {
      return true;
    }
    for (const child of Object.values(record)) stack.push(child);
  }
  return false;
}

function canResetEpochs(ordered: readonly RrwebPayload[]): boolean {
  let pendingMeta = false;
  let seenFirstSnapshot = false;
  let prevTimestamp: number | undefined;
  for (const payload of ordered) {
    const ts = payload.timestamp;
    if (typeof ts !== "number" || !Number.isFinite(ts)) return false;
    if (payload.type === RRWEB_META) {
      pendingMeta = true;
    } else if (isValidFullSnapshot(payload)) {
      if (seenFirstSnapshot && prevTimestamp !== undefined && ts <= prevTimestamp) return false;
      seenFirstSnapshot = true;
      pendingMeta = false;
    } else if (pendingMeta) {
      return false;
    }
    if (hasUnsafeMouseMove(payload)) return false;
    if (!isValidFullSnapshot(payload) && hasSubDocAdd(payload)) return false;
    prevTimestamp = ts;
  }
  return true;
}

function isAllowedFrameSrc(value: unknown): boolean {
  if (value === null || value === undefined || value === true) return true;
  if (typeof value !== "string") return false;
  const trimmed = trimAsciiControls(value).toLowerCase();
  return trimmed === "" || trimmed === "about:blank";
}

function sanitizeNodeAttributes(
  attrs: Record<string, unknown>,
  isFrame: boolean,
  isBase: boolean,
  forceStripMetaContent: boolean,
): void {
  const keys = Object.keys(attrs);
  const hasHttpEquiv = keys.some((k) => k.toLowerCase() === "http-equiv");
  for (const key of keys) {
    const lower = key.toLowerCase();
    if (lower === "rel" && attrs[key] !== null) {
      attrs[key] = withoutHostHints(attrs[key]);
    } else if (lower === "http-equiv") {
      delete attrs[key];
    } else if (lower === "content" && (hasHttpEquiv || forceStripMetaContent)) {
      delete attrs[key];
    } else if (lower === "srcdoc") {
      delete attrs[key];
    } else if (isBase && lower === "href") {
      delete attrs[key];
    } else if (isFrame && lower === "src" && !isAllowedFrameSrc(attrs[key])) {
      delete attrs[key];
    }
  }
}

function sanitizeDomPayload(payload: unknown, ids: EpochIds, sanitize: boolean): void {
  const stack: Array<{ value: unknown; inAttrMutation: boolean }> = [
    { value: payload, inAttrMutation: false },
  ];
  // bound: each value of the parsed payload is pushed once, and JSON has no cycles.
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) continue;
    const { value, inAttrMutation } = item;
    if (typeof value !== "object" || value === null) continue;
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) {
        stack.push({ value: value[i], inAttrMutation });
      }
      continue;
    }
    const record = value as Record<string, unknown>;
    const rawTag =
      !inAttrMutation && typeof record.tagName === "string"
        ? record.tagName.toLowerCase()
        : undefined;
    const rawId = normalizedNodeId(record.id);
    if (!inAttrMutation && rawId !== undefined) {
      if (rawTag === "iframe" || rawTag === "frame") ids.frameIds.add(rawId);
      if (rawTag === "base") ids.baseIds.add(rawId);
    }
    const isFrame =
      rawTag === "iframe" || rawTag === "frame" || (rawId !== undefined && ids.frameIds.has(rawId));
    const isBase = rawTag === "base" || (rawId !== undefined && ids.baseIds.has(rawId));

    if (isRecord(record.attributes)) {
      const hasHttpEquiv = Object.keys(record.attributes).some(
        (k) => k.toLowerCase() === "http-equiv",
      );
      if (sanitize) {
        const stripMetaContent = rawId !== undefined && ids.metaHttpEquivIds.has(rawId);
        sanitizeNodeAttributes(record.attributes, isFrame, isBase, stripMetaContent);
      }
      if (hasHttpEquiv && rawId !== undefined) ids.metaHttpEquivIds.add(rawId);
    }

    const entries = Object.entries(record);
    // Push any `attributes` array first so sibling `node`/`adds` are visited before it
    // on the LIFO stack regardless of JSON key order.
    if (Array.isArray(record.attributes)) {
      stack.push({ value: record.attributes, inAttrMutation: true });
    }
    for (let i = entries.length - 1; i >= 0; i--) {
      const [key, child] = entries[i] as [string, unknown];
      if (key === "attributes" && (isRecord(child) || Array.isArray(child))) continue;
      if (key.toLowerCase() !== "rel" || child === null) {
        stack.push({ value: child, inAttrMutation });
      } else if (sanitize) {
        record[key] = withoutHostHints(child);
      }
    }
  }
}

/** Take the connection hints and active egress vectors out of a payload, in
 *  place: a full snapshot, a node added later, or a later change to the
 *  attribute. Strips `rel` host hints, `<meta http-equiv>` (and its paired
 *  `content`), `<base href>`, `<iframe/frame srcdoc>`, and non-`about:blank`
 *  `<iframe/frame src>`. The page that was recorded chose these hosts, and
 *  opening its replay must not contact them. rrweb puts any non-boolean value
 *  through `toString`, so this does too. */
export function dropHostHints(payload: unknown): void {
  const ids = createEpochIds();
  sanitizeDomPayload(payload, ids, false);
  sanitizeDomPayload(payload, ids, true);
}

function withoutHostHints(rel: unknown): unknown {
  if (typeof rel === "boolean") return rel;
  const tokens = String(rel).split(/\s+/);
  const kept = tokens.filter((token) => !HOST_HINTS.has(token.toLowerCase()));
  return kept.length === tokens.length ? rel : kept.join(" ");
}

export interface StageOptions {
  root: HTMLElement;
  /** `ReplayManifest.clockOrigin`: our `t` is relative to it, rrweb's
   *  `timestamp` is absolute, and the stage is where the two meet. */
  clockOrigin: number;
  onTime?: (t: number) => void;
  onFinish?: () => void;
  rrweb?: RrwebGlobal;
}

function rrwebGlobal(explicit?: RrwebGlobal): RrwebGlobal | undefined {
  if (explicit) return explicit;
  const candidate = (globalThis as { rrweb?: RrwebGlobal }).rrweb;
  return typeof candidate?.Replayer === "function" ? candidate : undefined;
}

/** Keep the keyboard in the player when the recorded page takes the focus, and
 *  return what undoes it. rrweb opens a recorded `<dialog>` with `showModal()` or
 *  `show()`, both of which focus something inside the replay frame. `inert` on the
 *  stage and `triggerFocus: false` do not stop that. Focus that moves into a frame
 *  blurs this window. The microtask runs once rrweb's script is done. */
function keepFocusOut(root: HTMLElement): () => void {
  const doc = root.ownerDocument as Document | undefined;
  const view = doc?.defaultView;
  if (!doc || !view) return () => undefined;
  let left: HTMLElement | undefined;
  const onFocusOut = (e: FocusEvent): void => {
    const target = e.target as HTMLElement;
    left = target;
    // Kept for this turn only: focus the person moved elsewhere is not given back.
    setTimeout(() => {
      if (left === target) left = undefined;
    }, 0);
  };
  const giveBack = (): void => {
    const active = doc.activeElement as HTMLElement | null;
    if (!active || !root.contains(active)) return;
    if (left?.isConnected) left.focus({ preventScroll: true });
    else active.blur();
  };
  const onBlur = (): void => queueMicrotask(giveBack);
  doc.addEventListener("focusout", onFocusOut);
  view.addEventListener("blur", onBlur);
  return () => {
    doc.removeEventListener("focusout", onFocusOut);
    view.removeEventListener("blur", onBlur);
  };
}

/** Wraps one `Replayer`, translating between browxai timeline ms and rrweb's
 *  offset-from-first-event ms. */
export class ReplayStage {
  private readonly replayer: RrwebReplayerLike;
  private readonly meta: RrwebMeta;
  private readonly clockOrigin: number;
  private readonly onTime: ((t: number) => void) | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private playing = false;

  private constructor(
    replayer: RrwebReplayerLike,
    clockOrigin: number,
    opts: StageOptions,
    private readonly releaseFocus: () => void,
  ) {
    this.replayer = replayer;
    this.meta = replayer.getMetaData();
    this.clockOrigin = clockOrigin;
    this.onTime = opts.onTime;
    replayer.on("finish", () => {
      this.playing = false;
      this.stopTimer();
      opts.onFinish?.();
    });
  }

  private startTimer(): void {
    if (this.timer !== undefined || !this.onTime) return;
    // rrweb emits no continuous time event, so the playhead is sampled only
    // while playing. 16ms tracks a 60Hz scrubber without costing a render per tick.
    const onTime = this.onTime;
    this.timer = setInterval(() => {
      if (this.playing) onTime(this.currentT());
    }, 16);
  }

  private stopTimer(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  static create(events: readonly ReplayEvent[], opts: StageOptions): ReplayStage | undefined {
    const payloads = domPayloads(events).filter(
      (p) => typeof p.timestamp === "number" && Number.isFinite(p.timestamp),
    );
    const rrweb = rrwebGlobal(opts.rrweb);
    if (!rrweb || !isPlayable(payloads)) return undefined;
    const ordered = payloads
      .map((payload, index) => ({ payload, index, ts: payload.timestamp as number }))
      .sort((a, b) => (a.ts === b.ts ? a.index - b.index : a.ts < b.ts ? -1 : 1))
      .map((entry) => entry.payload);
    const epochs: RrwebPayload[][] = [[]];
    if (canResetEpochs(ordered)) {
      let seenFirstSnapshot = false;
      for (const payload of ordered) {
        if (isValidFullSnapshot(payload)) {
          if (seenFirstSnapshot) epochs.push([]);
          else seenFirstSnapshot = true;
        }
        epochs[epochs.length - 1]?.push(payload);
      }
    } else {
      epochs[0] = ordered;
    }
    for (const epoch of epochs) {
      const ids = createEpochIds();
      for (const payload of epoch) sanitizeDomPayload(payload, ids, false);
      for (const payload of epoch) sanitizeDomPayload(payload, ids, true);
    }
    let replayer: RrwebReplayerLike;
    try {
      replayer = new rrweb.Replayer(payloads, {
        root: opts.root,
        speed: 1,
        skipInactive: false,
        showWarning: false,
        showDebug: false,
        mouseTail: false,
        // Replaying a recorded focus moves the real focus into the replay frame,
        // and the player's keys stop working. `inert` on the stage does not stop
        // a script's `focus()` inside the frame.
        triggerFocus: false,
        // The player's policy refuses the origin's stylesheets, so
        // an un-inlined <link> would render an unstyled page and read as a bug in
        // the capture. Blocking the class makes the gap visible instead.
        blockClass: "browx-replay-blocked",
        liveMode: false,
      });
    } catch {
      return undefined;
    }
    const releaseFocus = keepFocusOut(opts.root);
    try {
      return new ReplayStage(replayer, opts.clockOrigin, opts, releaseFocus);
    } catch {
      releaseFocus();
      try {
        replayer.destroy();
      } catch {
        // Best-effort cleanup after constructor failure.
      }
      return undefined;
    }
  }

  /** Our timeline ms -> rrweb offset, clamped into the stream's own window. */
  offsetFor(t: number): number {
    const wall = this.clockOrigin + t;
    return Math.min(Math.max(0, wall - this.meta.startTime), this.meta.totalTime);
  }

  /**
   * Seeking is one millisecond ahead of playing, and it has to be.
   *
   * rrweb applies an event synchronously only when `timestamp < baselineTime`;
   * anything landing exactly ON the baseline is handed to the playback timer
   * instead. A seek pauses the timer immediately, so an offset of exactly 0
   * leaves the meta + full-snapshot pair queued and the stage renders an empty
   * iframe. The +1 puts every event at or before `t` on the synchronous side,
   * which is also the semantics a reviewer wants from "show me the page after
   * this step". Deliberately NOT clamped at the top: an offset past the end
   * means "apply everything", which is the correct end-of-replay frame.
   */
  seekOffsetFor(t: number): number {
    return Math.max(0, this.clockOrigin + t - this.meta.startTime) + 1;
  }

  currentT(): number {
    return Math.max(0, this.meta.startTime + this.replayer.getCurrentTime() - this.clockOrigin);
  }

  seek(t: number): void {
    this.playing = false;
    this.stopTimer();
    try {
      this.replayer.pause(this.seekOffsetFor(t));
    } catch {
      // Malformed incremental snapshot must not break the rest of the player.
    }
  }

  play(t?: number): void {
    this.playing = true;
    try {
      this.replayer.play(t === undefined ? undefined : this.offsetFor(t));
      if (this.playing) this.startTimer();
    } catch {
      this.playing = false;
      this.stopTimer();
    }
  }

  pause(): void {
    this.playing = false;
    this.stopTimer();
    try {
      this.replayer.pause();
    } catch {
      // Malformed incremental snapshot must not break the rest of the player.
    }
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  setSpeed(speed: number): void {
    this.replayer.setConfig({ speed });
  }

  setSkipInactive(skip: boolean): void {
    this.replayer.setConfig({ skipInactive: skip });
  }

  destroy(): void {
    this.playing = false;
    this.stopTimer();
    this.releaseFocus();
    this.replayer.destroy();
  }
}
