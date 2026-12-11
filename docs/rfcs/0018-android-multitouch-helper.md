# RFC 0018: Android multi-touch pinch helper (`gesture_pinch` on `android-app`)

**Date:** 2026-12-02
**Status:** Implemented. S1 (helper source, build and pin table), S2 (runtime wiring, physical guards, doctor, stand-in keystone) and S3 (reproducible `d8` CI lane and hardware runbook) shipped in 0.25.0. `ANDROID_PINCH_HELPER_PIN` is `null`, pending hardware runs V1 to V10 and a published helper release.
**Trigger:** `gesture_pinch` on `android-app` currently refuses with `native-pinch-needs-multitouch-driver` because `adb shell input` exposes no multi-pointer primitive. Enabling real two-finger pinch on Android emulators and opt-in guarded physical Android devices ([RFC 0017](0017-android-physical-device.md)) requires a minimal, reproducible, digest-verified device-side helper with explicit guard rails before any implementation starts.

## What this is for

Maps, charts, PDF viewers, image lightboxes, and canvas views on Android listen for two-pointer `MotionEvent` sequences (`ACTION_DOWN`, `ACTION_POINTER_DOWN`, synchronized two-pointer `ACTION_MOVE` frames, `ACTION_POINTER_UP`, `ACTION_UP`). Today `browxai` supports `gesture_pinch` on Chromium and `ios-app` (via WebDriverAgent), while `android-app` structurally refuses with `native-pinch-needs-multitouch-driver` because `adb shell input` has no multi-finger command.

This RFC specifies a minimal, single-purpose, one-shot Android DEX helper that injects one two-finger pinch per invocation, built reproducibly from in-repo Java source, pinned by SHA-256 in code, staged into a confined per-session directory, verified by SHA-256 on the device before every launch, and fenced on physical Android devices by every [RFC 0017](0017-android-physical-device.md) guard rail plus display bounds, system-gesture edge exclusion, and mid-gesture foreground checks.

## Measured facts

Read from `src/` on `main` (commit `a035c309`). **Nothing about Android runtime behaviour below was run on an emulator or physical phone; every AOSP API detail is from knowledge of AOSP (API 29 to 35) and is listed in section 12 for hardware verification.**

| Fact                                                        | Where in `src/`                                                                                                                                                                                                     |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gesture_pinch` input schema                                | `src/tools/gesture-coord-tools.ts`: `{ coords: { x, y }, scale (>0), steps? (int 1..100, default 12), startOffset? (>0, default 40), session? }`, gated by `action`.                                                |
| `gesture_pinch` request and report types                    | `src/page/gesture-types.ts`: `PinchRequest` (`kind: "pinch"`) and `PinchReport` (`{ ok, coords, scale, steps, startOffset, endOffset }`).                                                                           |
| Current `android-app` refusal                               | `src/page/action-substrate-android-app.ts`: `refusePinch` returns `kind: "refusal"` carrying `NATIVE_PINCH_REFUSAL = "native-pinch-needs-multitouch-driver"`.                                                       |
| Existing single-pointer `adb` input verbs                   | `src/engine/adapters/android-app/adb-commands.ts`: `tap`, `swipe`, `motionEvent` (`input motionevent DOWN/MOVE/UP`), `keyEvent`, `typeText` (all fixed-argv `execFile`, device-side shell args via `shellQuote`).   |
| Physical Android guard-rail chokepoint                      | `src/engine/adapters/android-app/phone-device.ts` (`AndroidPhoneDevice extends AndroidDevice`), pinned by `test/architecture/android-phone-device-guard.test.ts` so every new `AndroidDevice` method must override. |
| Existing per-session scratch and `/data/local/tmp` patterns | `src/engine/adapters/android-app/adb-file-perm-commands.ts` (confined `browx-<16hex>` dirs, multi-segment `[ -L "$p" ]` symlink walk) and `adb-commands.ts` (`/data/local/tmp/browx-rec-*.mp4` for `screenrecord`). |
| Existing artifact pin pattern                               | `src/engine/adapters/desktop/helper-pins.ts` (RFC 0016 D20): `{ version, url, sha256, bytes }` table with HTTPS-only URL, `null` slots until release, and env-only local path override.                             |
| Existing close-during-start pattern                         | `src/session/native-files-wiring.ts` and `src/page/native-video.ts`: module-level `WeakMap` state, `closed` flag checked across async boundaries, best-effort child kill and remote cleanup.                        |

## 1. Why a helper at all, and which injection route (D1)

AOSP's `adb shell input` (`Input.java`) constructs single-pointer `MotionEvent` records only (`pointerCount = 1`, `pointerId = 0`). Five candidate routes were evaluated for `uid=2000` (`shell`, which holds `android.permission.INJECT_EVENTS` on stock Android) across API 29 to 35 (Android 10 to 15):

| Option                                                                             | Shell-uid access on stock `user` builds (API 29 to 35, AOSP knowledge)                                                                                                                                    | Security and operational trade-offs                                                                                                                                                                                                                  | Verdict              |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| Concurrent `adb shell input swipe` or `input motionevent`                          | Single pointer only (`pointerId = 0`). Two concurrent shells emit two conflicting single-finger streams, not a multi-pointer gesture.                                                                     | Produces wrong semantics; `ScaleGestureDetector` ignores it.                                                                                                                                                                                         | Rejected             |
| `adb shell sendevent /dev/input/event*`                                            | Blocked by SELinux on stock unrooted `user` builds (`shell` cannot write `/dev/input/event*`). Also requires per-device node discovery and `ABS_MT_*` axis calibration.                                   | Unusable on stock phones; brittle across hardware.                                                                                                                                                                                                   | Rejected             |
| Third-party UiAutomator2 server (Appium `uiautomator2-server`)                     | Works via installed instrumentation APKs and HTTP server.                                                                                                                                                 | Large third-party codebase, persistent on-device HTTP server, requires `adb install`/`uninstall` (conflicts with RFC 0017 G12), far broader surface than pinch.                                                                                      | Rejected             |
| Minimal `am instrument` APK using public `UiAutomation.injectInputEvent`           | Uses public SDK APIs only (`MotionEvent.obtain` + `UiAutomation.injectInputEvent`), avoiding hidden APIs completely.                                                                                      | Requires `adb install` of a signed APK and `adb uninstall` on close (conflicts with RFC 0017 G12, triggers `native_device_app` confirmation, leaves a package on crash, and contends with `uiautomator dump` for the exclusive `UiAutomation` slot). | Fallback only        |
| Deprecated `adb shell uiautomator runtest <jar>`                                   | UiAutomator v1 runner deprecated since API 21 and removed or broken on modern Android 11 to 15 builds.                                                                                                    | Not viable on API 29 to 35.                                                                                                                                                                                                                          | Rejected             |
| **One-shot DEX via `CLASSPATH=<dex> app_process / <MainClass>` (recommended, D1)** | Runs as `uid=2000` (`shell`), holding `INJECT_EVENTS`. Constructs multi-pointer `MotionEvent` via public `MotionEvent.obtain` and injects via narrow reflection on `InputManagerGlobal` / `InputManager`. | Zero `adb install`, zero persistent package, zero listening socket, zero conflict with `uiautomator dump`, ~4 to 8 KiB single-file Java source, exits after one gesture.                                                                             | **Recommended (D1)** |

### Honest hidden-API and Android 14+ DEX constraints (unverified on hardware)

- **Hidden-API surface (API 29 to 35):** `InputManager.getInstance().injectInputEvent(InputEvent, int)` (API 29 to 33) moved to `android.hardware.input.InputManagerGlobal.getInstance().injectInputEvent(InputEvent, int)` in Android 14 (API 34+). Both are `@hide` framework APIs. In AOSP, standalone processes launched via `app_process` from `adb shell` (outside `Zygote` app-process forks) are not bound by per-app hidden-API enforcement policies, which is how AOSP's own `input` CLI operates. However, an OEM build or future Android release could still restrict `InputManagerGlobal` reflection or reject injection unless an OEM "USB debugging (security settings)" toggle is enabled. The helper resolves only two fixed targets in order: `android.hardware.input.InputManagerGlobal.getInstance()` first, then `android.hardware.input.InputManager.getInstance()`, calling `injectInputEvent(InputEvent, int)` with `INJECT_INPUT_EVENT_MODE_WAIT_FOR_FINISH` (`2`). It never accepts class or method names from argv.
- **Android 14+ (API 34+) read-only DEX enforcement:** Starting in Android 14, `PathClassLoader` / `app_process` refuses to load a writable `.dex` file (`SecurityException: Writable dex file is not allowed`). External storage (`/sdcard/Download/...`) runs on FUSE/sdcardfs where `chmod 0444` is ignored and files remain writable. Therefore the helper DEX cannot live under `/sdcard/Download` on API 34+: it must be staged under `/data/local/tmp/browx-pinch-<16hex>/pinch.dex` and set read-only (`chmod 0444`) before verification and launch (D5).
- **Contingency if `app_process` fails on a target API:** If hardware testing in S3 shows `app_process` hidden-API injection fails on stock Android 15/16, browxai refuses cleanly on affected API levels (section 6) and a follow-up RFC can evaluate the minimal `am instrument` APK route for emulators only.

## 2. Minimal helper surface and wire contract (D2)

The helper (`com.kalebtec.browxai.pinch.PinchMain`) does **one job** and nothing else:

1. **Input via fixed positional argv only (10 arguments):**
   `<p0StartX> <p0StartY> <p0EndX> <p0EndY> <p1StartX> <p1StartY> <p1EndX> <p1EndY> <durationMs> <steps>`
   - All 10 arguments must parse as finite integers; any other arg count or non-numeric token fails immediately before touching `InputManager`.
   - Helper-side defensive bounds: coordinates in `[0, 16384]`, `durationMs` in `[50, 5000]`, `steps` in `[1, 100]`.
2. **Zero side capabilities:**
   - No sockets, no HTTP server, no stdin reading, no network calls.
   - No file reads or file writes on the device.
   - No `Runtime.exec` / `ProcessBuilder` / shell invocation.
   - No daemon mode: prints `PID:<pid>\n` as its first stdout line (so host cleanup can target the exact PID on abort), injects one two-pointer sequence, prints `OK\n`, and calls `System.exit(0)`.
3. **Exact two-pointer event sequence:**
   - `downTime = SystemClock.uptimeMillis()`.
   - Pointer 0 (`id = 0`, `TOOL_TYPE_FINGER`) `ACTION_DOWN` at `(p0StartX, p0StartY)` with `SOURCE_TOUCHSCREEN`.
   - Pointer 1 (`id = 1`, `TOOL_TYPE_FINGER`) `ACTION_POINTER_DOWN | (1 << ACTION_POINTER_INDEX_SHIFT)` with both pointers at their start coordinates.
   - `steps` linearly interpolated two-pointer `ACTION_MOVE` events spaced across `durationMs` (`t = i / steps`, `i = 1..steps`), sleeping `stepDelayMs` between frames using monotonic `SystemClock.uptimeMillis()`.
   - Pointer 1 `ACTION_POINTER_UP | (1 << ACTION_POINTER_INDEX_SHIFT)` at end coordinates.
   - Pointer 0 `ACTION_UP` at end coordinates.
   - On any internal mid-sequence failure or helper deadline timeout after `ACTION_DOWN`, best-effort injects `ACTION_CANCEL` for active pointers so the app is not left with stuck touch state before exiting non-zero. On external host abort (G3 focus loss or `close_session`), the host sends PID-verified `SIGTERM` first (250 ms grace window for a JVM shutdown hook to inject `ACTION_CANCEL` best-effort) before escalating to PID-verified `SIGKILL` (`kill -9`, which cannot run Java recovery).
4. **Hard wall-clock deadline:**
   - Inside the helper: checks elapsed monotonic time before each frame against `deadlineMs = Math.min(durationMs + 2000, 7000)`; if exceeded, injects `ACTION_CANCEL`, prints `ERR:timeout`, and exits 1.
   - On the host: `adb` child timeout of `durationMs + 3000` ms (capped at `10_000` ms) kills the child and sends PID-verified `SIGTERM` then `SIGKILL` on-device (section 5).
5. **Structured single-line output:**
   - Line 1: `PID:<integer>`
   - Final line on success: `OK` (exit 0)
   - Final line on refusal/error: `ERR:<token>:<short-single-line-detail>` (exit 1; tokens: `invalid-args`, `api-unsupported`, `inject-denied`, `timeout`, `inject-failed`).

## 3. Artifact build reproducibility, pin table, and staging (D3, D4, D5)

### Source layout and reproducible build (D3)

- **In-repo source:** `helpers/android/pinch/` containing a single small Java source file (`src/com/kalebtec/browxai/pinch/PinchMain.java`, target ~150 to 250 lines, zero third-party dependencies, MIT-licensed with the repo) plus a minimal deterministic build script `helpers/android/pinch/build.sh`.
- **No checked-in binary, not bundled in npm:** Compiled `.dex` artifacts are **not** committed to git and **not** packed into the `browxai` npm tarball (same posture as RFC 0016 D20 desktop helpers). Keeping binary blobs out of git keeps diffs auditable and keeps `npm pack` pure JavaScript.
- **Deterministic toolchain and flags:**
  - Pinned OpenJDK version (`javac --release 11 -Xlint:all -Werror -g:none`) compiled against a pinned Android SDK `android.jar` (API 35) or minimal compile-only SDK stubs so no external Maven dependencies are fetched.
  - Pinned Android `build-tools` `d8 --min-api 29 --release --output <outDir> <classFiles>` (which produces a single `classes.dex`, renamed to `browxai-pinch.dex`).
  - Reproducibility gate in CI: build twice into two clean directories with `TZ=UTC` and assert identical SHA-256 digests (`sha256sum` match).
- **Honest CI toolchain note:** The current Woodpecker CI host runs Node and Rust containers and does not yet provision OpenJDK + Android `build-tools` (`d8`). Until a pinned JDK + `d8` build lane exists (either a pinned Woodpecker container image or a GitHub Actions helper release workflow), the release pin slot stays `null` and `gesture_pinch` keeps its existing `native-pinch-needs-multitouch-driver` refusal by default.

### SHA-256 pin table and env override (D4)

Mirror `src/engine/adapters/desktop/helper-pins.ts` (RFC 0016 D20) in a new module `src/engine/adapters/android-app/pinch-helper-pins.ts`:

```ts
export interface AndroidPinchHelperPin {
  readonly version: string;
  readonly url: string; // https: only
  readonly sha256: string; // 64 lowercase hex chars
  readonly bytes: number; // exact byte size (cap <= 65_536 bytes)
}

/** Stays null until a reproducible signed DEX artifact is published. */
export const ANDROID_PINCH_HELPER_PIN: AndroidPinchHelperPin | null = null;
```

- **Environment-only local/CI override:** `BROWX_ANDROID_PINCH_DEX_PATH` (read strictly from `process.env`, never a config-store key). Before accepting an override file on the host, browxai rejects symlinked or group-/world-writable parent directories (such as `/tmp`), opens the target with `openSync(path, O_RDONLY | O_NOFOLLOW)`, validates `fstatSync(fd)` (regular file, `uid === process.getuid()` on POSIX, `size <= 64 KiB`, `mode & 0o022 === 0`), and hashes the bytes read directly from that open descriptor so the hashed bytes are guaranteed to be the exact validated file.
- **Pinned release artifact:** Once published, downloaded over HTTPS only into `~/.browxai-helpers/android/` (or `BROWX_ANDROID_HELPER_DIR`, mode `0700`, refused if symlink, group-/world-writable, root-owned, or overlapping `$BROWX_WORKSPACE`), streaming SHA-256 verified against `ANDROID_PINCH_HELPER_PIN` before atomic rename, and re-verified on host via `O_NOFOLLOW` + `fstatSync` before pushing to any device.

### Confined staging and on-device SHA-256 verification (D5)

Reuse the confined per-session naming and multi-segment symlink-walk rules established by the workspace file-transfer module (`src/engine/adapters/android-app/adb-file-perm-commands.ts`), adapted for Android 14+'s read-only DEX rule:

- **Confined remote path:** `/data/local/tmp/browx-pinch-<16hex>/pinch.dex` (regex: `^/data/local/tmp/browx-pinch-[0-9a-f]{16}/pinch\.dex$`, directory regex `^/data/local/tmp/browx-pinch-[0-9a-f]{16}$`). The 16-hex token is generated per session via `randomBytes(8).toString("hex")` and kept in a module-level `WeakMap`.
- **Why `/data/local/tmp/browx-pinch-<16hex>/` and not `/sdcard/Download/browx-<16hex>/`:** `/sdcard/Download` is FUSE/sdcardfs, which ignores `chmod 0444`, causing Android 14+ (API 34+) `app_process` to reject the DEX as writable. `/data/local/tmp` is already `browxai`'s confined temporary device directory (used by `screenrecord` as `/data/local/tmp/browx-rec-*.mp4`), supports POSIX `0700` directory / `0444` file permissions for `uid=2000`, and is private to `shell` (`chmod 0700` on the session directory prevents other non-privileged apps from reading or swapping files inside it).
- **Stage once per session, verify and exec in ONE invocation on EVERY launch:**
  1. On first `gesture_pinch` in a session: create the session directory with plain `mkdir` (never `mkdir -p`, so any pre-existing directory or symlink fails immediately) followed by `chmod 0700 <dir>`, then `adb push <localDex> <remoteDex>`, and immediately `chmod 0444 <remoteDex>`.
  2. On EVERY pinch (including subsequent pinches in the same session), run **one single fixed-argv positional `sh -c` invocation** receiving `<dir>`, `<dex>`, `<expectedSha256>`, `<expectedBytes>`, and the 10 validated integer gesture args as positional parameters (never interpolated):
     - Verify `[ ! -L "$dir" ] && [ -d "$dir" ] && [ ! -L "$dex" ] && [ -f "$dex" ] && [ ! -w "$dex" ]`.
     - Verify `sha256sum` is present (else print `ERR:digest-unverifiable` and exit 1).
     - Check exact byte size (`stat -c '%s'`) and exact on-device `sha256sum "$dex"` prefix match against `<expectedSha256>` (else print `ERR:digest-mismatch` and exit 1, and host removes `remoteDir`).
     - On pass, immediately `exec env CLASSPATH="$dex" app_process / com.kalebtec.browxai.pinch.PinchMain "$@"` inside the same shell invocation. Combining verification and `exec` closes the verify-to-exec TOCTOU window and saves an `adb` round-trip.

Note on `sha256sum` availability: Android toybox ships `sha256sum` on API 29 to 35 (AOSP knowledge; listed in section 12 Verify items). If `sha256sum` is absent on an unusual image, the check fails closed with `android-pinch-digest-unverifiable` instead of skipping verification.

## 4. Guard rails on physical Android devices and emulators (G1 to G10)

Every physical-device guard rail lives inside `AndroidPhoneDevice` (`src/engine/adapters/android-app/phone-device.ts`), overriding the new `AndroidDevice.prototype.pinch(...)` method and automatically verified by `test/architecture/android-phone-device-guard.test.ts`.

| Rail                             | Physical Android device ([RFC 0017](0017-android-physical-device.md) lane)                                                                                                                                                                                                                      | Android emulator                                                                                          | Refusal code                                                    |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| G1 device & app allowlist        | Requires RFC 0017 opt-in (`BROWX_ANDROID_DEVICE_ALLOWLIST`, `BROWX_ANDROID_DEVICE_APPS`, `BROWX_ANDROID_APP_ID`). Unlisted physical devices stay refused at session open.                                                                                                                       | Emulator serials (`emulator-<digits>`) only; no allowlist required.                                       | `android-device-not-allowlisted`                                |
| G2 pre-launch foreground fence   | Strict `dumpsys window` `mCurrentFocus` must match `BROWX_ANDROID_DEVICE_APPS` immediately before staging/launching the helper (RFC 0017 G5).                                                                                                                                                   | Not required (matches emulator `tap`/`swipe`).                                                            | `android-device-foreground-not-allowed`                         |
| G3 mid-gesture foreground poll   | While `app_process` runs (for gestures `durationMs >= 150`), poll strict `mCurrentFocus` every `100 ms` (reusing the `native-video` polling pattern). If focus leaves `BROWX_ANDROID_DEVICE_APPS` or locks, kill the host `adb` child + remote `PID` immediately and refuse.                    | Not required.                                                                                             | `android-device-foreground-not-allowed`                         |
| G4 never on lock screen          | Enforced by G2/G3 (keyguard is not in `BROWX_ANDROID_DEVICE_APPS`, consistent with RFC 0017 G9/D10). Helper never wakes or unlocks.                                                                                                                                                             | Same: helper never wakes or unlocks.                                                                      | `android-device-foreground-not-allowed`                         |
| G5 shared input rate limit       | Checks `limits.check("input")` BEFORE G2 and consumes `limits.take("input")` immediately before dispatch (shares `BROWX_ANDROID_DEVICE_MAX_INPUTS` and `_MAX_INPUTS_PER_SECOND` with `tap`/`swipe`). Never retried on transport failure.                                                        | No rate limit (matches emulator `tap`/`swipe`).                                                           | `android-device-rate-limit`, `android-device-input-unconfirmed` |
| G6 display & app window bounds   | Every start and end point of both pointers must lie strictly inside the display bounds (`screenSize()`) AND inside the frontmost allowlisted app's root window bounds from a fresh hierarchy/frame check (D7). Refuses out-of-bounds geometry instead of silently clamping into another region. | Every start and end point of both pointers must lie inside display bounds (`screenSize()`).               | `android-pinch-out-of-bounds`                                   |
| G7 system-gesture edge exclusion | Rejects any start or end point within the system gesture exclusion strips (D8): left/right margin `max(48, round(width * 0.05))` px (system Back), top margin `max(96, round(height * 0.06))` px (notification shade), bottom margin `max(96, round(height * 0.06))` px (Home/Recents bar).     | Enforced on emulators as well so automated pinches do not accidentally dismiss the app or pull the shade. | `android-pinch-system-edge-refused`                             |
| G8 confirmation hooks            | Consistent with `tap`, `swipe`, and `motionEvent`: no per-gesture confirmation hook; app admission remains governed by `native_device_app` (RFC 0017 G3).                                                                                                                                       | Same.                                                                                                     | none                                                            |
| G9 on-device digest & symlinks   | Plain `mkdir` + `chmod 0700` dir + `chmod 0444` DEX; single positional `sh -c` verifies `[ ! -L ]`, `[ ! -w ]`, `stat`, and `sha256sum` before `exec`ing `app_process`.                                                                                                                         | Same.                                                                                                     | `android-pinch-digest-mismatch`                                 |
| G10 API floor & no secret leak   | Requires `sdkLevel >= 29` (checked once and cached per session). Errors keep first line only and mask serials/`host:port` on physical devices; no coordinates or serials written to device files.                                                                                               | Requires `sdkLevel >= 29`.                                                                                | `android-pinch-api-unsupported`                                 |

### Coordinate mapping from `gesture_pinch` inputs (D6)

`gesture_pinch({ coords, scale, steps?, startOffset? })` uses the existing tool schema with zero breaking changes:

- Defaults: `steps = 12` (clamped `1..100`), `startOffset = 40` (device px on native), `durationMs = Math.min(Math.max(steps * 20, 180), 2000)` (for example, 240 ms for the default 12 steps: fast enough to feel natural and slow enough to avoid fling heuristics; no `durationMs` field is added to the stable `gesture_pinch` schema).
- Axis and integer rounding (**recommended default D6**): float `coords` (`cx = Math.round(coords.x)`, `cy = Math.round(coords.y)`), `start = Math.max(1, Math.round(startOffset))`, and `end = Math.max(1, Math.round(startOffset * scale))` are rounded to integer device pixels **before** G6/G7 bounds and edge checks and before helper argv serialization. Endpoints are horizontal symmetric around `(cx, cy)`: `p0Start = (cx - start, cy)`, `p1Start = (cx + start, cy)`, `p0End = (cx - end, cy)`, and `p1End = (cx + end, cy)`. This matches the existing Playwright `pinch` geometry in `src/page/gestures.ts` so scripts behave identically across Chromium and `android-app`.
- Every rounded integer endpoint `(p0Start, p0End, p1Start, p1End)` is checked against G6 (display/window bounds) and G7 (system gesture edges) BEFORE any `adb` write or `app_process` spawn.

## 5. Lifecycle, cleanup, and close-during-start (D10)

Lessons from the native log-tail and segmented video slices apply directly:

- **Per-session state in module-level `WeakMap`:** `AndroidPinchHelperState` holds `{ token, remoteDir, remoteDex, staged, closed, activeChild, activeRemotePid }` keyed by `NativeSessionHandle` (no mutable fields added to `NativeSessionHandle`).
- **Registration order:** Set `state.staged = true` ONLY after plain `mkdir` succeeds (so cleanup never attempts `rm -rf` on an unverified path), while still handling close-during-start: if `close()` sets `state.closed = true` while `mkdir` or `adb push` is in flight, the staging coroutine observes `state.closed` immediately on resume, removes `remoteDir`, and rejects with `android-pinch-session-closed`.
- **Active process teardown (PID-verified `SIGTERM` -> `SIGKILL`):**
  - When `app_process` starts, its first stdout line is `PID:<n>`. The host parses and stores `state.activeRemotePid` as soon as that line arrives.
  - On `close_session`, timeout, or G3 mid-gesture foreground abort:
    1. Set `state.closed = true` (on close) or abort flag (on G3/timeout).
    2. Stop G3 foreground polling timer immediately.
    3. Send `SIGTERM` to `activeChild`, escalating to `SIGKILL` after 500 ms.
    4. If `activeRemotePid` was reported (validated as a positive integer), issue a best-effort PID-identity-verified remote stop via positional `sh -c`: read `/proc/$pid/cmdline` and verify it contains `app_process` before sending `kill -TERM "$pid"` (preventing signals to an unrelated reused PID after a fast exit), wait up to 250 ms for `PinchMain`'s shutdown hook to inject `ACTION_CANCEL` best-effort, then re-check `/proc/$pid/cmdline` and escalate to `kill -9 "$pid"` if still alive. Note honestly that `kill -9` (`SIGKILL`) cannot run Java `ACTION_CANCEL` recovery; `ACTION_CANCEL` is guaranteed on internal helper timeout/error and best-effort during the `SIGTERM` grace window.
    5. On `close_session`, remove `remoteDir` strictly validated against `^/data/local/tmp/browx-pinch-[0-9a-f]{16}$` using a guarded positional `sh -c`: `[ ! -L "$dir" ] && [ -d "$dir" ] && rm -rf "$dir"`.
- **Single-flight per session:** Serialize concurrent `gesture_pinch` calls on one session (or reject overlapping pinch with `android-pinch-in-progress`) so two helper processes never inject colliding touch streams simultaneously. **Recommended default:** reject overlapping pinch on the same session with `android-pinch-in-progress`.

## 6. Failure model and OEM variance (D11)

`android-app` never silently degrades a pinch into two single-finger swipes. Every failure returns a structured refusal or error naming the exact cause:

| Condition                                                                                              | Code                                                     | Recovery guidance                                                                                     |
| ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Helper pin is `null` and `BROWX_ANDROID_PINCH_DEX_PATH` is unset                                       | `native-pinch-needs-multitouch-driver`                   | Preserves the exact current refusal until a signed helper release is published or an override is set. |
| Device API level `< 29`                                                                                | `android-pinch-api-unsupported`                          | Requires Android 10 (API 29) or later.                                                                |
| Host override file is symlink, writable by group/other, or >64 KiB                                     | `android-pinch-unsafe-path`                              | Point `BROWX_ANDROID_PINCH_DEX_PATH` at a read-only regular `.dex` file owned by the current user.    |
| On-device `sha256sum` or byte size differs, or symlink detected                                        | `android-pinch-digest-mismatch`                          | Staged dir deleted; refuses without running `app_process`.                                            |
| Device lacks `sha256sum`                                                                               | `android-pinch-digest-unverifiable`                      | Fail closed; never run an unverified DEX.                                                             |
| Start or end point outside display or app window bounds                                                | `android-pinch-out-of-bounds`                            | Adjust `coords`, `startOffset`, or `scale` inside the app window.                                     |
| Start or end point inside system Back / status / Home edge strips                                      | `android-pinch-system-edge-refused`                      | Move `coords` or reduce `startOffset`/`scale` away from screen edges.                                 |
| Physical focus lost before or during pinch                                                             | `android-device-foreground-not-allowed`                  | Bring the allowlisted app back to the foreground; helper terminated immediately.                      |
| `InputManagerGlobal` / `InputManager` denied (`SecurityException` / hidden-API block / OEM toggle off) | `android-pinch-inject-denied`                            | Enable OEM "USB debugging (security settings)" if present, or use an emulator/supported API level.    |
| Overlapping pinch on the same session                                                                  | `android-pinch-in-progress`                              | Wait for the active pinch to finish before issuing another.                                           |
| Helper timeout or session closed mid-pinch                                                             | `android-pinch-timeout` / `android-pinch-session-closed` | Helper killed and staged dir cleaned up on close.                                                     |
| Transport error during physical-device pinch                                                           | `android-device-input-unconfirmed`                       | Never retried (RFC 0017 Transport rail); take a fresh `snapshot` before acting again.                 |

### OEM variance (honest limits)

- Xiaomi (MIUI/HyperOS), Oppo (ColorOS), Vivo (FuntouchOS), and Realme devices frequently require a secondary developer toggle ("USB debugging (security settings)" or "Disable permission monitoring") before `shell` `INJECT_EVENTS` succeeds; without it, `injectInputEvent` throws `SecurityException`, which the helper catches and maps to `ERR:inject-denied`.
- Foldable and multi-display devices may have non-zero display IDs or dynamic display cutouts; v1 targets `Display.DEFAULT_DISPLAY` (`0`) only, and foldable/secondary display support is explicitly deferred until measured on hardware.
- Gesture navigation inset widths vary slightly across OEM skins; D8's conservative defaults (`max(48, 5% width)` horizontal, `max(96, 6% height)` top/bottom) err on the safe side on high-DPI phones and are adjustable only in code after hardware measurement (no unguarded agent override).

## 7. CI-provability and test plan

### Provable in CI without Android hardware

1. **Unit tests (`src/engine/adapters/android-app/pinch-*.test.ts`):**
   - `pinch-helper-pins.test.ts`: HTTPS-only URL, 64-hex SHA-256 validation, 64 KiB cap, `O_NOFOLLOW` + `fstatSync` (`uid`, non-symlink, mode `0o022`), symlinked or group/world-writable parent directory refusal on `BROWX_ANDROID_PINCH_DEX_PATH`, `null` pin -> `native-pinch-needs-multitouch-driver`.
   - `adb-pinch-commands.test.ts`: strict confined regexes (`/data/local/tmp/browx-pinch-<16hex>/pinch.dex`), plain `mkdir` + `chmod 0700`, single-invocation positional `sh -c` symlink + `! -w` + `stat` + `sha256sum` + `exec env CLASSPATH=... app_process` argv, integer-only 10-arg validation, `/proc/$pid/cmdline`-verified `SIGTERM` -> `SIGKILL` command, and `[ ! -L "$dir" ] && [ -d "$dir" ] && rm -rf "$dir"` cleanup confinement.
   - `pinch-geometry.test.ts`: float rounding (`Math.round`) before bounds/edge checks, horizontal two-pointer coordinate calculation from `(coords, scale, startOffset, steps)`, G6 display/window bounds refusal, G7 system-edge exclusion strip refusal.
   - `phone-device.test.ts` + `test/architecture/android-phone-device-guard.test.ts`: confirms `AndroidPhoneDevice.prototype.pinch` overrides `AndroidDevice.prototype.pinch`, enforces G2 pre-launch focus fence, G3 mid-gesture focus abort + PID-verified remote kill, G5 shared rate limiter, no-retry `android-device-input-unconfirmed`, and masked first-line errors.
   - Lifecycle close-during-start race test (with synchronous Promise barriers on `push` and `app_process` spawn) proving zero leaked children and guaranteed guarded `rm -rf` cleanup.
2. **CI POSIX stand-in keystone (`test/keystone/android-pinch.keystone.test.ts`):**
   - Uses `gatedDescribe(hostGate(process.platform !== "win32", ...))` and extends `test/keystone/support/fake-adb.ts` to handle plain `mkdir`, `chmod 0700`/`0444`, single-invocation verify+`exec` `app_process` (printing `PID:<n>` and `OK`, `ERR:digest-mismatch`, or `ERR:inject-denied`), PID-verified `kill -TERM`/`kill -9`, and guarded `rm -rf`.
   - Proves through real `createServer`:
     - Unconfigured pin (`null`, no override) refuses with `native-pinch-needs-multitouch-driver`.
     - Valid env override stages via plain `mkdir` + `chmod 0700` to `/data/local/tmp/browx-pinch-<16hex>/pinch.dex`, `chmod 0444`, runs the combined `sha256sum` + `exec app_process` with exact 10 rounded integer args, and returns `PinchReport` with zero serial in output.
     - Tampered device-side DEX triggers `android-pinch-digest-mismatch` and `app_process` is never executed.
     - System-edge coordinate refuses with `android-pinch-system-edge-refused` before touching `adb`.
     - Physical phone session: off-list focus refuses before launch; mid-gesture focus switch aborts, runs `/proc/$pid/cmdline`-verified `kill -TERM` -> `kill -9`, and returns `android-device-foreground-not-allowed`; closing session runs guarded `rm -rf` of the confined dir.
3. **Helper build reproducibility check (once JDK + `d8` CI image exists in S3):**
   - Double-build `helpers/android/pinch/build.sh` in CI and assert identical SHA-256 digests.

### Only real hardware can prove (section 12 Verify items)

CI stand-ins cannot prove AOSP `InputManagerGlobal` / `InputManager` reflection, Android 14+ read-only DEX loading under `/data/local/tmp`, toybox `sha256sum` output format, `ScaleGestureDetector` acceptance in real apps, or OEM security toggles. Those stay explicitly listed in section 12 and marked `fixture-verified` / `not run (hardware)` in the engine evidence table until S3 hardware runs are recorded.

## 8. Decisions (D1 to D12)

| #   | Decision                                      | Recommended default                                                                                                                                                                                                                                                                                                            |
| --- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | Multi-touch injection mechanism               | One-shot Java DEX launched via `CLASSPATH=<dex> app_process / com.kalebtec.browxai.pinch.PinchMain`, using public `MotionEvent.obtain` + narrow `InputManagerGlobal` (API 34+) / `InputManager` (API 29 to 33) reflection.                                                                                                     |
| D2  | Helper command surface                        | Single-purpose one-shot binary: exactly 10 integer positional args for one two-pointer pinch, prints `PID:<n>` then `OK` or `ERR:<token>`, zero network/files/shell/daemon, hard 7 s ceiling.                                                                                                                                  |
| D3  | Binary distribution and build reproducibility | Source in `helpers/android/pinch/`, no checked-in `.dex` in git or npm tarball, reproducible `javac --release 11` + `d8 --min-api 29 --release` double-build check in CI.                                                                                                                                                      |
| D4  | Artifact pin table and local override         | `src/engine/adapters/android-app/pinch-helper-pins.ts` mirroring RFC 0016 D20 (`ANDROID_PINCH_HELPER_PIN = null` until published; env-only `BROWX_ANDROID_PINCH_DEX_PATH` override refusing symlinked/group-writable parents and validated via `openSync(O_NOFOLLOW)` + `fstatSync` for `uid`, mode `0o022`, and `<= 64 KiB`). |
| D5  | Device staging path and verification          | Confined `/data/local/tmp/browx-pinch-<16hex>/pinch.dex` (plain `mkdir` + `chmod 0700` dir, `chmod 0444` file for API 34+ read-only DEX rules); single positional `sh -c` combines `[ ! -L ]` / `[ ! -w ]` / `stat` / `sha256sum` with `exec env CLASSPATH="$dex" app_process ...`.                                            |
| D6  | Pinch coordinate geometry                     | Round float `coords`, `startOffset`, and `endOffset` (`Math.round`) to integer device px BEFORE G6/G7 checks and argv serialization; horizontal symmetric around `(cx, cy)`, matching Playwright `src/page/gestures.ts`, `durationMs = clamp(steps * 20, 180, 2000)`.                                                          |
| D7  | Out-of-bounds endpoint handling               | Refuse with `android-pinch-out-of-bounds` instead of silently clamping (display bounds on emulator; display + app root window bounds on physical devices).                                                                                                                                                                     |
| D8  | System-gesture edge exclusion strips          | Refuse endpoints within `max(48, round(width * 0.05))` px of left/right edges and `max(96, round(height * 0.06))` px of top/bottom edges (`android-pinch-system-edge-refused`).                                                                                                                                                |
| D9  | Physical-device foreground enforcement        | Strict RFC 0017 G5 `mCurrentFocus` check before launch AND 100 ms polling during gestures `>= 150 ms`; abort + PID-verified `SIGTERM` -> `SIGKILL` on focus loss.                                                                                                                                                              |
| D10 | Lifecycle and concurrency                     | Module-level `WeakMap` state, close-during-start guards on push/verify/spawn, `/proc/$pid/cmdline`-verified `SIGTERM` (250 ms grace) -> `SIGKILL`, guarded `[ ! -L "$dir" ] && [ -d "$dir" ] && rm -rf "$dir"` on close, refuse overlapping pinches (`android-pinch-in-progress`).                                             |
| D11 | Fallback when helper unavailable or denied    | Keep `native-pinch-needs-multitouch-driver` when unconfigured; surface precise refusal codes (`android-pinch-api-unsupported`, `android-pinch-inject-denied`, etc.); never degrade to two `input swipe` calls.                                                                                                                 |
| D12 | Capabilities and tool surface                 | No new MCP tool, no new capability (stays under existing `action` + `native-device` session gate), no change to `gesture_pinch` wire schema.                                                                                                                                                                                   |

## 9. Slice plan and estimates

| Slice | Scope                                                                                                                                                                                                                                                                                                                                                                                                       | Releasable alone                                                                                   | Builder estimate            |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------- |
| S1    | Helper source (`helpers/android/pinch/src/com/kalebtec/browxai/pinch/PinchMain.java`), deterministic `build.sh`, `pinch-helper-pins.ts` (null release pin + env-only `O_NOFOLLOW`/`uid`/parent-safe override), `adb-pinch-commands.ts` (plain `mkdir`, single-invocation verify+`exec` `app_process`, `/proc/$pid/cmdline`-verified kill, guarded `rm -rf`), and unit tests.                                | Yes (no runtime behaviour change yet).                                                             | 6 to 10 hours               |
| S2    | `AndroidDevice.pinch` + `AndroidPhoneDevice.pinch` (G2/G3 pre+during foreground poll, G5 rate limiter, G6/G7 bounds and edge checks, no-retry transport), `NativeActionSubstrate` pinch dispatch (preserving `native-pinch-needs-multitouch-driver` when pin is `null` and override unset), `WeakMap` close-during-start lifecycle, `fake-adb` extension, unit tests, and `android-pinch.keystone.test.ts`. | Yes (opt-in via `BROWX_ANDROID_PINCH_DEX_PATH`; default refusal unchanged until S3 publishes pin). | 8 to 12 hours               |
| S3    | Reproducible CI helper build & release artifact path (pinned JDK + `d8` container), populate `ANDROID_PINCH_HELPER_PIN`, run Verify items V1 to V10 on real Android emulator + physical phone, update `docs/threat-model.md`, `docs/tool-reference.md`, `README.md`, and `CHANGELOG.md`.                                                                                                                    | Yes, after S2.                                                                                     | 4 to 6 hours + hardware run |

## 10. Explicit non-goals

- **No general-purpose device input injection API:** The helper never accepts arbitrary `MotionEvent` streams, key events, or arbitrary class/method invocation.
- **No rotate or 3+ finger gestures yet:** `gesture_rotate` and three-finger gestures are out of scope for v1.
- **No iOS changes:** `ios-app` already supports `gesture_pinch` through WebDriverAgent's XCUITest pinch route.
- **No persistent device daemon, listening socket, or installed APK:** Every pinch is a bounded one-shot `app_process` run with zero installed packages.
- **No degraded single-finger fallback:** Two concurrent `adb shell input swipe` calls remain permanently rejected.

## 11. Semver and docs impact

- `gesture_pinch` is an existing tool with no input or output schema change, and `android-app` sits behind off-by-default `native-device`. No stable-surface clock reset and no breaking change.
- Docs to update in S2/S3: `docs/threat-model.md` (helper digest pin, `/data/local/tmp` staging, mid-gesture G5 abort, OEM limits), `docs/tool-reference.md` (`android-app` `gesture_pinch` row, `BROWX_ANDROID_PINCH_DEX_PATH` env var, engine evidence table), `docs/rfcs/README.md`, `README.md`, and `CHANGELOG.md`.

## 12. Verify on hardware

None of these items has been run on an Android emulator or physical device; every API claim above comes from AOSP knowledge and must be verified on real targets in S3 before recording hardware evidence:

1. **V1 (API 29 to 33 vs API 34 to 35 injection route):** Confirm `InputManagerGlobal.getInstance().injectInputEvent(event, 2)` succeeds from `app_process` on Android 14 (API 34) and Android 15 (API 35) stock emulators and a physical phone, and `InputManager.getInstance().injectInputEvent(event, 2)` succeeds on Android 10 to 13 (API 29 to 33).
2. **V2 (Android 14+ read-only DEX loading):** Confirm `chmod 0700` dir + `chmod 0444` `pinch.dex` under `/data/local/tmp/browx-pinch-<16hex>/` loads cleanly via `CLASSPATH=... app_process` on API 34 and API 35 with no writable-DEX `SecurityException`.
3. **V3 (Toybox `sha256sum` and `stat -c '%s'` output):** Confirm exact stdout format (`<64hex>  <path>`) and exit codes of `sha256sum`, `stat -c '%s'`, and `[ -L ]` across API 29 to 35 emulator and physical OEM shells.
4. **V4 (Real `ScaleGestureDetector` acceptance):** Confirm real Android apps (Google Maps / OpenStreetMap / photo gallery / React Native `PinchGestureHandler`) zoom in on `scale > 1` and zoom out on `scale < 1` with default `steps = 12` and `durationMs = 240`, with zero unintended fling or scroll side effects.
5. **V5 (`ACTION_CANCEL` recovery):** Confirm `ACTION_CANCEL` runs cleanly on internal helper timeout/injection error (leaving no stuck touch pointer), and measure whether `SIGTERM` during the 250 ms grace window triggers `PinchMain`'s shutdown hook in ART before `SIGKILL` escalation (noting `SIGKILL` itself cannot run Java recovery).
6. **V6 (`PID:<n>` and `/proc/$pid/cmdline` teardown):** Confirm `Process.myPid()` printed on line 1 matches the `app_process` PID whose `/proc/$pid/cmdline` is readable by `uid=2000` and contains `app_process`, and that `SIGTERM` -> `SIGKILL` leaves zero orphaned processes after abort or `close_session`.
7. **V7 (Mid-gesture G5 foreground poll latency):** Measure `dumpsys window` poll latency during a 300 to 600 ms pinch over USB and wireless debugging, verifying polling does not stall or noticeably delay injection.
8. **V8 (System-gesture edge margins):** Verify D8 edge margins (`max(48, 5% w)`, `max(96, 6% h)`) prevent accidental Back, notification-shade, and Home gestures across gesture-navigation and 3-button-navigation devices.
9. **V9 (OEM security toggles):** Test on at least one non-Pixel OEM phone (Xiaomi/Samsung/OnePlus) to capture exact `SecurityException` text when USB input toggles are off and confirm clean `android-pinch-inject-denied` mapping.
10. **V10 (Reproducible `d8` output):** Confirm `helpers/android/pinch/build.sh` produces byte-identical `.dex` files across two separate CI machines/runs with identical SHA-256 digests.

## Honest limits

- Written solely from reading `src/` and knowledge of AOSP API 29 to 35; no Java helper was compiled and no Android emulator or physical device was tested.
- A narrow TOCTOU window still exists between the G2/G3 foreground read and individual injected `MotionEvent` frames, and non-focused overlays or notification banners do not trip `mCurrentFocus` (same residual limit as RFC 0017).
- `InputManagerGlobal` / `InputManager.injectInputEvent` are `@hide` framework APIs; a future Android release could restrict `app_process` reflection, requiring the `am instrument` contingency noted in section 1.
- Display ID `0` (`DEFAULT_DISPLAY`) only in v1; secondary displays and split-screen multi-window coordinates are unmeasured.

## References

- [RFC 0008](0008-native-app-control.md): native app control model and `android-app` engine.
- [RFC 0016](0016-native-desktop-engines.md): D20 artifact SHA-256 pin table and helper distribution pattern.
- [RFC 0017](0017-android-physical-device.md): physical Android device guard rails (G1 to G14) and `AndroidPhoneDevice` chokepoint.
- [`docs/threat-model.md`](../threat-model.md): `native-device` posture.
- [`docs/tool-reference.md`](../tool-reference.md): `gesture_pinch` and `android-app` reference.
