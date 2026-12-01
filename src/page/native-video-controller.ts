// Stateful per-session native video capture controller for `android-app`
// (segmented `adb shell screenrecord --time-limit 180` + `adb pull` + device
// cleanup) and `ios-app` Simulator (`xcrun simctl io <udid> recordVideo`).

import { randomBytes } from "node:crypto";
import type { NativeVideoProcess, NativeVideoSource } from "../engine/native-types.js";
import {
  fileSizeOrZero,
  formatByteCap,
  formatDurationCap,
  makeRemoteAndroidVideoPath,
  segmentPathFor,
  toRelativeArtifactPath,
} from "./native-video-paths.js";
import {
  NativeVideoRefusalError,
  type VideoRecorderState,
  type VideoSegmentInfo,
} from "./video-types.js";

/** Android `screenrecord` platform per-segment maximum duration (seconds). */
export const ANDROID_SEGMENT_TIME_LIMIT_SEC = 180;
/** Default maximum total recording duration across all segments (15 minutes). */
export const NATIVE_VIDEO_MAX_DURATION_MS = 15 * 60 * 1000;
/** Default maximum segment count per session. */
export const NATIVE_VIDEO_MAX_SEGMENTS = 10;
/** Default maximum cumulative byte budget across segments (250 MiB). */
export const NATIVE_VIDEO_MAX_TOTAL_BYTES = 250 * 1024 * 1024;
/** Default G5 foreground fence poll interval on physical Android devices (1 s). */
export const NATIVE_VIDEO_FG_POLL_MS = 1_000;
/** Default direct-file size cap poll interval on iOS Simulator (2 s). */
export const NATIVE_VIDEO_SIZE_POLL_MS = 2_000;

export interface NativeVideoSummary {
  segments: VideoSegmentInfo[];
  totalBytes: number;
  totalGapMs: number;
  truncated: boolean;
  truncatedCode?: string;
  truncatedReason?: string;
}

export interface NativeVideoControllerOptions {
  segmentTimeLimitSec?: number;
  maxDurationMs?: number;
  maxSegments?: number;
  maxTotalBytes?: number;
  foregroundPollMs?: number;
  sizePollMs?: number;
  now?: () => number;
  token?: string;
  state?: VideoRecorderState;
}

interface ActiveSegment {
  index: number;
  localPath: string;
  remotePath?: string;
  startedAt: number;
  proc: NativeVideoProcess;
  seq: number;
}

export function unsupportedVideoError(
  source: NativeVideoSource,
  engine?: string,
): NativeVideoRefusalError {
  const u = source.unsupported ?? {
    code: "native-video-unsupported",
    error: `native-video-unsupported: video recording is not supported on ${engine ? `"${engine}"` : "this target"}.`,
    hint: "Use `screenshot` for still captures.",
  };
  return new NativeVideoRefusalError(u.code, u.error, u.hint);
}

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
  private activeSegment: ActiveSegment | null = null;
  private pendingStart: Promise<void> | null = null;
  private pendingStop: Promise<NativeVideoSummary> | null = null;
  private rotating: Promise<void> | null = null;

  private readonly segments: VideoSegmentInfo[] = [];
  private totalBytes = 0;
  private lastEndedAt: number | null = null;
  private truncated = false;
  private truncatedCode?: string;
  private truncatedReason?: string;

  private durationTimer: ReturnType<typeof setTimeout> | null = null;
  private fgPollTimer: ReturnType<typeof setInterval> | null = null;
  private sizePollTimer: ReturnType<typeof setInterval> | null = null;
  private fgCheckInFlight = false;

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
    this.clearTimers();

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
    let totalGapMs = 0;
    for (const s of this.segments) totalGapMs += s.gapMs;
    return {
      segments: this.segments.map((s) => ({ ...s })),
      totalBytes: this.totalBytes,
      totalGapMs,
      truncated: this.truncated,
      ...(this.truncatedCode ? { truncatedCode: this.truncatedCode } : {}),
      ...(this.truncatedReason ? { truncatedReason: this.truncatedReason } : {}),
    };
  }

  private async verifyForegroundForSegment(index: number): Promise<boolean> {
    if (!this.source.checkForeground) return true;
    const fg = await this.source.checkForeground();
    if (this.disposed || this.stopping) return false;
    if (fg.allowed) return true;
    if (index === 0) {
      throw new NativeVideoRefusalError(
        fg.code,
        `${fg.code}: ${fg.reason}`,
        "Bring an allowlisted app to the foreground and retry.",
      );
    }
    this.stopAfterNaturalBoundary(fg.code, fg.reason);
    return false;
  }

  private async cleanupOrphan(proc: NativeVideoProcess, remotePath?: string): Promise<void> {
    await proc.stop().catch(() => undefined);
    if (remotePath && this.source.removeRemoteSegment) {
      await this.source.removeRemoteSegment(remotePath).catch(() => undefined);
    }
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
      await this.cleanupOrphan(proc, remotePath);
      return false;
    }

    if (this.activeSegment) {
      const prev = this.activeSegment;
      this.activeSegment = null;
      await this.cleanupOrphan(prev.proc, prev.remotePath);
    }

    const seg: ActiveSegment = {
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
    if (this.totalBytes >= this.maxTotalBytes) {
      return {
        code: "native-video-size-cap",
        reason: `recording reached the ${formatByteCap(this.maxTotalBytes)} total size cap.`,
      };
    }
    if (this.segments.length >= this.maxSegments) {
      return {
        code: "native-video-segment-cap",
        reason: `recording reached the ${this.maxSegments}-segment limit.`,
      };
    }
    if (this.now() - this.sessionStartedAt >= this.maxDurationMs) {
      return {
        code: "native-video-time-cap",
        reason: `recording reached the ${formatDurationCap(this.maxDurationMs)} duration cap.`,
      };
    }
    return null;
  }

  private onNaturalSegmentExit(seg: ActiveSegment, code: number | null, stderr: string): void {
    const p = this.handleSegmentBoundary(seg, code, stderr).finally(() => {
      if (this.rotating === p) this.rotating = null;
    });
    this.rotating = p;
  }

  private async handleSegmentBoundary(
    seg: ActiveSegment,
    code: number | null,
    stderr: string,
  ): Promise<void> {
    if (this.activeSegment !== seg) return;
    this.activeSegment = null;
    const endedAt = this.now();
    const crashed = code !== null && code !== 0;

    if (crashed) {
      const detail = stderr ? `: ${stderr}` : ` (exit ${code})`;
      this.recordTruncation(
        "native-video-recorder-exited",
        `native video recorder exited unexpectedly${detail}.`,
      );
    }

    await this.finalizeSegment(seg, endedAt, crashed);
    if (this.disposed || this.stopping) return;

    if (crashed) {
      this.stopAfterNaturalBoundary(
        "native-video-recorder-exited",
        this.truncatedReason ?? "native video recorder exited unexpectedly.",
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
        const msg = err instanceof Error ? err.message : String(err);
        const errCode =
          err instanceof NativeVideoRefusalError ? err.code : "native-video-segment-start-failed";
        this.stopAfterNaturalBoundary(errCode, msg);
      }
      return;
    }

    this.disposed = true;
    this.stopping = true;
    this.finalized = true;
    this.clearTimers();
    this.syncState();
  }

  private async finalizeSegment(
    seg: ActiveSegment,
    endedAt: number,
    markTruncated: boolean,
  ): Promise<void> {
    if (this.source.kind === "segmented-pull" && seg.remotePath) {
      try {
        if (this.source.pullSegment) await this.source.pullSegment(seg.remotePath, seg.localPath);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.recordTruncation("native-video-pull-failed", `failed to pull segment: ${msg}`);
      } finally {
        if (this.source.removeRemoteSegment) {
          await this.source.removeRemoteSegment(seg.remotePath).catch(() => undefined);
        }
      }
    }

    const bytes = fileSizeOrZero(seg.localPath);
    const gapMs = this.lastEndedAt === null ? 0 : Math.max(0, seg.startedAt - this.lastEndedAt);
    this.lastEndedAt = endedAt;
    this.totalBytes += bytes;

    const isTruncated = markTruncated || this.truncated;
    this.segments.push({
      index: seg.index,
      path: seg.localPath,
      relativePath: toRelativeArtifactPath(this.cfg.workspaceRoot, seg.localPath),
      bytes,
      codec: this.source.codec,
      startedAt: seg.startedAt,
      endedAt,
      gapMs,
      ...(isTruncated
        ? {
            truncated: true,
            ...(this.truncatedCode ? { truncatedCode: this.truncatedCode } : {}),
            ...(this.truncatedReason ? { truncatedReason: this.truncatedReason } : {}),
          }
        : {}),
    });
    this.syncState();
  }

  private stopAfterNaturalBoundary(code: string, reason: string): void {
    this.recordTruncation(code, reason);
    this.disposed = true;
    this.stopping = true;
    this.finalized = true;
    this.clearTimers();
    const last = this.segments.at(-1);
    if (last && !last.truncated) {
      last.truncated = true;
      last.truncatedCode = this.truncatedCode;
      last.truncatedReason = this.truncatedReason;
    }
    this.syncState();
  }

  private recordTruncation(code: string, reason: string): void {
    if (this.truncated) return;
    this.truncated = true;
    this.truncatedCode = code;
    this.truncatedReason = reason;
  }

  private armWatchers(): void {
    this.clearTimers();
    this.durationTimer = setTimeout(() => {
      this.durationTimer = null;
      if (this.disposed || this.stopping) return;
      void this.stop({
        code: "native-video-time-cap",
        reason: `recording reached the ${formatDurationCap(this.maxDurationMs)} duration cap.`,
      });
    }, this.maxDurationMs);
    this.durationTimer.unref();

    if (this.source.checkForeground) this.armForegroundPoll(this.source.checkForeground);
    if (this.source.kind === "direct-file") this.armDirectSizePoll();
  }

  private armForegroundPoll(checkFg: NonNullable<NativeVideoSource["checkForeground"]>): void {
    this.fgPollTimer = setInterval(() => {
      if (this.disposed || this.stopping || this.fgCheckInFlight) return;
      this.fgCheckInFlight = true;
      void checkFg()
        .then((res) => {
          if (!res.allowed && !this.disposed && !this.stopping) {
            void this.stop({ code: res.code, reason: res.reason });
          }
        })
        .catch(() => {
          if (!this.disposed && !this.stopping) {
            void this.stop({
              code: "android-device-foreground-not-allowed",
              reason: "could not verify foreground app on the physical device; recording stopped.",
            });
          }
        })
        .finally(() => {
          this.fgCheckInFlight = false;
        });
    }, this.foregroundPollMs);
    this.fgPollTimer.unref();
  }

  private armDirectSizePoll(): void {
    this.sizePollTimer = setInterval(() => {
      if (this.disposed || this.stopping || !this.activeSegment) return;
      if (fileSizeOrZero(this.activeSegment.localPath) >= this.maxTotalBytes) {
        void this.stop({
          code: "native-video-size-cap",
          reason: `recording reached the ${formatByteCap(this.maxTotalBytes)} total size cap.`,
        });
      }
    }, this.sizePollMs);
    this.sizePollTimer.unref();
  }

  private clearTimers(): void {
    if (this.durationTimer) clearTimeout(this.durationTimer);
    if (this.fgPollTimer) clearInterval(this.fgPollTimer);
    if (this.sizePollTimer) clearInterval(this.sizePollTimer);
    this.durationTimer = null;
    this.fgPollTimer = null;
    this.sizePollTimer = null;
  }

  private syncState(): void {
    const s = this.state;
    if (!s) return;
    s.segments = this.segments.map((seg) => ({ ...seg }));
    if (this.segments[0]?.path) {
      s.targetPath = this.segments[0].path;
      s.relativePath = this.segments[0].relativePath;
    }
    s.finalized = this.finalized;
    s.pendingFinalize = false;
    if (this.truncated) {
      s.truncated = true;
      s.truncatedCode = this.truncatedCode;
      s.truncatedReason = this.truncatedReason;
    }
  }
}
