// Per-session native video capture registry keyed by `NativeSessionHandle`.
// Re-exports `NativeVideoController` and pure path helpers so callers import
// from one module while keeping each file focused and bounded.

import type { NativeSessionHandle } from "../engine/native-types.js";
import { NativeVideoController } from "./native-video-controller.js";
import {
  resolveNativeVideoBasePath,
  toRelativeArtifactPath,
  unsupportedVideoError,
  type NativeVideoSummary,
} from "./native-video-paths.js";
import {
  NativeVideoRefusalError,
  type VideoRecorderState,
  type VideoSegmentInfo,
  type VideoStartConfig,
} from "./video-types.js";

export { NativeVideoController } from "./native-video-controller.js";
export {
  ANDROID_SEGMENT_TIME_LIMIT_SEC,
  NATIVE_VIDEO_FG_POLL_MS,
  NATIVE_VIDEO_MAX_DURATION_MS,
  NATIVE_VIDEO_MAX_SEGMENTS,
  NATIVE_VIDEO_MAX_TOTAL_BYTES,
  NATIVE_VIDEO_SIZE_POLL_MS,
  defaultNativeVideoFilename,
  makeRemoteAndroidVideoPath,
  resolveNativeVideoBasePath,
  segmentPathFor,
  toRelativeArtifactPath,
  type NativeVideoControllerOptions,
  type NativeVideoSummary,
} from "./native-video-paths.js";

export interface StartNativeVideoOptions {
  workspaceRoot: string;
  sessionId: string;
  cfg: VideoStartConfig;
  preResolvedBasePath?: string;
}

/** Per-session native video controllers, GC-safe and keyed by session handle. */
const RECORDERS = new WeakMap<NativeSessionHandle, NativeVideoController>();

/** Blind secret fills in flight per session (RFC 0019 D6). Video must not
 *  start while one runs, and a fill refuses while video runs. */
const SECRETS_IN_FLIGHT = new WeakMap<NativeSessionHandle, number>();

/** True while a native video controller is tracked for `handle`. */
export function nativeVideoActive(handle: NativeSessionHandle): boolean {
  return RECORDERS.has(handle);
}

/** Mark a blind secret fill in flight on `handle`. The returned release is
 *  idempotent. */
export function holdNativeSecret(handle: NativeSessionHandle): () => void {
  SECRETS_IN_FLIGHT.set(handle, (SECRETS_IN_FLIGHT.get(handle) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (SECRETS_IN_FLIGHT.get(handle) ?? 1) - 1;
    if (left > 0) SECRETS_IN_FLIGHT.set(handle, left);
    else SECRETS_IN_FLIGHT.delete(handle);
  };
}

/** Start native video capture for a session handle and populate `state`. */
export async function startNativeVideo(
  handle: NativeSessionHandle,
  state: VideoRecorderState,
  opts: StartNativeVideoOptions,
): Promise<void> {
  if (SECRETS_IN_FLIGHT.has(handle)) {
    throw new NativeVideoRefusalError(
      "native-video-secret-in-flight",
      "native-video-secret-in-flight: a secret fill is in progress on this session, and a " +
        "recording would capture the keyboard.",
      "Start the recording after the fill returns.",
    );
  }
  const source = handle.videoRecorder;
  if (!source) {
    throw new NativeVideoRefusalError(
      "native-video-unsupported",
      `native-video-unsupported: the "${handle.engine}" session has no video recorder configured.`,
      "Use `screenshot` for still captures.",
    );
  }
  if (source.kind === "unsupported") throw unsupportedVideoError(source, handle.engine);

  const basePath =
    opts.preResolvedBasePath ??
    resolveNativeVideoBasePath(opts.workspaceRoot, opts.sessionId, opts.cfg.path, "open_session");

  const existing = RECORDERS.get(handle);
  if (existing) {
    await existing.stop().catch(() => undefined);
    RECORDERS.delete(handle);
  }

  const controller = new NativeVideoController(
    source,
    {
      workspaceRoot: opts.workspaceRoot,
      basePath,
      ...(opts.cfg.size ? { size: opts.cfg.size } : {}),
    },
    { state },
  );
  RECORDERS.set(handle, controller);

  try {
    await controller.start();
  } catch (err) {
    await controller.stop().catch(() => undefined);
    if (RECORDERS.get(handle) === controller) RECORDERS.delete(handle);
    throw err;
  }

  state.active = true;
  state.native = true;
  state.targetPath = basePath;
  state.relativePath = toRelativeArtifactPath(opts.workspaceRoot, basePath);
  state.size = opts.cfg.size;
  state.startedAt = Date.now();
  state.finalized = false;
  state.pendingFinalize = false;
  state.codec = source.codec;
  state.segmented = source.kind === "segmented-pull";
  if (source.segmentTimeLimitSec !== undefined) {
    state.segmentTimeLimitSec = source.segmentTimeLimitSec;
  }
  state.segments = [];
  controller.attachState(state);
}

/** Stop and finalize any active native video controller for `handle`. */
export async function stopNativeVideo(
  handle: NativeSessionHandle,
  state?: VideoRecorderState,
): Promise<NativeVideoSummary | null> {
  const controller = RECORDERS.get(handle);
  if (!controller) return null;
  if (state) controller.attachState(state);
  const summary = await controller.stop();
  if (RECORDERS.get(handle) === controller) RECORDERS.delete(handle);
  return summary;
}

/** Subscribe to newly finalized native video segments for `handle`. Safe no-op
 *  when no native video controller is active. */
export function subscribeNativeVideoSegments(
  handle: NativeSessionHandle,
  listener: (seg: VideoSegmentInfo) => void,
): () => void {
  const controller = RECORDERS.get(handle);
  if (!controller) return () => undefined;
  return controller.onSegment(listener);
}

/** Await an in-flight stop (e.g. G5 truncation or cap) and sync `state`. */
export async function waitNativeVideoIfStopping(
  handle: NativeSessionHandle,
  state?: VideoRecorderState,
): Promise<void> {
  const controller = RECORDERS.get(handle);
  if (!controller) return;
  if (state) controller.attachState(state);
  await controller.waitIfStopping();
}
