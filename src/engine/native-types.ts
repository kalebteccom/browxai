// The native-target vocabulary — the vendor-free leaf RFC 0008's `ios-app` and
// `android-app` engines share. A view hierarchy node, a device row, an app row,
// the driver seam, and the session handle `BrowserSession.native?()` returns.
//
// It is a LEAF on purpose. `src/session/types.ts` names `NativeSessionHandle`, the
// `src/page/*-substrate-ios.ts` adapters name `NativeNode`, and the substrate
// ports may not reach a vendor type even transitively — so nothing here imports
// XCUITest, WebDriverAgent, UiAutomator or Playwright. Every declaration is plain
// data or a method over plain data, which is what lets both native engines and
// both platforms' substrates name it without a cycle.
//
// WHY A HIERARCHY NODE AND NOT AN `A11yNode` DIRECTLY. `A11yNode` carries a `ref`,
// and minting a ref is a snapshot-substrate decision that needs the session's
// `RefRegistry`. The driver is below that: it reports what the platform said —
// element type, accessibility identifier, label, value, frame — and the substrate
// above it composes the tree. Keeping the two apart is also what lets the element
// substrate re-resolve a ref against a FRESH dump without re-minting anything.

import type { EngineKind } from "./types.js";

/** Which mobile platform a native session drives. `android` here is the NATIVE
 *  app surface (`android-app`), not the shipped `android` engine, which is real
 *  Chrome-on-Android over adb + CDP. */
export type NativePlatform = "ios" | "android";

/** A point in screenshot pixels: the same pixels `NativeDriver.screenshot()`
 *  returns. The iOS driver converts to and from XCUITest's points itself. Declared here rather than reused from `gesture-types.ts` because
 *  that module's `Point` is documented as CSS pixels in a viewport, and a native
 *  screen has neither. */
export interface NativePoint {
  x: number;
  y: number;
}

/** An element's frame in screen coordinates. */
export interface NativeRect extends NativePoint {
  width: number;
  height: number;
}

/** One node of a native view hierarchy.
 *
 *  The field names are the platform's own, deliberately: `identifier` is iOS's
 *  `accessibilityIdentifier` (what a React Native `testID` compiles to) and
 *  Android's resource id, `label` is the accessibility label, `type` is the
 *  element class. Renaming them to `role` / `name` / `testId` here would bury the
 *  lossy part of the mapping in the driver, where nothing can see it; the
 *  snapshot substrate does that translation in one named place instead. */
export interface NativeNode {
  /** Platform element type — `Button`, `StaticText`, `TextField` on iOS. */
  type: string;
  /** Accessibility identifier / testID. The tier-1 selector (RFC 0008 §3). */
  identifier?: string;
  /** Accessibility label — the human-readable name. */
  label?: string;
  /** Current value, for controls that carry one. */
  value?: string;
  /** Placeholder text, for text inputs. */
  placeholder?: string;
  enabled: boolean;
  /** Whether the platform reports the node as on-screen and hit-testable. */
  visible: boolean;
  focused?: boolean;
  selected?: boolean;
  rect: NativeRect;
  children: NativeNode[];
}

/** A simulator / emulator row. */
export interface NativeDeviceInfo {
  /** The device's stable id — a simulator UDID, an emulator serial. */
  id: string;
  name: string;
  /** `Booted` / `Shutdown` verbatim from the platform tool, lowercased. */
  state: string;
  /** OS runtime, e.g. `iOS 26.5`. */
  runtime: string;
  platform: NativePlatform;
}

/** An installed or foreground application. */
export interface NativeAppInfo {
  bundleId: string;
  name?: string;
  /** Present on a foreground report: the process id the platform reported. */
  pid?: number;
}

/** The driver seam — everything a native substrate needs from the platform,
 *  expressed over plain data.
 *
 *  ONE DUMP PER ACTION, NO CACHED HANDLES. `hierarchy()` is the only read of
 *  structure, and the element substrate calls it again immediately before every
 *  dispatch. That is RFC 0008 §3's re-resolution rule expressed as an interface:
 *  there is no "element handle" member to hold across calls, so the class of bug
 *  the owner's trial found — a stale ref resolving to whatever now occupies its
 *  old rectangle — has nowhere to live.
 *
 *  `findByIdentifier` is the one exception and it is scoped to the call that uses
 *  it: `fill` needs a driver-native element id for an element-SCOPED set-value,
 *  because composing a shell string from a materialised secret is the leak RFC
 *  0008 §6 forbids. The id is resolved and spent inside one `fill`. */
export interface NativeDriver {
  readonly platform: NativePlatform;
  /** The foreground app's full view hierarchy. */
  hierarchy(): Promise<NativeNode>;
  /** PNG bytes of the whole screen. */
  screenshot(): Promise<Buffer>;
  /** A driver-native element id for an accessibility identifier, or null when
   *  nothing matches. Spent within the call that resolved it. */
  findByIdentifier(identifier: string): Promise<string | null>;
  /** Refuse when `count` inputs do not fit the driver's limits, spending none.
   *  Absent on a driver with no limits. */
  assertInputCapacity?(count: number): void;
  /** Empty an element before `setValue`, which adds to what the field holds. */
  clearValue(elementId: string): Promise<void>;
  /** Element-scoped set-value. Never a shell string (RFC 0008 §6). */
  setValue(elementId: string, text: string): Promise<void>;
  /** Type into whatever currently holds keyboard focus. */
  typeText(text: string): Promise<void>;
  /** Type one chunk of a blind secret into the focused field (RFC 0019 D5).
   *  The chunk never reaches a URL, a process argument, a log line or an error
   *  message. Absent on a driver with no such transport. */
  typeSecretChunk?(chunk: string): Promise<void>;
  tap(at: NativePoint): Promise<void>;
  /** A platform-primitive drag. On iOS this is one `dragFromToForDuration`, not a
   *  synthesised sequence of touch events. */
  swipe(from: NativePoint, to: NativePoint, durationMs: number): Promise<void>;
  /** A platform-primitive two-finger pinch about `centre`. `scale > 1` zooms in. */
  pinch(centre: NativePoint, scale: number, velocity: number): Promise<void>;
  /** A hardware or software button — `home`, `lock`, `volumeup`, `return`. */
  pressButton(name: string): Promise<void>;
  /** Open a URL scheme. This is what `navigate` means on a native target: there
   *  is no address bar, so the only navigation an app exposes is a deep link
   *  (RFC 0008 §2). */
  openUrl(url: string): Promise<void>;
  /** The frontmost application. */
  foregroundApp(): Promise<NativeAppInfo>;
  close(): Promise<void>;
}

/** The app under test, as the session currently understands it. */
export interface NativeAppTarget {
  /** Bundle id / package id, e.g. `com.acme.app`. */
  appId: string;
  /** The activity the last launch resolved to, where the platform has one.
   *  Android does; iOS does not, and leaves it absent rather than inventing a
   *  screen name the platform never reported. */
  activity?: string;
}

/** Raised by a `NativeLifecycle` verb the platform has no primitive for. A
 *  structural refusal naming the engine and what is missing — never a silent
 *  no-op and never a plausible empty, which is the whole point of the
 *  sub-interface gate this mirrors. */
export class NativeUnsupportedError extends Error {
  readonly engine: EngineKind;
  readonly verb: string;
  constructor(engine: EngineKind, verb: string, detail: string) {
    super(
      `native-verb-unsupported: \`${verb}\` has no implementation on the "${engine}" engine. ${detail}`,
    );
    this.name = "NativeUnsupportedError";
    this.engine = engine;
    this.verb = verb;
  }
}

/** Device and app lifecycle — the seam the `app_*` tool family drives, one
 *  implementation per native adapter.
 *
 *  It is separate from `NativeDriver` because the two answer different
 *  questions. The driver reads and drives the SCREEN of the app under test; this
 *  installs, launches, stops and enumerates APPLICATIONS, which is a posture
 *  broadening rather than a read (RFC 0008 §8) and is why the whole family sits
 *  behind `native-device`.
 *
 *  A verb the platform has no primitive for throws `NativeUnsupportedError`. It
 *  does NOT return an empty list or a silent success: `app_uninstall` reporting
 *  `{ok:true}` on an engine that uninstalled nothing is the failure mode the
 *  omitted-sub-interface gate exists to prevent, one layer down. */
export interface NativeLifecycle {
  /** Installed application ids on the session's device. */
  apps(includeSystem: boolean): Promise<string[]>;
  /** Install an application bundle from a HOST path. */
  install(bundlePath: string, reinstall: boolean): Promise<void>;
  /** Remove an application and its data. */
  uninstall(appId: string): Promise<void>;
  /** Launch an application and report what the platform resolved. */
  launch(appId: string): Promise<NativeAppTarget>;
  /** Stop a running application. Its data survives. */
  terminate(appId: string): Promise<void>;
  /** Clear an application's data and its granted runtime permissions. */
  reset(appId: string): Promise<void>;
  /** Which application owns the foreground right now, or null mid-transition. */
  foreground(): Promise<NativeAppTarget | null>;
}

/** An app verb a guard may hold for a person's approval. */
export type NativeAppVerb = "launch" | "install";

/** What a guard says about one launch or install. */
export type NativeAppDecision =
  | { kind: "allow" }
  /** Allowed once a person approves it, through the `native_device_app` hook. */
  | { kind: "confirm"; appId: string; why: string }
  | { kind: "refuse"; error: string };

/** The app policy a session on a real phone carries (RFC 0014 G3). The tool
 *  layer asks `check` before `app_launch` and `app_install`, and on `confirm` it
 *  asks a person and records the approval with `admitOnce`. The lifecycle runs
 *  the same check and refuses a `confirm` it holds no approval for, so a caller
 *  that skips the tool layer is refused, not waved through. */
export interface NativeAppGuard {
  /** `subject` is a bundle id for `launch` and a host bundle path for `install`. */
  check(verb: NativeAppVerb, subject: string): Promise<NativeAppDecision>;
  /** Admit the next `verb` of `appId`, once. */
  admitOnce(verb: NativeAppVerb, appId: string): void;
  /** Drop an approval the call it was given for did not spend, because that
   *  call failed first. A no-op once spent. */
  forget(verb: NativeAppVerb, appId: string): void;
}

/** The native session handle — `BrowserSession.native?()`, mirroring `safari?()`.
 *  Carries the platform, the device the session is leased to, the app under test
 *  and the app-lifecycle seam, which is RFC 0008 §1.4.
 *
 *  It carries NO transport member. The two native engines reach their screens
 *  through genuinely different seams — iOS through a `NativeDriver` over
 *  WebDriverAgent, Android through a shared `NativeScreen` over `uiautomator
 *  dump` — and each adapter extends this shape with its own, which its own
 *  substrate bundle is the only reader of. Putting one engine's transport on the
 *  shared handle would make the other engine carry a member nothing calls.
 *
 *  The native substrate bundle reads it the way the Safari bundle reads
 *  `e.session.safari!()`. */
/** A single line parsed from a native device log stream, before egress masking. */
export interface NativeLogEntry {
  ts: number;
  type: "log" | "warn" | "error";
  text: string;
}

/** A live, stoppable stream of raw log lines scoped to the app under test. */
export interface NativeLogStream {
  readonly scopeKey: string;
  onLine(listener: (rawLine: string) => void): void;
  onError(listener: (err: Error) => void): void;
  onClose(listener: () => void): void;
  stop(): void;
}

/** Platform-provided factory for a lazy per-session device log tail.
 *  No child process runs until `console_read` resolves a scope and starts it;
 *  session close stops any active child. */
export interface NativeLogSource {
  resolveScope(): Promise<
    | { kind: "ok"; scopeKey: string; appKey?: string; start: () => Promise<NativeLogStream> }
    | { kind: "refusal"; error: string; hint?: string }
  >;
  parseLine(rawLine: string, nowMs: number): NativeLogEntry | null;
}

/** Exit metadata reported when a native video recorder process ends. */
export interface NativeVideoExit {
  code: number | null;
  signal: string | null;
  stderr: string;
}

/** A running child process recording one video segment (e.g. `adb shell screenrecord`
 *  or `xcrun simctl io recordVideo`). Fixed argv, never a shell. */
export interface NativeVideoProcess {
  /** Signal the recorder to finalize cleanly (SIGINT so MP4 moov atom flushes),
   *  escalating to SIGTERM then SIGKILL after a bounded grace period. Idempotent. */
  stop(): Promise<NativeVideoExit>;
  /** Resolves when the child exits on its own (segment limit, stop, or error). */
  readonly exited: Promise<NativeVideoExit>;
  /** True once the child process has exited. */
  readonly done: boolean;
}

/** Platform video recorder seam attached to a `NativeSessionHandle`. */
export interface NativeVideoSource {
  /** Capture strategy:
   *  - `segmented-pull`: Android (`adb shell screenrecord` + `adb pull` + `adb shell rm -f`).
   *  - `direct-file`: iOS Simulator (`xcrun simctl io <udid> recordVideo --codec=h264`).
   *  - `unsupported`: physical iPhone (`ios-device-video-unsupported`). */
  readonly kind: "segmented-pull" | "direct-file" | "unsupported";
  /** Precise refusal metadata when `kind === "unsupported"`. */
  readonly unsupported?: { code: string; error: string; hint: string };
  /** Codec label recorded on every produced segment (e.g. `"mp4/h264"`). */
  readonly codec: string;
  /** Per-segment platform time limit in seconds (180 for Android `screenrecord`). */
  readonly segmentTimeLimitSec?: number;
  /** Optional physical-device foreground fence check (RFC 0017 G5). Checked
   *  before starting each segment and polled while recording; returning
   *  `{ allowed: false }` stops immediately and marks the segment truncated. */
  checkForeground?: () => Promise<
    { allowed: true } | { allowed: false; code: string; reason: string }
  >;
  /** Start recording one segment. */
  startSegment?: (opts: {
    localPath: string;
    remotePath?: string;
    timeLimitSec?: number;
    size?: { width: number; height: number };
  }) => Promise<NativeVideoProcess>;
  /** Pull a completed remote segment to a workspace-rooted local file (Android). */
  pullSegment?: (remotePath: string, localPath: string) => Promise<void>;
  /** Best-effort delete of the device-side temp file (Android). */
  removeRemoteSegment?: (remotePath: string) => Promise<void>;
}

/** Action performed by `grant_permissions` on a native emulator or simulator. */
export type NativePermissionAction = "grant" | "revoke" | "reset";

/** Result of applying runtime permissions on a native emulator or simulator. */
export interface NativePermissionResult {
  readonly appId: string;
  readonly action: NativePermissionAction;
  /** Canonical permission names requested (empty on reset). */
  readonly permissions: readonly string[];
  /** Platform-native permission or privacy service names applied. */
  readonly applied: readonly string[];
  /** Android permissions the device refused while others went through. */
  readonly notApplied?: readonly string[];
}

/** Platform runtime-permission seam attached to a `NativeSessionHandle`. */
export interface NativePermissionSource {
  apply(req: {
    action: NativePermissionAction;
    permissions: readonly string[];
  }): Promise<NativePermissionResult>;
}

/** Destination or source scope for native emulator/simulator file transfer. */
export type NativeFileScope = "scratch" | "app-data" | "media";

/** Result of pushing a workspace file onto an emulator or simulator. */
export interface NativeFilePushResult {
  readonly scope: NativeFileScope;
  /** Sanitised filename or relative path inside the confined scope. */
  readonly remoteName: string;
  /** Confined device-side path or media descriptor (never contains serial/UDID). */
  readonly remotePath: string;
  readonly bytes: number;
}

/** Result of pulling a confined emulator/simulator file into `$BROWX_WORKSPACE`. */
export interface NativeFilePullResult {
  readonly scope: Exclude<NativeFileScope, "media">;
  readonly remotePath: string;
  /** Workspace-relative path written under `$BROWX_WORKSPACE`. */
  readonly relativePath: string;
  /** Absolute host path inside `$BROWX_WORKSPACE`. */
  readonly path: string;
  readonly suggestedFilename: string;
  readonly bytes: number;
}

/** Platform workspace file push/pull seam attached to a `NativeSessionHandle`. */
export interface NativeFileTransferSource {
  push(req: {
    localPath: string;
    name: string;
    scope: NativeFileScope;
    bytes: number;
  }): Promise<NativeFilePushResult>;
  pull(req: {
    remoteName: string;
    scope: Exclude<NativeFileScope, "media">;
    workspaceRoot: string;
    sessionId: string;
    destPath?: string;
    maxBytes: number;
  }): Promise<NativeFilePullResult>;
  /** Best-effort removal of the per-session scratch directory on close. */
  cleanupScratch(): Promise<void>;
}

export interface NativeSessionHandle {
  readonly engine: EngineKind;
  readonly platform: NativePlatform;
  /** Simulator UDID / emulator serial. */
  readonly deviceId: string;
  /** The app under test. MUTABLE: `app_launch` can point a live session at a
   *  different application without reopening it, and `app_uninstall` can leave a
   *  session with none. */
  app: NativeAppTarget | undefined;
  /** Device and app lifecycle. Every native session has one; its individual
   *  verbs refuse where the platform has no primitive. */
  readonly lifecycle: NativeLifecycle;
  /** Present on a session that drives a real phone, absent on a simulator or an
   *  emulator, where no app needs a person's approval. */
  readonly appGuard?: NativeAppGuard;
  /** Optional lazy device log source backing `console_read` on native engines. */
  readonly deviceLogs?: NativeLogSource;
  /** Optional screen-video recorder seam backing `open_session({recordVideo})`,
   *  `stop_video`, and `get_video` on native engines. */
  readonly videoRecorder?: NativeVideoSource;
  /** Optional runtime-permission seam backing `grant_permissions` on native engines. */
  readonly permissions?: NativePermissionSource;
  /** Optional workspace file push/pull seam backing `app_file_push` and `app_file_pull`. */
  readonly fileTransfer?: NativeFileTransferSource;
  close(): Promise<void>;
}

/** The iOS-flavoured handle: the generic shape plus the XCUITest driver its
 *  substrates read. Declared here, beside `NativeDriver`, because the
 *  `src/page/*-substrate-ios.ts` adapters name it and `src/page/**` may not
 *  import `src/engine/adapters/**`. */
export interface IosNativeHandle extends NativeSessionHandle {
  readonly driver: NativeDriver;
}

/** One blind secret typing call on a native device (RFC 0019 D5, D7). The
 *  value is held in memory for this call only: a device sends it over a
 *  helper's stdin, never in process arguments, the environment, a log, or an
 *  error message. */
export interface NativeSecretTypeRequest {
  /** The resolved secret. */
  readonly value: string;
  /** Clear the focused field (select-all, then delete) before the first chunk. */
  readonly clear: boolean;
  /** Re-verify the focused password field and the foreground app before every
   *  chunk and once after the last. Throws to abort; no later chunk is sent. */
  beforeChunk(): Promise<void>;
  /** Env override (defaults to `process.env`; injectable in tests). */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** What a finished blind typing call reports: warnings only, never a length
 *  or a chunk count. */
export interface NativeSecretTypeReport {
  readonly warnings: readonly string[];
}

/** The secret-scope string a native session presents in place of a page URL.
 *  `SecretRegistry.materialize` matches a scope as an exact origin, and this
 *  URL's origin is `app://com.acme.app`, so a secret registered with
 *  `scope: "app://com.acme.app"` parses cleanly (RFC 0008 section 1.5, 6).
 *  Native `press` never substitutes a secret, and native `fill` does so only
 *  through the `native-secrets` gates (RFC 0019). Otherwise, when the `secrets`
 *  capability is on, a `<NAME>` alias refuses with `native-secret-unsupported`
 *  before any input runs so neither the real value nor a literal alias reaches
 *  the app.
 *
 *  A session with no app under test reports `app://unknown`, which is a real
 *  state (`app_uninstall` of the app under test leaves it) and not an error. */
export function nativeScopeUrl(handle: Pick<NativeSessionHandle, "app">, screen?: string): string {
  if (!handle.app) return "app://unknown";
  return `app://${handle.app.appId}/${screen ?? ""}`;
}
