// Cohesive foreground-fence, remote-pull, timer-watcher, and summary helpers
// for `NativeVideoController`. Kept in a sibling leaf so the controller stays
// focused on lifecycle orchestration with headroom under the file budget.

import type { NativeVideoProcess, NativeVideoSource } from "../engine/native-types.js";
import { resolveWorkspaceWritePath } from "../session/storage.js";
import {
  fileSizeOrZero,
  formatByteCap,
  formatDurationCap,
  unlinkLocalQuiet,
  type NativeVideoSummary,
} from "./native-video-paths.js";
import { NativeVideoRefusalError, type VideoSegmentInfo } from "./video-types.js";

export interface ActiveVideoSegment {
  index: number;
  localPath: string;
  remotePath?: string;
  startedAt: number;
  proc: NativeVideoProcess;
  seq: number;
}

export interface NativeVideoTimerHandles {
  durationTimer: ReturnType<typeof setTimeout> | null;
  fgPollTimer: ReturnType<typeof setInterval> | null;
  sizePollTimer: ReturnType<typeof setInterval> | null;
  fgCheckInFlight: boolean;
}

export interface NativeVideoWatcherParams {
  timers: NativeVideoTimerHandles;
  source: NativeVideoSource;
  maxDurationMs: number;
  maxTotalBytes: number;
  foregroundPollMs: number;
  sizePollMs: number;
  isStopped: () => boolean;
  getActiveLocalPath: () => string | null;
  onStop: (truncate: { code: string; reason: string }) => void;
}

export function createNativeVideoTimers(): NativeVideoTimerHandles {
  return {
    durationTimer: null,
    fgPollTimer: null,
    sizePollTimer: null,
    fgCheckInFlight: false,
  };
}

export function clearNativeVideoTimers(timers: NativeVideoTimerHandles): void {
  if (timers.durationTimer) clearTimeout(timers.durationTimer);
  if (timers.fgPollTimer) clearInterval(timers.fgPollTimer);
  if (timers.sizePollTimer) clearInterval(timers.sizePollTimer);
  timers.durationTimer = null;
  timers.fgPollTimer = null;
  timers.sizePollTimer = null;
}

function armForegroundPollTimer(
  params: NativeVideoWatcherParams,
  checkFg: NonNullable<NativeVideoSource["checkForeground"]>,
): void {
  const { timers } = params;
  timers.fgPollTimer = setInterval(() => {
    if (params.isStopped() || timers.fgCheckInFlight) return;
    timers.fgCheckInFlight = true;
    void checkFg()
      .then((res) => {
        if (!res.allowed && !params.isStopped()) {
          params.onStop({ code: res.code, reason: res.reason });
        }
      })
      .catch(() => {
        if (!params.isStopped()) {
          params.onStop({
            code: "android-device-foreground-not-allowed",
            reason: "could not verify foreground app on the physical device; recording stopped.",
          });
        }
      })
      .finally(() => {
        timers.fgCheckInFlight = false;
      });
  }, params.foregroundPollMs);
  timers.fgPollTimer.unref();
}

function armDirectSizePollTimer(params: NativeVideoWatcherParams): void {
  params.timers.sizePollTimer = setInterval(() => {
    const localPath = params.getActiveLocalPath();
    if (params.isStopped() || !localPath) return;
    if (fileSizeOrZero(localPath) >= params.maxTotalBytes) {
      params.onStop({
        code: "native-video-size-cap",
        reason: `recording reached the ${formatByteCap(params.maxTotalBytes)} total size cap.`,
      });
    }
  }, params.sizePollMs);
  params.timers.sizePollTimer.unref();
}

export function armNativeVideoWatchers(params: NativeVideoWatcherParams): void {
  clearNativeVideoTimers(params.timers);
  params.timers.durationTimer = setTimeout(() => {
    params.timers.durationTimer = null;
    if (params.isStopped()) return;
    params.onStop({
      code: "native-video-time-cap",
      reason: `recording reached the ${formatDurationCap(params.maxDurationMs)} duration cap.`,
    });
  }, params.maxDurationMs);
  params.timers.durationTimer.unref();

  if (params.source.checkForeground) {
    armForegroundPollTimer(params, params.source.checkForeground);
  }
  if (params.source.kind === "direct-file") {
    armDirectSizePollTimer(params);
  }
}

export async function cleanupOrphanVideoProcess(
  source: NativeVideoSource,
  proc: NativeVideoProcess,
  remotePath?: string,
): Promise<void> {
  await proc.stop().catch(() => undefined);
  if (remotePath && source.removeRemoteSegment) {
    await source.removeRemoteSegment(remotePath).catch(() => undefined);
  }
}

export async function checkForegroundForSegmentStart(
  source: NativeVideoSource,
  index: number,
  isStopped: () => boolean,
): Promise<
  { kind: "allow" } | { kind: "stopped" } | { kind: "stop-boundary"; code: string; reason: string }
> {
  if (!source.checkForeground) return { kind: "allow" };
  const fg = await source.checkForeground();
  if (isStopped()) return { kind: "stopped" };
  if (fg.allowed) return { kind: "allow" };
  if (index === 0) {
    throw new NativeVideoRefusalError(
      fg.code,
      `${fg.code}: ${fg.reason}`,
      "Bring an allowlisted app to the foreground and retry.",
    );
  }
  return { kind: "stop-boundary", code: fg.code, reason: fg.reason };
}

/** Re-verify the physical Android G5 foreground fence before pulling a stopped
 *  segment. Reports `breached: true` when the segment is tainted and must be
 *  discarded instead of pulled into `$BROWX_WORKSPACE`. */
async function checkForegroundBreachedBeforePull(
  source: NativeVideoSource,
  currentTruncatedCode: string | undefined,
): Promise<{ breached: false } | { breached: true; truncate?: { code: string; reason: string } }> {
  if (currentTruncatedCode === "android-device-foreground-not-allowed") {
    return { breached: true };
  }
  if (!source.checkForeground) return { breached: false };
  try {
    const fg = await source.checkForeground();
    if (!fg.allowed) {
      return { breached: true, truncate: { code: fg.code, reason: fg.reason } };
    }
    return { breached: false };
  } catch {
    return {
      breached: true,
      truncate: {
        code: "android-device-foreground-not-allowed",
        reason: "could not verify foreground app on the physical device; segment discarded.",
      },
    };
  }
}

export async function pullOrDiscardNativeSegment(params: {
  source: NativeVideoSource;
  workspaceRoot: string;
  seg: ActiveVideoSegment;
  currentTruncatedCode: string | undefined;
  onTruncate: (code: string, reason: string) => void;
}): Promise<boolean> {
  const { source, workspaceRoot, seg, currentTruncatedCode, onTruncate } = params;
  if (source.kind !== "segmented-pull" || !seg.remotePath) return true;
  try {
    const check = await checkForegroundBreachedBeforePull(source, currentTruncatedCode);
    if (check.breached) {
      if (check.truncate) onTruncate(check.truncate.code, check.truncate.reason);
      unlinkLocalQuiet(seg.localPath);
      return false;
    }
    const safeLocal = resolveWorkspaceWritePath(workspaceRoot, seg.localPath, "stop_video");
    if (source.pullSegment) await source.pullSegment(seg.remotePath, safeLocal);
    return true;
  } catch (err) {
    unlinkLocalQuiet(seg.localPath);
    const msg = err instanceof Error ? err.message : String(err);
    onTruncate("native-video-pull-failed", `failed to pull segment: ${msg}`);
    return false;
  } finally {
    if (source.removeRemoteSegment) {
      await source.removeRemoteSegment(seg.remotePath).catch(() => undefined);
    }
  }
}

export function buildNativeVideoSummary(state: {
  segments: readonly VideoSegmentInfo[];
  totalBytes: number;
  truncated: boolean;
  truncatedCode?: string;
  truncatedReason?: string;
}): NativeVideoSummary {
  let totalGapMs = 0;
  for (const s of state.segments) totalGapMs += s.gapMs;
  return {
    segments: state.segments.map((s) => ({ ...s })),
    totalBytes: state.totalBytes,
    totalGapMs,
    truncated: state.truncated,
    ...(state.truncatedCode ? { truncatedCode: state.truncatedCode } : {}),
    ...(state.truncatedReason ? { truncatedReason: state.truncatedReason } : {}),
  };
}

export function formatRecorderCrashTruncation(
  code: number | null,
  stderr: string,
): { code: string; reason: string } {
  const detail = stderr ? `: ${stderr}` : ` (exit ${String(code)})`;
  return {
    code: "native-video-recorder-exited",
    reason: `native video recorder exited unexpectedly${detail}.`,
  };
}

export function formatSegmentStartError(err: unknown): { code: string; reason: string } {
  return {
    code: err instanceof NativeVideoRefusalError ? err.code : "native-video-segment-start-failed",
    reason: err instanceof Error ? err.message : String(err),
  };
}

export function markLastSegmentTruncated(
  segments: VideoSegmentInfo[],
  truncatedCode: string | undefined,
  truncatedReason: string | undefined,
): void {
  const last = segments.at(-1);
  if (last && !last.truncated) {
    last.truncated = true;
    last.truncatedCode = truncatedCode;
    last.truncatedReason = truncatedReason;
  }
}
