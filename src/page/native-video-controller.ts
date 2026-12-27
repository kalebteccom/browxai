// Stateful per-session native video capture controller for `android-app`
// (segmented `adb shell screenrecord --time-limit 180` + `adb pull` + device
// cleanup) and `ios-app` Simulator (`xcrun simctl io <udid> recordVideo`).

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import type { NativeVideoSource } from "../engine/native-types.js";
import {
  armNativeVideoWatchers,
  buildNativeVideoSummary,
  checkForegroundForSegmentStart,
  cleanupOrphanVideoProcess,
  clearNativeVideoTimers,
  createNativeVideoTimers,
  formatRecorderCrashTruncation,
  formatSegmentStartError,
  markLastSegmentTruncated,
  pullOrDiscardNativeSegment,
  type ActiveVideoSegment,
} from "./native-video-helpers.js";
import {
  NATIVE_VIDEO_FG_POLL_MS,
  NATIVE_VIDEO_MAX_DURATION_MS,
  NATIVE_VIDEO_MAX_SEGMENTS,
  NATIVE_VIDEO_MAX_TOTAL_BYTES,
  NATIVE_VIDEO_SIZE_POLL_MS,
  buildVideoSegmentInfo,
  checkVideoCaps,
  makeRemoteAndroidVideoPath,
  notifySegmentListeners,
  segmentPathFor,
  syncVideoRecorderState,
  unsupportedVideoError,
  type NativeVideoControllerOptions,
  type NativeVideoSummary,
} from "./native-video-paths.js";
import type { VideoRecorderState, VideoSegmentInfo } from "./video-types.js";

export class NativeVideoController {
  private readonly segmentTimeLimitSec: number | undefined;
  private readonly maxDurationMs: number;
  private readonly maxSegments: number;
  private readonly maxTotalBytes: number;
  private readonly foregroundPollMs: number;
  private readonly sizePollMs: number;
  private readonly now: () => number;
  private readonly token: string;
  private state: VideoRecorderState | undefined;

  private disposed = false;
  private stopping = false;
  private finalized = false;
  private startSeq = 0;
  private sessionStartedAt = 0;
  private activeSegment: ActiveVideoSegment | null = null;
  private pendingStart: Promise<void> | null = null;
  private pendingStop: Promise<NativeVideoSummary> | null = null;
  private rotating: Promise<void> | null = null;

  private readonly segments: VideoSegmentInfo[] = [];
  private totalBytes = 0;
  private lastEndedAt: number | null = null;
  private truncated = false;
  private truncatedCode?: string;
  private truncatedReason?: string;

  private readonly timers = createNativeVideoTimers();
  private readonly segmentListeners = new Set<(seg: VideoSegmentInfo) => void>();

  constructor(
    private readonly source: NativeVideoSource,
    private readonly cfg: {
      workspaceRoot: string;
      basePath: string;
      size?: { width: number; height: number };
    },
    opts: NativeVideoControllerOptions = {},
  ) {
    this.segmentTimeLimitSec = opts.segmentTimeLimitSec ?? source.segmentTimeLimitSec;
    this.maxDurationMs = opts.maxDurationMs ?? NATIVE_VIDEO_MAX_DURATION_MS;
    this.maxSegments = opts.maxSegments ?? NATIVE_VIDEO_MAX_SEGMENTS;
    this.maxTotalBytes = opts.maxTotalBytes ?? NATIVE_VIDEO_MAX_TOTAL_BYTES;
    this.foregroundPollMs = opts.foregroundPollMs ?? NATIVE_VIDEO_FG_POLL_MS;
    this.sizePollMs = opts.sizePollMs ?? NATIVE_VIDEO_SIZE_POLL_MS;
    this.now = opts.now ?? (() => Date.now());
    this.token = opts.token ?? randomBytes(6).toString("hex");
    this.state = opts.state;
  }

  attachState(state: VideoRecorderState): void {
    this.state = state;
    this.syncState();
  }

  onSegment(listener: (seg: VideoSegmentInfo) => void): () => void {
    this.segmentListeners.add(listener);
    return () => {
      this.segmentListeners.delete(listener);
    };
  }

  /** Start segment 0 and arm duration, foreground-fence, and size-cap guards. */
  start(): Promise<void> {
    if (this.source.kind === "unsupported") {
      return Promise.reject(unsupportedVideoError(this.source));
    }
    if (this.disposed || this.stopping) {
      return Promise.reject(
        new Error("native-video-closed: session closed before video recording started."),
      );
    }
    if (this.pendingStart) return this.pendingStart;
    this.sessionStartedAt = this.now();
    const p = this.startSegment(0)
      .then((started) => {
        if (started && !this.disposed && !this.stopping) this.armWatchers();
      })
      .finally(() => {
        if (this.pendingStart === p) this.pendingStart = null;
      });
    this.pendingStart = p;
    return p;
  }

  /** Stop recording, finalize/pull the active segment, remove remote temp files,
   *  and return the ordered segment summary. Coalesced and idempotent. */
  stop(truncate?: { code: string; reason: string }): Promise<NativeVideoSummary> {
    if (truncate) this.recordTruncation(truncate.code, truncate.reason);
    if (this.pendingStop) return this.pendingStop;
    this.stopping = true;
    this.disposed = true;
    this.startSeq += 1;
    clearNativeVideoTimers(this.timers);

    const p = (async (): Promise<NativeVideoSummary> => {
      if (this.pendingStart) await this.pendingStart.catch(() => undefined);
      if (this.rotating) await this.rotating.catch(() => undefined);
      const seg = this.activeSegment;
      this.activeSegment = null;
      if (seg) {
        await seg.proc.stop().catch(() => undefined);
        await this.finalizeSegment(seg, this.now(), this.truncated);
      }
      this.finalized = true;
      this.syncState();
      return this.summary();
    })();
    this.pendingStop = p;
    return p;
  }

  async waitIfStopping(): Promise<NativeVideoSummary | null> {
    return this.pendingStop ? this.pendingStop : null;
  }

  summary(): NativeVideoSummary {
    return buildNativeVideoSummary({
      segments: this.segments,
      totalBytes: this.totalBytes,
      truncated: this.truncated,
      ...(this.truncatedCode ? { truncatedCode: this.truncatedCode } : {}),
      ...(this.truncatedReason ? { truncatedReason: this.truncatedReason } : {}),
    });
  }

  private async verifyForegroundForSegment(index: number): Promise<boolean> {
    const verdict = await checkForegroundForSegmentStart(
      this.source,
      index,
      () => this.disposed || this.stopping,
    );
    if (verdict.kind === "allow") return true;
    if (verdict.kind === "stop-boundary") {
      this.stopAfterNaturalBoundary(verdict.code, verdict.reason);
    }
    return false;
  }

  private async startSegment(index: number): Promise<boolean> {
    if (this.disposed || this.stopping) return false;
    if (!this.source.startSegment) throw unsupportedVideoError(this.source);
    if (!(await this.verifyForegroundForSegment(index))) return false;

    const localPath = segmentPathFor(this.cfg.workspaceRoot, this.cfg.basePath, index);
    const remotePath =
      this.source.kind === "segmented-pull"
        ? makeRemoteAndroidVideoPath(this.token, index)
        : undefined;
    const mySeq = ++this.startSeq;
    const startedAt = this.now();

    const proc = await this.source.startSegment({
      localPath,
      ...(remotePath ? { remotePath } : {}),
      ...(this.segmentTimeLimitSec !== undefined ? { timeLimitSec: this.segmentTimeLimitSec } : {}),
      ...(this.cfg.size ? { size: this.cfg.size } : {}),
    });

    if (this.disposed || this.stopping || mySeq !== this.startSeq) {
      await cleanupOrphanVideoProcess(this.source, proc, remotePath);
      return false;
    }

    if (this.activeSegment) {
      const prev = this.activeSegment;
      this.activeSegment = null;
      await cleanupOrphanVideoProcess(this.source, prev.proc, prev.remotePath);
    }

    const seg: ActiveVideoSegment = {
      index,
      localPath,
      ...(remotePath ? { remotePath } : {}),
      startedAt,
      proc,
      seq: mySeq,
    };
    this.activeSegment = seg;
    void proc.exited.then((exit) => {
      if (!this.disposed && !this.stopping && this.activeSegment?.seq === mySeq) {
        this.onNaturalSegmentExit(seg, exit.code, exit.stderr);
      }
    });
    return true;
  }

  private capExceeded(): { code: string; reason: string } | null {
    return checkVideoCaps({
      totalBytes: this.totalBytes,
      maxTotalBytes: this.maxTotalBytes,
      segmentCount: this.segments.length,
      maxSegments: this.maxSegments,
      elapsedMs: this.now() - this.sessionStartedAt,
      maxDurationMs: this.maxDurationMs,
    });
  }

  private onNaturalSegmentExit(seg: ActiveVideoSegment, code: number | null, stderr: string): void {
    const p = this.handleSegmentBoundary(seg, code, stderr).finally(() => {
      if (this.rotating === p) this.rotating = null;
    });
    this.rotating = p;
  }

  private async handleSegmentBoundary(
    seg: ActiveVideoSegment,
    code: number | null,
    stderr: string,
  ): Promise<void> {
    if (this.activeSegment !== seg) return;
    this.activeSegment = null;
    const endedAt = this.now();
    const crashed = code !== null && code !== 0;

    if (crashed) {
      const crash = formatRecorderCrashTruncation(code, stderr);
      this.recordTruncation(crash.code, crash.reason);
    }

    await this.finalizeSegment(seg, endedAt, crashed);
    if (this.disposed || this.stopping) return;

    if (this.truncated) {
      this.stopAfterNaturalBoundary(
        this.truncatedCode ?? "native-video-recorder-exited",
        this.truncatedReason ?? "native video recording stopped early.",
      );
      return;
    }

    const cap = this.capExceeded();
    if (cap) {
      this.stopAfterNaturalBoundary(cap.code, cap.reason);
      return;
    }

    if (this.source.kind === "segmented-pull") {
      try {
        await this.startSegment(seg.index + 1);
      } catch (err) {
        const failure = formatSegmentStartError(err);
        this.stopAfterNaturalBoundary(failure.code, failure.reason);
      }
      return;
    }

    this.disposed = true;
    this.stopping = true;
    this.finalized = true;
    clearNativeVideoTimers(this.timers);
    this.syncState();
  }

  private async finalizeSegment(
    seg: ActiveVideoSegment,
    endedAt: number,
    markTruncated: boolean,
  ): Promise<void> {
    const kept = await pullOrDiscardNativeSegment({
      source: this.source,
      workspaceRoot: this.cfg.workspaceRoot,
      seg,
      currentTruncatedCode: this.truncatedCode,
      onTruncate: (code, reason) => this.recordTruncation(code, reason),
    });
    if (!kept || !existsSync(seg.localPath)) {
      if (kept && !existsSync(seg.localPath)) {
        this.recordTruncation(
          "native-video-missing-output",
          "native video recorder exited without writing a segment file to disk.",
        );
      }
      this.syncState();
      return;
    }

    const gapMs = this.lastEndedAt === null ? 0 : Math.max(0, seg.startedAt - this.lastEndedAt);
    this.lastEndedAt = endedAt;
    const info = buildVideoSegmentInfo({
      index: seg.index,
      workspaceRoot: this.cfg.workspaceRoot,
      localPath: seg.localPath,
      codec: this.source.codec,
      startedAt: seg.startedAt,
      endedAt,
      gapMs,
      truncated: markTruncated || this.truncated,
      truncatedCode: this.truncatedCode,
      truncatedReason: this.truncatedReason,
    });
    this.totalBytes += info.bytes;
    this.segments.push(info);
    this.syncState();
    notifySegmentListeners(this.segmentListeners, info);
  }

  private stopAfterNaturalBoundary(code: string, reason: string): void {
    this.recordTruncation(code, reason);
    this.disposed = true;
    this.stopping = true;
    this.finalized = true;
    clearNativeVideoTimers(this.timers);
    markLastSegmentTruncated(this.segments, this.truncatedCode, this.truncatedReason);
    this.syncState();
  }

  private recordTruncation(code: string, reason: string): void {
    if (this.truncated) return;
    this.truncated = true;
    this.truncatedCode = code;
    this.truncatedReason = reason;
  }

  private armWatchers(): void {
    armNativeVideoWatchers({
      timers: this.timers,
      source: this.source,
      maxDurationMs: this.maxDurationMs,
      maxTotalBytes: this.maxTotalBytes,
      foregroundPollMs: this.foregroundPollMs,
      sizePollMs: this.sizePollMs,
      isStopped: () => this.disposed || this.stopping,
      getActiveLocalPath: () => this.activeSegment?.localPath ?? null,
      onStop: (truncate) => {
        void this.stop(truncate);
      },
    });
  }

  private syncState(): void {
    syncVideoRecorderState(this.state, {
      segments: this.segments,
      finalized: this.finalized,
      truncated: this.truncated,
      truncatedCode: this.truncatedCode,
      truncatedReason: this.truncatedReason,
    });
  }
}
