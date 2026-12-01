// The per-session video-recorder state, above the adapter that drives it.
//
// Split out of `video.ts` for the reason `actions-types.ts` was split out of
// `actions.ts` in RFC 0009 P1: `video.ts` imports `Page` and calls
// `page.video().saveAs()`, so it is the Playwright adapter body. The state it
// carries is plain data — four booleans, two paths, a size, a timestamp — and
// `CaptureSubstrate.prepareVideoSave` names it, so it has to live where the port
// can reach it without reaching playwright-core. `video.ts` re-exports every
// name, so existing importers are unchanged. (RFC 0009 P3.)

/** One finalized video segment on disk. Workspace-rooted; never contains a device serial. */
export interface VideoSegmentInfo {
  /** Zero-based segment order index. */
  index: number;
  /** Workspace-rooted absolute file path on disk. */
  path: string;
  /** Portable workspace-relative artifact path (forward-slashed, serial-free). */
  relativePath: string;
  /** On-disk byte size of this segment. */
  bytes: number;
  /** Container/codec label, e.g. `"mp4/h264"`. */
  codec: string;
  /** Epoch ms when this segment started recording. */
  startedAt: number;
  /** Epoch ms when this segment finished recording. */
  endedAt: number;
  /** Gap in ms between the previous segment's end and this segment's start (0 for index 0). */
  gapMs: number;
  /** True when this segment was cut short by a guard rail or cap. */
  truncated?: boolean;
  /** Precise machine-readable truncation code (e.g. `android-device-foreground-not-allowed`). */
  truncatedCode?: string;
  /** Human-readable truncation reason (serial-free). */
  truncatedReason?: string;
}

/** Per-session video recorder state. One per `SessionEntry`. */
export interface VideoRecorderState {
  /** True between session creation (with `recordVideo`) and `close_session`. */
  active: boolean;
  /** Workspace-absolute path the video (or segment 0) will be written to. Reserved
   *  at session creation; the user-facing deterministic name. */
  targetPath?: string;
  /** Workspace-relative path for segment 0 (serial-free artifact name). */
  relativePath?: string;
  /** Staging directory passed to Playwright's `recordVideo.dir`. Playwright
   *  auto-names a file inside this dir; we move/copy it to `targetPath` on
   *  session close via `page.video().saveAs(targetPath)`. */
  stagingDir?: string;
  /** Recorded video size. */
  size?: { width: number; height: number };
  /** epoch ms the recorder was wired (context creation time). */
  startedAt?: number;
  /** True once the video has been finalized on disk. `get_video` checks this before reading. */
  finalized: boolean;
  /** True once `stop_video` has been called while waiting for `close_session` (Playwright). */
  pendingFinalize: boolean;
  /** True when driven by a native screen recorder (`android-app` / `ios-app` simulator). */
  native?: boolean;
  /** Codec label for native recordings (e.g. `"mp4/h264"`). */
  codec?: string;
  /** True when the recorder produces segmented output (Android 180s `screenrecord` cap). */
  segmented?: boolean;
  /** Per-segment platform time limit in seconds (180 on Android). */
  segmentTimeLimitSec?: number;
  /** Ordered finalized video segments on disk (populated on `stop_video` or `close_session`). */
  segments?: VideoSegmentInfo[];
  /** True when native recording stopped early due to a guard rail or cap. */
  truncated?: boolean;
  /** Precise machine-readable code for early stop. */
  truncatedCode?: string;
  /** Human-readable explanation for early stop (serial-free). */
  truncatedReason?: string;
}

/** Configuration accepted by `open_session({recordVideo})`. */
export interface VideoStartConfig {
  /** Workspace-rooted path. Optional — defaults to
   *  `<workspace>/videos/<session-id>-<ISO>.webm` (browser) or `.mp4` (native)
   *  when omitted. Path traversal outside the workspace is rejected. */
  path?: string;
  /** Recorded video size. Maps to Playwright's `recordVideo.size` or Android
   *  `screenrecord --size WxH`. Ignored on iOS Simulator. */
  size?: { width: number; height: number };
}

/** Structured refusal — matches the shape `assertPdfSupported` returns so the
 *  tool layer can wrap it uniformly. */
export interface VideoRefusal {
  error: string;
  hint: string;
}

/** Structured refusal error carrying a machine-readable `code` and optional `hint`,
 *  surfaced by `open_session({recordVideo})` on engines/targets that cannot record. */
export class NativeVideoRefusalError extends Error {
  readonly code: string;
  readonly hint?: string;
  constructor(code: string, message: string, hint?: string) {
    super(message);
    this.name = "NativeVideoRefusalError";
    this.code = code;
    if (hint !== undefined) this.hint = hint;
  }
}
