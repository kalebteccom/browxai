// Native mobile (`android-app`, `ios-app`) and desktop (`macos-app`,
// `windows-app`, `linux-app`) capture sources for `.browx` session replay
// (RFC 0008 P3, RFC 0016).
//
// Per-session state lives in a module-level `WeakMap` keyed by `BrowserSession`.
// Captures:
//   - `native/hierarchy`: compact, password-scrubbed, mask-before-cut keyframes
//     stored in a bounded `KeyframeRing` with oldest-keyframe thinning.
//   - `console/message` (`source: "device"`): live masked device log rows from
//     the shared `NativeLogTail` (respecting physical-device G5 / real-iPhone
//     refusals without falling back to unscoped logs).
//   - `capture/segment`: references to finalized native video segments
//     by workspace-relative `relativePath` only (never inline pixels, never
//     absolute host paths).
//   - `native/touch`: dispatched pointer/touch actions.
//   - `native/secret-typed`: a blind secret fill, as its alias and app only.
//   - `app/lifecycle`: session start/end and app lifecycle transitions.

import { readFile } from "node:fs/promises";
import { requireDesktop } from "../engine/session-desktop.js";
import { requireNative } from "../engine/session-native.js";
import type { DesktopSessionHandle, NativeSessionHandle } from "../engine/index.js";
import { refreshNativeDeviceLogs, subscribeNativeDeviceLogs } from "../page/native-log-tail.js";
import { subscribeNativeVideoSegments } from "../page/native-video.js";
import type { VideoSegmentInfo } from "../page/video-types.js";
import type { SessionEntry } from "../session/registry.js";
import type { BrowserSession } from "../session/types.js";
import { EgressSanitiser } from "../util/egress-sanitiser.js";
import { textCutFor } from "../util/frame-cap.js";
import type { ReplayLog, ReplayLogStats } from "./log.js";
import {
  compactNativeTree,
  DEFAULT_MAX_KEYFRAME_BYTES,
  DEFAULT_MAX_KEYFRAMES,
  KeyframeRing,
  mergeJsonlWithKeyframes,
  type StoredKeyframe,
} from "./native-tree.js";
import type { CaptureTier, NativeTouchPayload, ReplayDeviceInfo } from "./schema.js";
import {
  appLifecycleEvent,
  captureSegmentEvent,
  consoleMessageEvent,
  nativeHierarchyEvent,
  nativeSecretTypedEvent,
  nativeTouchEvent,
  type SourceContext,
  type ToolOutcome,
} from "./sources.js";

const TOUCH_TOOLS = new Set(["click", "double_click", "drag", "gesture_swipe", "gesture_pinch"]);

const HIERARCHY_TOOLS = new Set([
  "click",
  "double_click",
  "fill",
  "press",
  "select",
  "drag",
  "scroll",
  "go_back",
  "navigate",
  "gesture_swipe",
  "gesture_pinch",
  "app_launch",
  "app_reset",
  "app_terminate",
  "snapshot",
]);

const LIFECYCLE_TOOL_EVENT: Readonly<Record<string, string>> = {
  app_launch: "launch",
  app_terminate: "terminate",
  app_reset: "reset",
  app_install: "install",
  app_uninstall: "uninstall",
  app_foreground: "foreground",
};

type NativeTarget =
  | { kind: "mobile"; handle: NativeSessionHandle }
  | { kind: "desktop"; handle: DesktopSessionHandle };

export interface NativeReplayOptions {
  tier: CaptureTier;
  sizeCap?: number;
  maxKeyframes?: number;
  maxKeyframeBytes?: number;
  isCancelled: () => boolean;
}

export interface NativeReplayFinalizeResult {
  keyframes: StoredKeyframe[];
  thinnedKeyframes: number;
  device: ReplayDeviceInfo;
  videoTotalGapMs?: number;
}

function resolveNativeTarget(session: BrowserSession): NativeTarget | null {
  try {
    return { kind: "mobile", handle: requireNative(session) };
  } catch {
    /* not a mobile native session */
  }
  try {
    return { kind: "desktop", handle: requireDesktop(session) };
  } catch {
    /* not a desktop native session */
  }
  return null;
}

function asRec(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function finitePoint(v: unknown): { x: number; y: number } | undefined {
  const rec = asRec(v);
  if (!rec) return undefined;
  const x = rec.x;
  const y = rec.y;
  if (typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y)) {
    return { x, y };
  }
  return undefined;
}

function extractTouchPayload(tool: string, args: unknown): NativeTouchPayload {
  const rec = asRec(args);
  const target: NonNullable<NativeTouchPayload["target"]> = {};
  if (typeof rec?.ref === "string") target.ref = rec.ref;
  if (typeof rec?.selector === "string") target.selector = rec.selector;
  const targetRec = asRec(rec?.target);
  if (typeof targetRec?.ref === "string") target.ref = targetRec.ref;
  if (typeof targetRec?.selector === "string") target.selector = targetRec.selector;

  const point =
    finitePoint(rec?.coords) ??
    finitePoint(targetRec?.coords) ??
    finitePoint(rec?.from) ??
    finitePoint(rec?.center) ??
    finitePoint(rec);
  const to = finitePoint(rec?.to);
  return {
    kind: tool,
    ...(Object.keys(target).length > 0 ? { target } : {}),
    ...(point ? { point } : {}),
    ...(to ? { to } : {}),
  };
}

const SECRET_ALIAS_RE = /^<([A-Z][A-Z0-9_]*)>$/;

/** The alias of a successful blind secret fill, or undefined. On a native
 *  engine a `fill` whose value is a registered alias succeeds only through the
 *  blind-secret path, so the result's `ok` is the signal (RFC 0019 D6). */
export function secretTypedAlias(
  tool: string,
  args: unknown,
  ok: boolean,
  names: readonly string[],
): string | undefined {
  if (!ok || tool !== "fill") return undefined;
  const value = asRec(args)?.value;
  if (typeof value !== "string") return undefined;
  const match = SECRET_ALIAS_RE.exec(value);
  return match && names.includes(match[1]!) ? value : undefined;
}

export class NativeReplayRecorder {
  private readonly keyframes: KeyframeRing;
  private readonly emittedSegments = new Set<number>();
  private readonly unsubs: Array<() => void> = [];
  private videoTotalGapMs = 0;
  private videoSegmentCount = 0;
  private pendingCapture: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(
    private readonly entry: SessionEntry,
    private readonly target: NativeTarget,
    private readonly ctx: SourceContext,
    private readonly rlog: ReplayLog,
    private readonly opts: NativeReplayOptions,
  ) {
    const defaultBytes =
      opts.sizeCap !== undefined
        ? Math.min(DEFAULT_MAX_KEYFRAME_BYTES, Math.max(4_096, Math.floor(opts.sizeCap / 2)))
        : DEFAULT_MAX_KEYFRAME_BYTES;
    this.keyframes = new KeyframeRing(
      opts.maxKeyframes ?? DEFAULT_MAX_KEYFRAMES,
      opts.maxKeyframeBytes ?? defaultBytes,
    );
  }

  deviceInfo(): ReplayDeviceInfo {
    if (this.target.kind === "mobile") {
      const appId = this.target.handle.app?.appId;
      return {
        platform: this.target.handle.platform,
        ...(appId ? { appId } : {}),
      };
    }
    return {
      platform: this.target.handle.platform,
      appId: this.target.handle.target.identity,
    };
  }

  private currentAppId(): string | undefined {
    return this.target.kind === "mobile"
      ? this.target.handle.app?.appId
      : this.target.handle.target.identity;
  }

  private platform(): string {
    return this.target.handle.platform;
  }

  async start(): Promise<void> {
    if (this.disposed || this.opts.isCancelled()) return;
    this.rlog.append(
      appLifecycleEvent(this.ctx, {
        event: "session-start",
        platform: this.platform(),
        ...(this.currentAppId() ? { appId: this.currentAppId() } : {}),
      }),
    );

    if (this.target.kind === "mobile") {
      const handle = this.target.handle;
      this.syncExistingVideoSegments();
      const unsubVideo = subscribeNativeVideoSegments(handle, (seg) => {
        this.emitVideoSegment(seg);
      });
      this.unsubs.push(unsubVideo);

      const unsubLogs = await subscribeNativeDeviceLogs(
        handle,
        (row) => {
          if (this.disposed) return;
          this.rlog.append(
            consoleMessageEvent(
              this.ctx,
              { type: row.type, text: row.text, ts: row.ts, source: "device" },
              row.ts,
            ),
          );
        },
        () => new EgressSanitiser(this.entry.secrets),
      );
      if (this.disposed || this.opts.isCancelled()) {
        unsubLogs();
        this.abort();
        return;
      }
      this.unsubs.push(unsubLogs);
    }

    if (this.opts.tier !== "actions") {
      await this.captureKeyframeNow("start", undefined, Date.now());
    }
  }

  onToolResult(tool: string, args: unknown, outcome: ToolOutcome): void {
    if (this.disposed) return;
    const ok = outcome.ok !== false;
    const alias =
      tool === "fill" && this.target.kind === "mobile"
        ? secretTypedAlias(tool, args, ok, this.entry.secrets.names())
        : undefined;
    if (alias) {
      // A blind secret fill records the alias and the app, and no keyframe:
      // the screen right after it can still show the last typed character.
      const appId = this.currentAppId();
      this.rlog.append(nativeSecretTypedEvent(this.ctx, { alias, ...(appId ? { appId } : {}) }));
      return;
    }
    if (ok && TOUCH_TOOLS.has(tool)) {
      this.rlog.append(nativeTouchEvent(this.ctx, extractTouchPayload(tool, args)));
    }
    if (ok && Object.hasOwn(LIFECYCLE_TOOL_EVENT, tool)) {
      const eventName = LIFECYCLE_TOOL_EVENT[tool]!;
      const argRec = asRec(args);
      const outRec = asRec(outcome);
      const appId =
        (typeof outRec?.appId === "string" ? outRec.appId : undefined) ??
        (typeof argRec?.appId === "string" ? argRec.appId : undefined) ??
        this.currentAppId();
      const activity = typeof outRec?.activity === "string" ? outRec.activity : undefined;
      this.rlog.append(
        appLifecycleEvent(this.ctx, {
          event: eventName,
          platform: this.platform(),
          ...(appId ? { appId } : {}),
          ...(activity ? { activity } : {}),
        }),
      );
      if (tool === "app_launch" && this.target.kind === "mobile") {
        void refreshNativeDeviceLogs(this.target.handle).catch(() => undefined);
      }
    }
    if (tool === "stop_video") {
      this.syncExistingVideoSegments();
    }
    if (ok && this.opts.tier !== "actions" && HIERARCHY_TOOLS.has(tool)) {
      const trigger = tool === "snapshot" ? "snapshot" : "action";
      const capturedAt = Date.now();
      this.pendingCapture = this.pendingCapture.then(() =>
        this.captureKeyframeNow(trigger, tool, capturedAt),
      );
    }
  }

  async finalize(): Promise<NativeReplayFinalizeResult> {
    if (!this.disposed) {
      await this.pendingCapture.catch(() => undefined);
      this.syncExistingVideoSegments();
      this.rlog.append(
        appLifecycleEvent(this.ctx, {
          event: "session-end",
          platform: this.platform(),
          ...(this.currentAppId() ? { appId: this.currentAppId() } : {}),
        }),
      );
    }
    this.disposed = true;
    this.detachAll();
    const keyframes = this.keyframes.drain();
    const thinnedKeyframes = this.keyframes.thinnedCount;
    NATIVE_RECORDERS.delete(this.entry.session);
    return {
      keyframes,
      thinnedKeyframes,
      device: this.deviceInfo(),
      ...(this.videoSegmentCount > 0 ? { videoTotalGapMs: this.videoTotalGapMs } : {}),
    };
  }

  abort(): void {
    this.disposed = true;
    this.detachAll();
    this.keyframes.clear();
    NATIVE_RECORDERS.delete(this.entry.session);
  }

  private detachAll(): void {
    for (const unsub of this.unsubs.splice(0, this.unsubs.length)) {
      try {
        unsub();
      } catch {
        /* best-effort unsubscribe */
      }
    }
  }

  private syncExistingVideoSegments(): void {
    if (this.disposed) return;
    const video = this.entry.video;
    if (!video?.native || !video.segments || video.segments.length === 0) return;
    for (const seg of video.segments) {
      this.emitVideoSegment(seg);
    }
  }

  private emitVideoSegment(seg: VideoSegmentInfo): void {
    if (this.disposed || this.emittedSegments.has(seg.index)) return;
    const startOffsetMs = this.ctx.clock.at(seg.startedAt);
    const durationMs = Math.max(0, seg.endedAt - seg.startedAt);
    const gapMs = Math.max(0, seg.gapMs);
    const ev = captureSegmentEvent(
      this.ctx,
      {
        index: seg.index,
        relativePath: seg.relativePath,
        codec: seg.codec,
        bytes: seg.bytes,
        startOffsetMs,
        durationMs,
        gapMs,
        ...(seg.truncated ? { truncated: true } : {}),
        ...(seg.truncatedCode ? { truncatedCode: seg.truncatedCode } : {}),
      },
      seg.endedAt,
    );
    this.emittedSegments.add(seg.index);
    this.videoSegmentCount += 1;
    this.videoTotalGapMs += gapMs;
    this.rlog.append(ev);
  }

  private async captureKeyframeNow(
    trigger: "start" | "action" | "snapshot",
    tool: string | undefined,
    wallMs: number,
  ): Promise<void> {
    if (this.disposed || this.opts.isCancelled()) return;
    const snapshot = this.entry.snapshotSubstrate;
    const refs = this.entry.refs;
    if (!snapshot || !refs) return;
    let composed;
    try {
      composed = await snapshot.compose(refs, []);
    } catch {
      return;
    }
    if (this.disposed || this.opts.isCancelled() || !composed.tree) return;
    const compact = compactNativeTree(composed.tree, textCutFor(this.entry.secrets));
    const ev = nativeHierarchyEvent(
      this.ctx,
      {
        trigger,
        ...(tool ? { tool } : {}),
        platform: this.platform(),
        ...(this.currentAppId() ? { appId: this.currentAppId() } : {}),
        tree: compact.tree,
        nodeCount: compact.nodeCount,
        ...(compact.truncated ? { truncated: true } : {}),
      },
      wallMs,
    );
    this.keyframes.push(ev.t, `${JSON.stringify(ev)}\n`);
  }
}

/** Per-session native replay recorders, GC-safe and keyed by `BrowserSession`. */
const NATIVE_RECORDERS = new WeakMap<BrowserSession, NativeReplayRecorder>();

/** Attach native/desktop replay sources when `entry.session` backs a mobile or
 *  desktop native engine. Returns `null` for browser engines. */
export async function attachNativeReplay(
  entry: SessionEntry,
  ctx: SourceContext,
  rlog: ReplayLog,
  opts: NativeReplayOptions,
): Promise<NativeReplayRecorder | null> {
  const target = resolveNativeTarget(entry.session);
  if (!target) return null;
  const existing = NATIVE_RECORDERS.get(entry.session);
  if (existing) existing.abort();
  const recorder = new NativeReplayRecorder(entry, target, ctx, rlog, opts);
  NATIVE_RECORDERS.set(entry.session, recorder);
  try {
    await recorder.start();
  } catch (err) {
    recorder.abort();
    throw err;
  }
  if (opts.isCancelled()) {
    recorder.abort();
    return null;
  }
  return recorder;
}

/** Inspect whether a native replay recorder is currently tracked for `session`. */
export function activeNativeReplayFor(session: BrowserSession): NativeReplayRecorder | undefined {
  return NATIVE_RECORDERS.get(session);
}

/** Merge retained native keyframes into a closed JSONL buffer and return the
 *  updated stats and thinning count. Pure over the closed log + summary. */
export function mergeNativeIntoClosedLog(
  captured: Buffer,
  stats: ReplayLogStats,
  nativeSummary: NativeReplayFinalizeResult | undefined,
  caps: { sizeCap?: number; eventCap?: number },
): { buffer: Buffer; stats: ReplayLogStats; thinnedKeyframes: number } {
  if (!nativeSummary) return { buffer: captured, stats, thinnedKeyframes: 0 };
  const counts = { ...stats.counts };
  let totalEvents = stats.events;
  let thinnedKeyframes = nativeSummary.thinnedKeyframes;
  let buffer = captured;
  if (nativeSummary.keyframes.length > 0) {
    const truncatedAt =
      stats.truncated && stats.truncated.reason !== "backpressure" ? stats.truncated.at : undefined;
    const merged = mergeJsonlWithKeyframes(captured, nativeSummary.keyframes, {
      maxBytes: caps.sizeCap,
      maxEvents: caps.eventCap,
      baseEvents: stats.events,
      truncatedAt,
    });
    buffer = merged.buffer;
    if (merged.mergedKeyframes > 0) {
      counts["native/hierarchy"] = (counts["native/hierarchy"] ?? 0) + merged.mergedKeyframes;
      totalEvents += merged.mergedKeyframes;
    }
    thinnedKeyframes += merged.extraThinned;
  }
  return { buffer, stats: { ...stats, events: totalEvents, counts }, thinnedKeyframes };
}

/** Merge retained native keyframes from an on-disk closed JSONL log only when
 *  keyframes exist; otherwise returns without reading the file so browser
 *  recordings stream straight from disk. */
export async function mergeNativeFileIntoClosedLog(
  jsonlPath: string,
  stats: ReplayLogStats,
  nativeSummary: NativeReplayFinalizeResult | undefined,
  caps: { sizeCap?: number; eventCap?: number },
): Promise<{ buffer?: Buffer; stats: ReplayLogStats; thinnedKeyframes: number }> {
  if (!nativeSummary || nativeSummary.keyframes.length === 0) {
    return { stats, thinnedKeyframes: nativeSummary?.thinnedKeyframes ?? 0 };
  }
  return mergeNativeIntoClosedLog(await readFile(jsonlPath), stats, nativeSummary, caps);
}
