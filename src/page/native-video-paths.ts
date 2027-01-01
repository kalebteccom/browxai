// Pure workspace-path and formatting helpers for native video capture.
// Split out of `native-video.ts` to keep path resolution separate from the
// recording lifecycle state machine.

import { existsSync, rmSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import type { NativeVideoSource } from "../engine/native-types.js";
import { resolveWorkspaceWritePath } from "../session/storage.js";
import { ensurePrivateParent } from "../util/private-write.js";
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

export function unlinkLocalQuiet(localPath: string): void {
  try {
    rmSync(localPath, { force: true });
  } catch {
    /* best-effort cleanup */
  }
}

export function checkVideoCaps(cur: {
  totalBytes: number;
  maxTotalBytes: number;
  segmentCount: number;
  maxSegments: number;
  elapsedMs: number;
  maxDurationMs: number;
}): { code: string; reason: string } | null {
  if (cur.totalBytes >= cur.maxTotalBytes) {
    return {
      code: "native-video-size-cap",
      reason: `recording reached the ${formatByteCap(cur.maxTotalBytes)} total size cap.`,
    };
  }
  if (cur.segmentCount >= cur.maxSegments) {
    return {
      code: "native-video-segment-cap",
      reason: `recording reached the ${cur.maxSegments}-segment limit.`,
    };
  }
  if (cur.elapsedMs >= cur.maxDurationMs) {
    return {
      code: "native-video-time-cap",
      reason: `recording reached the ${formatDurationCap(cur.maxDurationMs)} duration cap.`,
    };
  }
  return null;
}

/** Extensions accepted for explicit native `recordVideo.path` values. */
const ALLOWED_NATIVE_VIDEO_EXTS: ReadonlySet<string> = new Set([".mp4", ".mov"]);

/** Default serial-free filename for an auto-named native recording (`.mp4`). */
export function defaultNativeVideoFilename(sessionId: string, now: Date = new Date()): string {
  const iso = now.toISOString().replace(/[:.]/g, "-");
  const safeId = sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
  return `${safeId}-${iso}.mp4`;
}

/** Resolve and validate the base workspace-rooted `.mp4`/`.mov` path for a
 *  native recording. Rejects workspace escapes and any extension outside
 *  `.mp4`/`.mov` (including extensionless paths) because native recorders emit
 *  H.264 MP4 with no ffmpeg transcode. */
export function resolveNativeVideoBasePath(
  workspaceRoot: string,
  sessionId: string,
  userPath: string | undefined,
  tool: string,
): string {
  if (userPath !== undefined) {
    const ext = extname(userPath).toLowerCase();
    if (!ALLOWED_NATIVE_VIDEO_EXTS.has(ext)) {
      throw new NativeVideoRefusalError(
        "native-video-format-unsupported",
        "native-video-format-unsupported: native screen recording emits H.264 MP4 (browxai " +
          "bundles no ffmpeg to transcode); pass a .mp4 or .mov path, or omit path.",
        'Pass `recordVideo: { path: "videos/run.mp4" }` or omit `path` for the default `.mp4`.',
      );
    }
  }
  const rel = userPath ?? `videos/${defaultNativeVideoFilename(sessionId)}`;
  const resolved = resolveWorkspaceWritePath(workspaceRoot, rel, tool);
  // `resolved` is BROWX_WORKSPACE-derived by construction via
  // `resolveWorkspaceWritePath`; `dirname(resolved)` stays inside the
  // workspace root and never touches cwd.
  const parent = dirname(resolved);
  if (parent && parent !== resolved) ensurePrivateParent(parent);
  return resolved;
}

/** Deterministic workspace-rooted path for segment `index` (0 -> `basePath`,
 *  1+ -> `<stem>-seg001.mp4`, etc.). Never embeds a device serial. */
export function segmentPathFor(
  workspaceRoot: string,
  basePath: string,
  index: number,
  tool = "open_session",
): string {
  if (index === 0) return resolveWorkspaceWritePath(workspaceRoot, basePath, tool);
  const dir = dirname(basePath);
  const ext = extname(basePath) || ".mp4";
  const stem = basename(basePath, extname(basePath));
  const candidate = join(dir, `${stem}-seg${String(index).padStart(3, "0")}${ext}`);
  return resolveWorkspaceWritePath(workspaceRoot, candidate, tool);
}

/** Portable forward-slashed workspace-relative path for an artifact. */
export function toRelativeArtifactPath(workspaceRoot: string, absPath: string): string {
  return relative(workspaceRoot, absPath).split(sep).join("/");
}

/** Device-side temporary segment path under `/data/local/tmp/`, guaranteed to
 *  match `isManagedRemoteVideoPath` and never containing a serial or session id. */
export function makeRemoteAndroidVideoPath(token: string, index: number): string {
  const safeToken = token.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24) || "rec";
  return `/data/local/tmp/browx-rec-${safeToken}-${String(index).padStart(3, "0")}.mp4`;
}

export function formatByteCap(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MiB` : `${bytes} bytes`;
}

export function formatDurationCap(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`;
}

export function fileSizeOrZero(path: string): number {
  try {
    return existsSync(path) ? statSync(path).size : 0;
  } catch {
    return 0;
  }
}

export function buildVideoSegmentInfo(params: {
  index: number;
  workspaceRoot: string;
  localPath: string;
  codec: string;
  startedAt: number;
  endedAt: number;
  gapMs: number;
  truncated: boolean;
  truncatedCode?: string;
  truncatedReason?: string;
}): VideoSegmentInfo {
  return {
    index: params.index,
    relativePath: toRelativeArtifactPath(params.workspaceRoot, params.localPath),
    bytes: fileSizeOrZero(params.localPath),
    codec: params.codec,
    startedAt: params.startedAt,
    endedAt: params.endedAt,
    gapMs: params.gapMs,
    ...(params.truncated
      ? {
          truncated: true,
          ...(params.truncatedCode ? { truncatedCode: params.truncatedCode } : {}),
          ...(params.truncatedReason ? { truncatedReason: params.truncatedReason } : {}),
        }
      : {}),
  };
}

export function notifySegmentListeners(
  listeners: ReadonlySet<(seg: VideoSegmentInfo) => void>,
  info: VideoSegmentInfo,
): void {
  for (const listener of listeners) {
    try {
      listener({ ...info });
    } catch {
      /* best-effort segment listener */
    }
  }
}

export function syncVideoRecorderState(
  state: VideoRecorderState | undefined,
  snap: {
    segments: readonly VideoSegmentInfo[];
    finalized: boolean;
    truncated: boolean;
    truncatedCode?: string;
    truncatedReason?: string;
  },
): void {
  if (!state) return;
  state.segments = snap.segments.map((seg) => ({ ...seg }));
  if (snap.segments[0]?.relativePath) {
    state.relativePath = snap.segments[0].relativePath;
  }
  state.finalized = snap.finalized;
  state.pendingFinalize = false;
  if (snap.truncated) {
    state.truncated = true;
    state.truncatedCode = snap.truncatedCode;
    state.truncatedReason = snap.truncatedReason;
  }
}
