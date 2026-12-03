# Android Multi-Touch Pinch Hardware Verification Runbook (RFC 0018 V1-V10)

Manual verification runbook for the Android helper DEX on `android-app` against real Android emulators (API 29 to 35) and an allowlisted physical Android phone: `gesture_pinch` (RFC 0018 section 12) and the secret text entry point a `native-secrets` blind fill uses (RFC 0019, section 4 below).

**Current evidence posture:** CI proves `javac --release 11` + pinned `r8-9.5.34.jar` (`d8 --min-api 29 --release`) double-build byte reproducibility (`.woodpecker/android-helper.yml`) and end-to-end runtime / guard-rail behavior against the POSIX stand-in `adb` fixture (`test/keystone/android-pinch.keystone.test.ts`). **Nothing below has been verified on a real Android emulator or physical phone yet.** `ANDROID_PINCH_HELPER_PIN` stays `null` and no `.dex` binary is shipped in the npm tarball until a maintainer runs V1 through V10 on real hardware and publishes a signed release artifact.

## 1. Local build and opt-in setup

No Android SDK installation is required to build the helper DEX; any OpenJDK 11+ (`javac` and `java`) suffices:

```bash
# 1. Fetch and SHA-256 verify Google's official com.android.tools:r8:9.5.34 JAR
D8_JAR="$(bash helpers/android/pinch/fetch-d8.sh)"

# 2. Build into a private 0700 directory (host override check rejects group/world-writable parents)
mkdir -p "$HOME/.browxai-helpers/android" && chmod 0700 "$HOME/.browxai-helpers/android"
D8_JAR="$D8_JAR" bash helpers/android/pinch/build.sh --out "$HOME/.browxai-helpers/android/browxai-pinch.dex"

# 3. Verify host override posture with browxai doctor
BROWX_ENGINE=android-app \
  BROWX_ANDROID_PINCH_DEX_PATH="$HOME/.browxai-helpers/android/browxai-pinch.dex" \
  pnpm browxai doctor --verbose
```

Confirm the `android-pinch` doctor row reports `pinch helper override valid (<bytes> bytes, sha256 <prefix>...)` with zero warnings.

## 2. Known limitation: `adb root` emulators

On stock Android phones and non-rooted emulators, `adb shell` runs as `uid=2000` (`shell`), where `chmod 0444` makes POSIX `[ -w "$dex" ]` evaluate false (read-only). On emulators switched to `adb root` (`uid=0`), POSIX `[ -w "$dex" ]` evaluates true even on a `0444` file and the on-device verification script fails closed with `android-pinch-digest-mismatch:unsafe-staged-dex`. Run `adb unroot` (or use a stock `user` / `userdebug` shell as `uid=2000`) before testing.

## 3. Manual hardware verification checklist (V1 to V10)

Record device model, Android release, API level (`ro.build.version.sdk`), and date for every item passed:

- [ ] **V1 (API 29-33 vs API 34-35 injection route):** Run `gesture_pinch` with `scale: 2` on both an API 29-33 target (`InputManager.getInstance()`) and an API 34-35 target (`InputManagerGlobal.getInstance()`). Confirm `ok: true` with no hidden-API reflection failure.
- [ ] **V2 (Android 14+ read-only DEX loading):** On API 34 and API 35, confirm staging into `/data/local/tmp/browx-pinch-<16hex>/pinch.dex` (`chmod 0700` dir, `chmod 0444` DEX) loads cleanly through `CLASSPATH=... app_process` with no writable-DEX `SecurityException`.
- [ ] **V3 (Toybox `sha256sum`, `stat -c '%s'`, `[ -L ]`, and `[ ! -w ]`):** Confirm the combined verify+exec shell script passes cleanly on stock `uid=2000` shells across API 29-35 emulator and physical OEM builds, and confirm tampering with the staged file on device refuses with `android-pinch-digest-mismatch` and removes the staged directory.
- [ ] **V4 (Real `ScaleGestureDetector` acceptance):** Drive a real zoomable view (map, image viewer, or pinch test app) with default `steps: 12` (`durationMs = 240`). Confirm `scale: 2` zooms in and `scale: 0.5` zooms out with no unintended fling or scroll side effects.
- [ ] **V5 (`ACTION_CANCEL` recovery):** Trigger an internal timeout or mid-gesture host abort (`close_session` or focus switch on a physical phone). Confirm the app is not left with a stuck touch pointer, and record whether `SIGTERM` during the 250 ms grace window invokes `PinchMain`'s shutdown hook in ART before `SIGKILL` escalation.
- [ ] **V6 (`PID:<n>` and `/proc/$pid/cmdline` teardown):** Confirm `Process.myPid()` printed on stdout line 1 matches the live `app_process` PID, `/proc/$pid/cmdline` is readable by `uid=2000` and contains `app_process`, and abort/`close_session` leaves zero orphaned `app_process` processes and zero `/data/local/tmp/browx-pinch-*` directories.
- [ ] **V7 (Mid-gesture G3 foreground poll latency):** On an allowlisted physical phone (`BROWX_ANDROID_DEVICE_ALLOWLIST`, `BROWX_ANDROID_DEVICE_APPS`, `BROWX_ANDROID_APP_ID`), measure `dumpsys window` poll latency during a 300-600 ms pinch over USB and wireless debugging, and confirm switching away mid-pinch aborts immediately with `android-device-foreground-not-allowed` and zero serial leaks.
- [ ] **V8 (System-gesture edge strips):** Verify D8 margins (`max(48, round(width * 0.05))` horizontal, `max(96, round(height * 0.06))` vertical) prevent accidental Back, notification-shade, and Home/Recents triggers on both gesture-navigation and 3-button-navigation devices.
- [ ] **V9 (OEM security toggles):** Test on at least one non-Pixel OEM phone (for example Xiaomi, Samsung, or OnePlus) with OEM USB input toggles off and on. Confirm toggled-off refusal maps cleanly to `android-pinch-inject-denied` without crashing or leaking the device serial.
- [ ] **V10 (Cross-machine reproducible `d8` output):** Compare the SHA-256 and byte length built locally via `fetch-d8.sh` + `build.sh` against the SHA-256 printed by `.woodpecker/android-helper.yml` (`helper-compile-check`) and confirm byte-for-byte equality.

## 4. Secret text entry point (RFC 0019 V1 to V6, V10)

The same DEX carries `com.kalebtec.browxai.pinch.TextMain`, which a `native-secrets` blind `fill` launches with one mode word (`type` or `clear-type`) in argv and at most 64 bytes of printable ASCII on stdin. A rebuilt DEX changes the digest for both entry points, so run this list alongside V1 to V10 above before publishing a pin. Use a fixture app with an `EditText` of `inputType=textPassword`, and a throwaway value of 20 or more characters so it spans two chunks. Server setup: `BROWX_CAPABILITIES` includes `native-device,secrets,native-secrets`, `BROWX_NATIVE_SECRET_NAMES` lists the name, the secret is registered with `scope: "app://<package>"`, and `BROWX_ANDROID_PINCH_DEX_PATH` points at the built DEX.

- [ ] **Stdin reaches the helper (V1):** On API 29-33 and API 34-35 emulators, the fill returns `ok: true` and the login succeeds. This proves `adb shell` forwards the host's stdin to `app_process` and closes it at end of input.
- [ ] **Select-all clears a password field:** Prefill the field, then fill. Confirm only the new value is present afterwards. If Ctrl+A does not select in a password field on some build, record the build and treat clearing as unsupported there.
- [ ] **Symbol coverage (V2):** Fill a value holding every printable ASCII punctuation character. Confirm each one lands, and confirm a value with a non-ASCII character refuses with `native-secret-unsupported-chars` before anything is typed.
- [ ] **Echo window (V3, physical phone):** With `show_password` at `1`, take a `screenshot` immediately after the fill returns and confirm no clear character shows after the 2,000 ms settle. Record the OEM skin.
- [ ] **No leak in process lists or logs (V4):** During a fill, run `ps -ef` on the host and `adb shell ps -A -o PID,ARGS` and `adb logcat -d` on the device. Confirm the value appears nowhere.
- [ ] **Focus abort (V6):** Pull down the notification shade or switch apps between chunks. Confirm the fill refuses with `native-secret-focus-lost` and the second chunk never lands.
- [ ] **Video refusal and replay (V10):** Confirm a fill refuses with `native-secret-video-active` while native video records, and that a `.browx` archive of a successful fill holds only `native/secret-typed` with the alias and the app id.

## 5. Maintainer pin-table procedure (manual only)

Never commit a compiled `.dex` binary into git or the npm tarball, and never automate pin-table commits. Once V1 through V10 and the secret text items in section 4 pass and a release asset is published over HTTPS (for example on GitHub Releases):

1. Compare the locally built DEX SHA-256 with the CI log from `.woodpecker/android-helper.yml`.
2. Print the exact TypeScript pin snippet:

```bash
bash helpers/android/pinch/print-pin.sh \
  --dex "$HOME/.browxai-helpers/android/browxai-pinch.dex" \
  --version 0.25.0 \
  --url "https://github.com/kalebteccom/browxai/releases/download/v0.25.0/browxai-pinch.dex"
```

3. Paste the printed `ANDROID_PINCH_HELPER_PIN` object into `src/engine/adapters/android-app/pinch-helper-pins.ts` in a reviewed PR, update the `android-app` Engine Evidence rows in `docs/tool-reference.md` with the hardware test details and date, and run the full test and package-audit gates.
