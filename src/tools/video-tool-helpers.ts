// Response and lifecycle helpers for `stop_video` and `get_video` across
// browser (Playwright `.webm`) and native mobile (`android-app`, `ios-app`
// Simulator `.mp4`) sessions. Split out of `storage-artifact-har-video-tools.ts`
// to keep every tool module and handler under the file/function budgets.

import { engineVideoUnsupported } from "../engine/registry.js";
import { stopNativeVideo, waitNativeVideoIfStopping } from "../page/native-video.js";
import { readVideoIfReady, stopVideo, VIDEO_INLINE_CAP_BYTES } from "../page/video.js";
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
  const staticRefusal = engineVideoUnsupported(e.session.engine);
  if (staticRefusal) {
    return env.okText({
      ok: false,
      tool,
      code: staticRefusal.code,
      error: staticRefusal.error,
      hint: staticRefusal.hint,
    });
  }
  const nativeRec = e.session.native?.()?.videoRecorder;
  if (nativeRec?.kind === "unsupported" && nativeRec.unsupported) {
    return env.okText({
      ok: false,
      tool,
      code: nativeRec.unsupported.code,
      error: nativeRec.unsupported.error,
      hint: nativeRec.unsupported.hint,
    });
  }
  return null;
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
  const r = readVideoIfReady(safePath, opts.format, VIDEO_INLINE_CAP_BYTES);
  if (!r.exists) {
    const msg = opts.closed
      ? `get_video: the .webm is not on disk at "${safePath}".`
      : `get_video: the .webm is not yet on disk at "${safePath}". ` +
        "Playwright finalizes recordVideo only when the context closes. " +
        "Call `close_session` to flush, then re-call `get_video`.";
    return env.errText("get_video", new Error(msg));
  }
  return env.okText({
    ok: true,
    session: opts.sessionId,
    path: r.path,
    bytes: r.bytes ?? 0,
    format: opts.format,
    ...(r.inlineBase64 !== undefined ? { videoBase64: r.inlineBase64 } : {}),
    ...(r.tooLargeToInline ? { tooLargeToInline: true } : {}),
    hint: browserVideoHint(r.inlineBase64, r.tooLargeToInline),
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
  const firstRead = readVideoIfReady(
    firstAbsPath,
    segments.length === 1 ? format : "path",
    VIDEO_INLINE_CAP_BYTES,
  );
  if (!firstRead.exists) {
    return env.errText(
      "get_video",
      new Error(`get_video: finalized segment 0 is missing on disk at "${first.relativePath}".`),
    );
  }
  const codec = video.codec ?? first.codec;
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
    bytes: firstRead.bytes ?? first.bytes,
    totalBytes,
    totalGapMs,
    format,
    codec,
    segmented: Boolean(video.segmented),
    segmentCount: segments.length,
    segments,
    ...truncationFields(video),
    ...(firstRead.inlineBase64 !== undefined ? { videoBase64: firstRead.inlineBase64 } : {}),
    ...(tooLarge ? { tooLargeToInline: true } : {}),
    hint: nativeVideoHint(codec, segments.length, firstRead.inlineBase64, tooLarge),
  });
}

function nativeStopHint(segments: readonly VideoSegmentInfo[], video: VideoRecorderState): string {
  if (segments.length === 0 && video.truncated) return truncatedEmptyHint(video);
  if (segments.length > 1) {
    return `Native recording finalized into ${segments.length} ordered segments (no ffmpeg concat). Call \`get_video\` or read each segment from \`segments[i].relativePath\` under \`$BROWX_WORKSPACE\`.`;
  }
  return "Native recording finalized on disk. Call `get_video` to inspect or inline bytes (when under 1 MiB).";
}

export async function executeStopVideo(e: SessionEntry, env: VideoEnvelope): Promise<ToolResponse> {
  if (e.mode === "attached") {
    return env.errText(
      "stop_video",
      new Error(
        "stop_video: not supported on attached sessions. recordVideo is applied when a " +
          "browser context is created, and browxai does not create the context for " +
          'your own Chrome. Open a session with {mode:"persistent"} or ' +
          '{mode:"incognito"} and {recordVideo:{...}}, then run it again.',
      ),
    );
  }
  const unsupported = videoEngineRefusal("stop_video", e, env);
  if (unsupported) return unsupported;
  if (!e.video.active) {
    return env.errText(
      "stop_video",
      new Error(
        "stop_video: no video recorder is active on this session. Recording can only " +
          "be set up when the session opens: use `open_session({recordVideo:{...}})`.",
      ),
    );
  }
  if (e.video.native) {
    const handle = e.session.native?.();
    if (handle) await stopNativeVideo(handle, e.video);
    const segments = e.video.segments ?? [];
    const { totalBytes, totalGapMs } = segmentTotals(segments);
    const first = segments[0];
    return env.okText({
      ok: true,
      session: e.id,
      native: true,
      wasActive: true,
      ...(first && e.video.targetPath ? { path: e.video.targetPath } : {}),
      ...(first ? { relativePath: first.relativePath } : {}),
      pendingFinalize: false,
      finalized: e.video.finalized,
      finalizesOn: "stop_video",
      codec: e.video.codec ?? "mp4/h264",
      segmented: Boolean(e.video.segmented),
      segmentCount: segments.length,
      totalBytes,
      totalGapMs,
      segments,
      ...truncationFields(e.video),
      hint: nativeStopHint(segments, e.video),
    });
  }
  const r = stopVideo(e.video);
  return env.okText({
    ok: true,
    session: e.id,
    wasActive: r.wasActive,
    ...(r.targetPath ? { path: r.targetPath } : {}),
    pendingFinalize: r.pendingFinalize,
    finalized: r.finalized,
    finalizesOn: "close_session",
    hint: "Playwright finalizes the .webm only when the context closes. Call `close_session` to flush; then `get_video` to read the file. Playwright has no mid-context flush for `recordVideo`, the same as for `open_session({har})`.",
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
    if (closed) {
      if (closed.native) {
        return formatNativeVideoGet(
          { sessionId, video: closed, format, workspaceRoot: deps.workspaceRoot },
          deps,
        );
      }
      if (closed.targetPath) {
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
    }
  }
  const e = live ?? (await deps.entryFor(args.session));
  if (e.mode === "attached") {
    return deps.errText(
      "get_video",
      new Error(
        "get_video: not supported on attached sessions, which cannot record video. " +
          'Open a session with {mode:"persistent"} or {mode:"incognito"} and ' +
          "{recordVideo:{...}} to record.",
      ),
    );
  }
  const unsupported = videoEngineRefusal("get_video", e, deps);
  if (unsupported) return unsupported;
  if (!e.video.active || !e.video.targetPath) {
    return deps.errText(
      "get_video",
      new Error(
        "get_video: no video recorder is active on this session. Recording can only " +
          "be set up when the session opens: use `open_session({recordVideo:{...}})`.",
      ),
    );
  }
  if (e.video.native) {
    const handle = e.session.native?.();
    if (handle) await waitNativeVideoIfStopping(handle, e.video);
    if (!e.video.finalized) {
      return deps.errText(
        "get_video",
        new Error(
          "get_video: native video recording is still in progress. " +
            "Call `stop_video` (or `close_session`) to finalize the recording, then re-call `get_video`.",
        ),
      );
    }
    return formatNativeVideoGet(
      { sessionId: e.id, video: e.video, format, workspaceRoot: deps.workspaceRoot },
      deps,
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
