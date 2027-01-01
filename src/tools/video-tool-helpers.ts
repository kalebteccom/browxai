// Response and lifecycle helpers for `stop_video` and `get_video` across
// browser (Playwright `.webm`) and native mobile (`android-app`, `ios-app`
// Simulator `.mp4`) sessions. Split out of `storage-artifact-har-video-tools.ts`
// to keep every tool module and handler under the file/function budgets.

import * as fs from "node:fs";
import { engineVideoUnsupported } from "../engine/registry.js";
import { stopNativeVideo, waitNativeVideoIfStopping } from "../page/native-video.js";
import { stopVideo, VIDEO_INLINE_CAP_BYTES } from "../page/video.js";
import type { VideoRecorderState, VideoSegmentInfo } from "../page/video-types.js";
import {
  DEFAULT_SESSION_ID,
  type SessionEntry,
  type SessionRegistry,
} from "../session/registry.js";
import { resolveWorkspaceReadPath } from "../util/workspace.js";
import type { EnvelopeHost, ToolResponse } from "./host.js";

type VideoTool = "stop_video" | "get_video";
type VideoEnvelope = Pick<EnvelopeHost, "okText" | "errText">;

/** Optional `video` summary field included on `open_session` results. */
export function buildOpenSessionVideoField(v: VideoRecorderState): Record<string, unknown> {
  if (!v.active || !v.targetPath) return {};
  const nativeMeta = v.native
    ? {
        native: true,
        codec: v.codec,
        segmented: Boolean(v.segmented),
        ...(v.segmentTimeLimitSec !== undefined
          ? { segmentTimeLimitSec: v.segmentTimeLimitSec }
          : {}),
      }
    : {};
  return {
    video: {
      path: v.targetPath,
      ...(v.relativePath ? { relativePath: v.relativePath } : {}),
      size: v.size,
      ...nativeMeta,
      finalizesOn: v.native ? ("stop_video" as const) : ("close_session" as const),
    },
  };
}

function truncationFields(video: VideoRecorderState): Record<string, unknown> {
  if (!video.truncated) return {};
  return {
    truncated: true,
    ...(video.truncatedCode ? { truncatedCode: video.truncatedCode } : {}),
    ...(video.truncatedReason ? { truncatedReason: video.truncatedReason } : {}),
  };
}

function segmentTotals(segments: readonly VideoSegmentInfo[]): {
  totalBytes: number;
  totalGapMs: number;
} {
  let totalBytes = 0;
  let totalGapMs = 0;
  for (const s of segments) {
    totalBytes += s.bytes;
    totalGapMs += s.gapMs;
  }
  return { totalBytes, totalGapMs };
}

function videoEngineRefusal(
  tool: VideoTool,
  e: SessionEntry,
  env: VideoEnvelope,
): ToolResponse | null {
  const nativeRec = e.session.native?.()?.videoRecorder;
  const r =
    engineVideoUnsupported(e.session.engine) ??
    (nativeRec?.kind === "unsupported" ? nativeRec.unsupported : undefined);
  return r ? env.okText({ ok: false, tool, code: r.code, error: r.error, hint: r.hint }) : null;
}

function browserVideoHint(inlineBase64: string | undefined, tooLarge: boolean | undefined): string {
  if (inlineBase64 !== undefined) {
    return "Video bytes inlined as base64 (under the 1 MiB inline cap). Decode and pipe to a .webm consumer.";
  }
  if (tooLarge) return "Video exceeds the 1 MiB inline cap. Read it off disk at `path`.";
  return 'Video on disk. Read it at `path`, or re-call with `format:"bytes"` for inline base64 (under-cap files only).';
}

function nativeVideoHint(
  codec: string,
  segmentCount: number,
  inlineBase64: string | undefined,
  tooLarge: boolean,
): string {
  if (segmentCount > 1) {
    return (
      `Segmented native capture produced ${segmentCount} ordered ${codec} files ` +
      "(no ffmpeg concatenation is performed). Read each segment in order from `segments[i].relativePath` under `$BROWX_WORKSPACE`."
    );
  }
  if (inlineBase64 !== undefined) {
    return `Native ${codec} video inlined as base64 (under the 1 MiB inline cap).`;
  }
  if (tooLarge) return "Video exceeds the 1 MiB inline cap. Read it off disk at `path`.";
  return 'Native video finalized on disk. Read it at `path` (or `segments`), or re-call with `format:"bytes"` for inline base64 when under 1 MiB.';
}

function truncatedEmptyHint(video: VideoRecorderState): string {
  return video.truncatedCode === "android-device-foreground-not-allowed"
    ? "Recording stopped because the foreground left the allowlisted app; the in-flight segment was discarded and never pulled into the workspace."
    : "Recording was truncated before any segment could be finalized on disk.";
}

function errVideo(env: VideoEnvelope, tool: VideoTool, msg: string): ToolResponse {
  return env.errText(tool, new Error(msg));
}

function noActiveSessionErr(env: VideoEnvelope, tool: VideoTool, sessionId: string): ToolResponse {
  const label =
    tool === "get_video" ? "no active session or recorded video for" : "no active session";
  return errVideo(
    env,
    tool,
    `${tool}: ${label} "${sessionId}". Recording can only be set up when the session opens: use \`open_session({recordVideo:{...}})\`.`,
  );
}

type FileReadNoFollow =
  | { exists: true; bytes: number; buffer?: Buffer; tooLargeToInline?: true }
  | { exists: false; refused?: "non-regular" };

const NON_REGULAR_ERRNOS = new Set(["ELOOP", "EISDIR", "ENXIO", "EOPNOTSUPP"]);
const mapOpenErr = (err: unknown): FileReadNoFollow => {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code !== undefined && NON_REGULAR_ERRNOS.has(code)
    ? { exists: false, refused: "non-regular" }
    : { exists: false };
};

function readFileNoFollow(
  absPath: string,
  format: "path" | "bytes",
  maxBytes: number,
): FileReadNoFollow {
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  if (noFollow === 0) {
    try {
      if (fs.lstatSync(absPath).isSymbolicLink()) return { exists: false, refused: "non-regular" };
    } catch (err) {
      return mapOpenErr(err);
    }
  }
  const flags = fs.constants.O_RDONLY | noFollow | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(absPath, flags);
  } catch (err) {
    return mapOpenErr(err);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { exists: false, refused: "non-regular" };
    if (format === "path") return { exists: true, bytes: st.size };
    if (st.size > maxBytes) return { exists: true, bytes: st.size, tooLargeToInline: true };
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const buf = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - total));
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return { exists: true, bytes: st.size, tooLargeToInline: true };
      chunks.push(buf.subarray(0, n));
    }
    const buffer = Buffer.concat(chunks);
    return { exists: true, bytes: buffer.length, buffer };
  } catch {
    return { exists: false };
  } finally {
    fs.closeSync(fd);
  }
}

/** Read a regular file up to `maxBytes` bytes via a single
 *  `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` descriptor so file-type and size checks
 *  bind directly to the opened inode. Returns `undefined` when missing,
 *  oversize, a symlink/non-regular file, or unreadable. */
export function readBoundedRegularFileNoFollow(
  absPath: string,
  maxBytes: number,
): Buffer | undefined {
  const r = readFileNoFollow(absPath, "bytes", maxBytes);
  return r.exists && !r.tooLargeToInline ? r.buffer : undefined;
}

function formatBrowserVideoGet(
  opts: {
    sessionId: string;
    targetPath: string;
    format: "path" | "bytes";
    workspaceRoot: string;
    closed: boolean;
  },
  env: VideoEnvelope,
): ToolResponse {
  // Re-validate workspace containment at read time to close symlink-swap TOCTOU.
  let safePath: string;
  try {
    safePath = resolveWorkspaceReadPath(opts.workspaceRoot, opts.targetPath, "get_video");
  } catch (err) {
    return env.errText("get_video", err);
  }
  const r = readFileNoFollow(safePath, opts.format, VIDEO_INLINE_CAP_BYTES);
  if (!r.exists) {
    const msg =
      r.refused === "non-regular"
        ? `get_video: refusing to read "${safePath}": it is not a regular file (or is a symlink).`
        : opts.closed
          ? `get_video: the .webm is not on disk at "${safePath}".`
          : `get_video: the .webm is not yet on disk at "${safePath}". Playwright finalizes recordVideo only when the context closes. Call \`close_session\` to flush, then re-call \`get_video\`.`;
    return errVideo(env, "get_video", msg);
  }
  const inlineBase64 = r.buffer?.toString("base64");
  return env.okText({
    ok: true,
    session: opts.sessionId,
    path: safePath,
    bytes: r.bytes,
    format: opts.format,
    ...(inlineBase64 !== undefined ? { videoBase64: inlineBase64 } : {}),
    ...(r.tooLargeToInline ? { tooLargeToInline: true } : {}),
    hint: browserVideoHint(inlineBase64, r.tooLargeToInline),
  });
}

function formatNativeVideoGet(
  opts: {
    sessionId: string;
    video: VideoRecorderState;
    format: "path" | "bytes";
    workspaceRoot: string;
  },
  env: VideoEnvelope,
): ToolResponse {
  const { sessionId, video, format, workspaceRoot } = opts;
  const segments = video.segments ?? [];
  const first = segments[0];
  if (!first) {
    if (video.truncated) {
      return env.okText({
        ok: true,
        session: sessionId,
        native: true,
        bytes: 0,
        totalBytes: 0,
        totalGapMs: 0,
        format,
        codec: video.codec ?? "mp4/h264",
        segmented: Boolean(video.segmented),
        segmentCount: 0,
        segments: [],
        ...truncationFields(video),
        hint: truncatedEmptyHint(video),
      });
    }
    return env.errText(
      "get_video",
      new Error(
        `get_video: no finalized native video segments were written for session "${sessionId}".`,
      ),
    );
  }
  // Resolve workspace-relative segment path and re-verify symlink containment at read time.
  let firstAbsPath: string;
  try {
    firstAbsPath = resolveWorkspaceReadPath(workspaceRoot, first.relativePath, "get_video");
  } catch (err) {
    return env.errText("get_video", err);
  }
  const firstRead = readFileNoFollow(
    firstAbsPath,
    segments.length === 1 ? format : "path",
    VIDEO_INLINE_CAP_BYTES,
  );
  if (!firstRead.exists) {
    const msg =
      firstRead.refused === "non-regular"
        ? `get_video: refusing to read segment 0 at "${first.relativePath}": it is not a regular file (or is a symlink).`
        : `get_video: finalized segment 0 is missing on disk at "${first.relativePath}".`;
    return errVideo(env, "get_video", msg);
  }
  const codec = video.codec ?? first.codec;
  const inlineBase64 = firstRead.buffer?.toString("base64");
  const tooLarge = Boolean(
    firstRead.tooLargeToInline || (format === "bytes" && segments.length > 1),
  );
  const { totalBytes, totalGapMs } = segmentTotals(segments);
  return env.okText({
    ok: true,
    session: sessionId,
    native: true,
    path: firstAbsPath,
    relativePath: first.relativePath,
    bytes: firstRead.bytes,
    totalBytes,
    totalGapMs,
    format,
    codec,
    segmented: Boolean(video.segmented),
    segmentCount: segments.length,
    segments,
    ...truncationFields(video),
    ...(inlineBase64 !== undefined ? { videoBase64: inlineBase64 } : {}),
    ...(tooLarge ? { tooLargeToInline: true } : {}),
    hint: nativeVideoHint(codec, segments.length, inlineBase64, tooLarge),
  });
}

function nativeStopHint(segments: readonly VideoSegmentInfo[], video: VideoRecorderState): string {
  if (segments.length === 0 && video.truncated) return truncatedEmptyHint(video);
  if (segments.length > 1) {
    return `Native recording finalized into ${segments.length} ordered segments (no ffmpeg concat). Call \`get_video\` or read each segment from \`segments[i].relativePath\` under \`$BROWX_WORKSPACE\`.`;
  }
  return "Native recording finalized on disk. Call `get_video` to inspect or inline bytes (when under 1 MiB).";
}

export async function executeStopVideo(
  e: SessionEntry | undefined,
  env: VideoEnvelope,
  opts?: { session?: string; registry?: SessionRegistry },
): Promise<ToolResponse> {
  const sessionId = opts?.session ?? DEFAULT_SESSION_ID;
  const target = e ?? opts?.registry?.peek(sessionId);
  if (!target) return noActiveSessionErr(env, "stop_video", sessionId);
  if (target.mode === "attached") {
    return errVideo(
      env,
      "stop_video",
      'stop_video: not supported on attached sessions. recordVideo is applied when a browser context is created, and browxai does not create the context for your own Chrome. Open a session with {mode:"persistent"} or {mode:"incognito"} and {recordVideo:{...}}, then run it again.',
    );
  }
  const unsupported = videoEngineRefusal("stop_video", target, env);
  if (unsupported) return unsupported;
  if (!target.video.active) {
    return errVideo(
      env,
      "stop_video",
      "stop_video: no video recorder is active on this session. Recording can only be set up when the session opens: use `open_session({recordVideo:{...}})`.",
    );
  }
  if (target.video.native) {
    const handle = target.session.native?.();
    if (handle) await stopNativeVideo(handle, target.video);
    const segments = target.video.segments ?? [];
    const { totalBytes, totalGapMs } = segmentTotals(segments);
    const first = segments[0];
    return env.okText({
      ok: true,
      session: target.id,
      native: true,
      wasActive: true,
      ...(first && target.video.targetPath ? { path: target.video.targetPath } : {}),
      ...(first ? { relativePath: first.relativePath } : {}),
      pendingFinalize: false,
      finalized: target.video.finalized,
      finalizesOn: "stop_video",
      codec: target.video.codec ?? "mp4/h264",
      segmented: Boolean(target.video.segmented),
      segmentCount: segments.length,
      totalBytes,
      totalGapMs,
      segments,
      ...truncationFields(target.video),
      hint: nativeStopHint(segments, target.video),
    });
  }
  const r = stopVideo(target.video);
  return env.okText({
    ok: true,
    session: target.id,
    wasActive: r.wasActive,
    ...(r.targetPath ? { path: r.targetPath } : {}),
    pendingFinalize: r.pendingFinalize,
    finalized: r.finalized,
    finalizesOn: "close_session",
    hint: "Playwright finalizes the .webm only when the context closes. Call `close_session` to flush; then `get_video` to read the file. Playwright has no mid-context flush for `recordVideo` (unlike `open_session({har})`, which `stop_har` can flush mid-session).",
  });
}

export async function executeGetVideo(
  args: { session?: string; format?: "path" | "bytes" },
  deps: {
    registry: SessionRegistry;
    entryFor: (session?: string) => Promise<SessionEntry>;
    workspaceRoot: string;
  } & VideoEnvelope,
): Promise<ToolResponse> {
  const format = args.format ?? "path";
  const sessionId = args.session ?? DEFAULT_SESSION_ID;
  const live = deps.registry.peek(sessionId);
  if (!live) {
    const closed = deps.registry.lastClosedVideo(sessionId);
    if (closed?.native) {
      return formatNativeVideoGet(
        { sessionId, video: closed, format, workspaceRoot: deps.workspaceRoot },
        deps,
      );
    }
    if (closed?.targetPath) {
      if (!closed.finalized) {
        return errVideo(
          deps,
          "get_video",
          `get_video: video recording for closed session "${sessionId}" was not finalized.`,
        );
      }
      return formatBrowserVideoGet(
        {
          sessionId,
          targetPath: closed.targetPath,
          format,
          workspaceRoot: deps.workspaceRoot,
          closed: true,
        },
        deps,
      );
    }
    return noActiveSessionErr(deps, "get_video", sessionId);
  }
  const e = live;
  if (e.mode === "attached") {
    return errVideo(
      deps,
      "get_video",
      'get_video: not supported on attached sessions, which cannot record video. Open a session with {mode:"persistent"} or {mode:"incognito"} and {recordVideo:{...}} to record.',
    );
  }
  const unsupported = videoEngineRefusal("get_video", e, deps);
  if (unsupported) return unsupported;
  if (!e.video.active || !e.video.targetPath) {
    return errVideo(
      deps,
      "get_video",
      "get_video: no video recorder is active on this session. Recording can only be set up when the session opens: use `open_session({recordVideo:{...}})`.",
    );
  }
  if (e.video.native) {
    const handle = e.session.native?.();
    if (handle) await waitNativeVideoIfStopping(handle, e.video);
    if (!e.video.finalized) {
      return errVideo(
        deps,
        "get_video",
        "get_video: native video recording is still in progress. Call `stop_video` (or `close_session`) to finalize the recording, then re-call `get_video`.",
      );
    }
    return formatNativeVideoGet(
      { sessionId: e.id, video: e.video, format, workspaceRoot: deps.workspaceRoot },
      deps,
    );
  }
  if (!e.video.finalized) {
    return errVideo(
      deps,
      "get_video",
      "get_video: browser video recording is not yet finalized. Playwright finalizes recordVideo only when the context closes. Call `close_session` to flush, then re-call `get_video`.",
    );
  }
  return formatBrowserVideoGet(
    {
      sessionId: e.id,
      targetPath: e.video.targetPath,
      format,
      workspaceRoot: deps.workspaceRoot,
      closed: false,
    },
    deps,
  );
}
