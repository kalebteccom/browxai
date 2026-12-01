// Pure workspace-path and formatting helpers for native video capture.
// Split out of `native-video.ts` to keep path resolution separate from the
// recording lifecycle state machine.

import { existsSync, mkdirSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { resolveWorkspaceWritePath } from "../session/storage.js";
import { NativeVideoRefusalError } from "./video-types.js";

/** Default serial-free filename for an auto-named native recording (`.mp4`). */
export function defaultNativeVideoFilename(sessionId: string, now: Date = new Date()): string {
  const iso = now.toISOString().replace(/[:.]/g, "-");
  const safeId = sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
  return `${safeId}-${iso}.mp4`;
}

/** Resolve and validate the base workspace-rooted `.mp4`/`.mov` path for a
 *  native recording. Rejects workspace escapes and `.webm` (native recorders
 *  emit H.264 MP4 with no ffmpeg transcode). */
export function resolveNativeVideoBasePath(
  workspaceRoot: string,
  sessionId: string,
  userPath: string | undefined,
  tool: string,
): string {
  if (userPath !== undefined && extname(userPath).toLowerCase() === ".webm") {
    throw new NativeVideoRefusalError(
      "native-video-format-unsupported",
      "native-video-format-unsupported: native screen recording emits H.264 MP4 (browxai " +
        "bundles no ffmpeg to transcode to .webm); pass a .mp4 or .mov path, or omit path.",
      'Pass `recordVideo: { path: "videos/run.mp4" }` or omit `path` for the default `.mp4`.',
    );
  }
  const rel = userPath ?? `videos/${defaultNativeVideoFilename(sessionId)}`;
  const resolved = resolveWorkspaceWritePath(workspaceRoot, rel, tool);
  const parent = dirname(resolved);
  if (parent && parent !== resolved && !existsSync(parent)) {
    mkdirSync(parent, { recursive: true });
  }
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
