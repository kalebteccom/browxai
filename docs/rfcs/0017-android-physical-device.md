# RFC 0017: The `android-app` engine on a physical Android device

**Date:** 2026-11-30
**Status:** Accepted. Decisions D1 to D16 are signed off with their recommended defaults. S1 (the emulator-only gate) shipped in 0.23.0 and S2 (the opt-in guarded physical-device path) in 0.24.0, unverified on hardware. S3 (manual hardware keystone and evidence run) is open.
**Trigger:** An audit of the `android-app` engine found that `pickSerial` leases any serial `adb devices` reports in state `device`, so a plugged-in physical Android phone is driven with no guard rails beyond an emulator. Closing that gap first with an emulator-only gate (S1) and then with an opt-in guarded physical-device path (S2 and S3) requires a signed design record mirroring [RFC 0014](0014-ios-real-device-engine.md).

## What this is for

The `android-app` engine was built to drive an app on an Android emulator. Because `adb` speaks the same protocol to emulators and USB or wireless physical phones, a server running with `native-device` enabled currently drives a plugged-in physical phone with no device allowlist, no app allowlist, no foreground fence, no key filter, no deep-link restriction, and no uninstall or data-clear guard.

This RFC specifies a two-stage fix:

1. **Close the gap immediately (S1):** classify every `adb` serial into emulator or physical device, refuse all non-emulator serials, hide physical devices from `device_list` (count only), restrict the live keystone gate to emulators, and align the docs.
2. **Add an opt-in guarded physical-device lane (S2 and S3):** mirror the guard rails of [RFC 0014](0014-ios-real-device-engine.md) section 6 behind explicit operator-set environment variables (`BROWX_ANDROID_DEVICE_ALLOWLIST`, `BROWX_ANDROID_DEVICE_APPS`, `BROWX_ANDROID_APP_ID`), enforce every rail through a single subclass chokepoint pinned by an architecture test, add `browxai doctor` checks, and add a manual real-device keystone.

A phone holds personal data, signed-in accounts, payment instruments, messaging apps and system settings. Most of this RFC is about what the engine refuses to do on a physical device.

## Measured facts

Read from `src/` on `main`. Nothing below was run against hardware.

| Fact                                                                                      | Where in `src/`                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No emulator versus physical-device check when picking a serial                            | `src/engine/adapters/android-app.engine.ts` (`pickSerial` filters on `state === "device"` only). `isEmulatorSerial` (`android-app/adb-commands.ts`) is read only for the informational `emulator` flag (`android-app/emulator.ts`) and by `device_shutdown`.                                    |
| No device allowlist, app allowlist, foreground fence, rate limit, scheme list or key list | `android-app/device.ts` (`tap`, `swipe`, `motionEvent`, `typeText`, `keyEvent`, `install`, `uninstall`, `launchApp`, `terminateApp`, `clearApp`, `openDeepLink`). None calls a policy.                                                                                                          |
| No app guard on the Android session handle                                                | `src/session/native-session.ts` builds the handle with no `appGuard`. `NativeSessionHandle.appGuard` is optional (`src/engine/native-types.ts`), and `holdNativeApp` passes straight through when it is absent (`src/tools/native-app-hold.ts`), so `native_device_app` never fires on Android. |
| Any key code reaches the device                                                           | `src/page/native-actions.ts`: `power`, `appswitch`, `menu`, `search` map to key codes, and any `KEYCODE_*` string passes through unchecked via `press` (`src/page/action-substrate-android-app.ts`).                                                                                            |
| A deep link can open any app                                                              | `android-app/adb-commands.ts`: `am start -a android.intent.action.VIEW -d <url>` with no package pin and no scheme check.                                                                                                                                                                       |
| Uninstall and data clear are open                                                         | `src/tools/native-device-tools.ts` (`app_uninstall`, `app_reset`) calls `lifecycle.uninstall` and `lifecycle.reset` (`android-app/lifecycle.ts`) with no guard. `pm clear` on a physical device deletes logged-in app state.                                                                    |
| `device_list` reads every attached device                                                 | `android-app/emulator.ts` runs `getprop` for model, release and API level on every ready device, and `native-device-tools.ts` returns serial, model and release for all of them.                                                                                                                |
| The live keystone can pick a plugged-in phone                                             | `test/keystone/android-device-gate.ts` returns the first `device` row as `ready`, whatever its serial.                                                                                                                                                                                          |
| Docs describe the gap as policy only                                                      | `docs/threat-model.md` ("real devices are out of scope by policy, not by mechanism") and `docs/tool-reference.md`.                                                                                                                                                                              |

What an agent reaches on a physical phone that it cannot reach on an emulator is the list in [RFC 0014](0014-ios-real-device-engine.md) section 6 (personal data, signed-in accounts, money, speaking as the owner, the device itself, the screen as a read channel, and input landing in whichever app is frontmost). Android adds four platform-specific surfaces:

- `adb shell input keyevent` accepts `KEYCODE_CALL`, `KEYCODE_ENDCALL`, `KEYCODE_POWER`, `KEYCODE_SLEEP`, `KEYCODE_ASSIST`, `KEYCODE_SETTINGS`, `KEYCODE_ENVELOPE` and similar codes, and `press` passes any `KEYCODE_*` string through.
- `am start -a VIEW -d <url>` resolves to whichever installed app claims the scheme, so a `tel:`, `sms:`, `market:` or `content:` link leaves the app under test.
- `pm clear` and `pm uninstall` are one call each.
- A window drawn over the app (an accessibility overlay or chat bubble) is not the focus window, so a fence on the focus window does not see it.

## Scope

In scope:

- Refusing non-emulator serials by default (S1).
- Driving one operator-allowlisted physical Android device over `adb` (USB preferred, or an existing wireless debugging session) with every guard rail in section 2 enforced (S2).
- Manual hardware keystone, runbook, doctor checks, and evidence recording (S3).

Out of scope:

- Physical Android devices as a supported product surface. The posture is guarded and unverified on hardware; `docs/roadmap.md` keeps its "not planned as a supported surface" position with updated wording (D15).
- Adding `adb connect`, `adb pair`, `adb tcpip`, `adb root`, `adb remount`, `adb reboot`, or `adb shell` with a caller-supplied command string. The argv-only rule in `adb-commands.ts` stays untouched.
- CI runs against physical phones. Automated CI tests use unit fakes and a POSIX stand-in `adb` keystone; real-phone verification stays a manual lane.
- Changing emulator behaviour. Emulator sessions keep `press power`, `app_uninstall`, `app_reset`, raw `KEYCODE_*` codes, and foreground adoption unchanged.
- Modifying iOS, desktop, or browser engine paths, or materialising registered secrets over `adb`.

## 1. Device classification and target selection

**Serial classification (D3).** Every serial reported by `adb devices` is classified purely by shape, using the same signal `device_shutdown` already trusts:

- `emulator`: matches `^emulator-\d+$` (for example `emulator-5554`).
- `device`: everything else, including USB hardware serials (`0123456789ABCDEF`), `host:port` endpoints (`192.168.1.5:5555`, `localhost:5555`), wireless-debugging service names (`adb-XXXX._adb-tls-connect._tcp`), malformed strings (`emulator-5554x`), and third-party emulators that list as `host:port` (Genymotion, Cuttlefish, WSA).

Anything not provably a standard Android emulator is treated as a physical device. No `getprop` call runs to classify a device: a `ro.kernel.qemu` double check is rejected because it cannot be verified in CI and a connected device supplies the property itself. A hostile USB gadget presenting a forged `emulator-5554` serial string is outside the threat model (an operator plugs in their own phone).

**No target switch variable (D2).** Unlike iOS (`BROWX_IOS_TARGET`), Android introduces no target variable. On iOS, simulator and phone both answer on WebDriverAgent, so the server needed an explicit mode switch. On Android, `adb` names the class of each attached target host-side, so the serial decides. Fewer variables leave fewer half-configured states.

**Environment only, never config-store keys.** All physical-device variables (`BROWX_ANDROID_DEVICE_ALLOWLIST`, `BROWX_ANDROID_DEVICE_APPS`, `BROWX_ANDROID_APP_ID`, `BROWX_ANDROID_DEVICE_URL_SCHEMES`, `BROWX_ANDROID_DEVICE_MAX_*`) are read strictly from the server process environment. None becomes a `set_config` key, so an agent cannot widen its own reach or persist device access into `<workspace>/config.json`.

**Discovery and `device_list` (D12).**

- In S1, `device_list` lists emulators only, runs no `getprop` against non-emulator serials, and reports the number of ready physical devices as a single count, `androidDevicesNotAllowed`, with no serial, model, release, or API level.
- In S2, `device_list` lists emulators and allowlisted physical devices (serial, model, release, API level) and counts every non-allowlisted physical device in `androidDevicesNotAllowed`. No `getprop` ever runs against a device off the allowlist.

## 2. Guard rails (G1 to G14, install, and transport)

All guard rails below apply to physical devices only. Emulator sessions are unchanged.

| Rail                       | Android form                                                                                                                                                                                                                                                                                                      | Differs from RFC 0014                                                                                                         | Refusal code                                                                   |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| G1 device allowlist        | `BROWX_ANDROID_DEVICE_ALLOWLIST`: comma-separated exact `adb devices` serials. Required for any non-emulator serial. `BROWX_ANDROID_APP_SERIAL` (existing) names one entry; with a single-entry allowlist it may be omitted. Never matches a model. Never picks a device because it is the only one attached.     | No target switch variable (D2).                                                                                               | `android-device-not-allowlisted`                                               |
| G2 app allowlist           | `BROWX_ANDROID_DEVICE_APPS`: comma-separated exact package names, no wildcard or prefix. Checked by session open, `app_launch`, `app_terminate` and `app_install`. `app_list` returns installed packages on the list and nothing else, not even a count.                                                          | Case-sensitive match (Android package names are case-sensitive; iOS compares without case).                                   | `android-device-app-not-allowed`                                               |
| App under test             | `BROWX_ANDROID_APP_ID`, required for a physical device only, must be on `BROWX_ANDROID_DEVICE_APPS`. Session open launches it and requires it to be frontmost. Emulator sessions keep adopting the foreground app.                                                                                                | New variable (iOS already had `BROWX_IOS_APP_ID`).                                                                            | `android-app-no-package`, `android-device-launch-not-frontmost`                |
| G3 confirmation            | Reuses the existing `native_device_app` confirm hook. A launch or install of a package off the list asks a person every time, refuses with no human channel, and cannot be granted by `approve_actions`. Wired via an `appGuard` on the Android handle.                                                           | No new hook. Hook text and hint in `src/policy/confirm.ts` become platform-neutral instead of naming `BROWX_IOS_DEVICE_APPS`. | `android-device-app-not-allowed`                                               |
| G4 system apps             | A package is a system app if `pm list packages -s` reports it, or its name starts with `android.`, `com.android.` or `com.google.android.`. Refused unless listed verbatim in `BROWX_ANDROID_DEVICE_APPS`, and a listed system app still requires confirmation on every launch.                                   | Android has no single vendor prefix like `com.apple.`, so two signals are combined (D7).                                      | `android-device-system-app`                                                    |
| G5 foreground fence        | Before every input (`tap`, `swipe`, `motionEvent`, `typeText`, `keyEvent`), every hierarchy dump and every screenshot, read the focus window's package via `foreground()` (`dumpsys window`) and require it on `BROWX_ANDROID_DEVICE_APPS`.                                                                       | An overlay window is not the focus window, and focus can be `null` mid-transition.                                            | `android-device-foreground-not-allowed`                                        |
| G6 system dialogs          | The permission controller and notification shade belong to other packages, so G5 stops the agent. A person taps them, or the operator pre-grants the permission.                                                                                                                                                  | Same.                                                                                                                         | `android-device-foreground-not-allowed`                                        |
| G7 deep links              | `BROWX_ANDROID_DEVICE_URL_SCHEMES`, empty by default (every deep link refuses). The intent is pinned to the app under test with `am start -p <package>`, so another app claiming the scheme cannot take over.                                                                                                     | `-p` package pin is Android-specific (D9).                                                                                    | `android-device-scheme-not-allowed`                                            |
| G8 keys                    | Allowed on a physical device: `back`, `home`, `enter`, `tab`, `escape`, `backspace`, `delete`, `space`, the four arrows, `volumeup`, `volumedown`, and single typed characters. Everything else, including every raw `KEYCODE_*`, refuses. After `home`, G5 blocks input until an allowed app is frontmost again. | Larger vocabulary than iOS; `power`, `menu`, `search`, `appswitch` are excluded.                                              | `android-device-key-refused`                                                   |
| G9 never unlock            | The engine sends no wake, sleep or power key, sends no unlock swipe, and never calls `wm dismiss-keyguard`. A locked screen shows the keyguard, which fails the frontmost check at open and G5 afterwards.                                                                                                        | Lock state is inferred from the foreground fence with no `dumpsys` keyguard parse in v1 (D10).                                | `android-device-launch-not-frontmost`, `android-device-foreground-not-allowed` |
| G10 rate limits            | Per session: 5 installs, 30 launch or terminate calls, 20 deep links, 3,000 inputs, 5 inputs per second. Overrides via `BROWX_ANDROID_DEVICE_MAX_INSTALLS`, `_MAX_LAUNCHES`, `_MAX_DEEP_LINKS`, `_MAX_INPUTS`, `_MAX_INPUTS_PER_SECOND`. A mistyped value refuses the session.                                    | Same defaults as RFC 0014.                                                                                                    | `android-device-rate-limit`, `android-device-rate-limit-invalid`               |
| G11 one session per device | Existing serial lease table (`native-device-leased` in `android-app.engine.ts`). Kept unchanged.                                                                                                                                                                                                                  | None.                                                                                                                         | `native-device-leased`                                                         |
| G12 no removal             | `app_uninstall` and `app_reset` refuse on a physical device, allowlisted package or not.                                                                                                                                                                                                                          | Both work on emulators, so this refusal is physical-device only.                                                              | `android-device-uninstall-refused`, `android-device-reset-refused`             |
| G13 visibility             | When `BROWX_ANDROID_DEVICE_ALLOWLIST` is non-empty, the `native-device` startup warning adds a line with model, Android release and count of allowlisted apps (never a serial or `host:port`). Each install, launch, terminate and deep link on a physical device logs its package or scheme.                     | Allowlisted serial may appear in `device_list`, matching iOS identifier visibility.                                           | none                                                                           |
| G14 close                  | Closing a physical-device session force-stops the app under test if it is allowlisted, releases the lease, and touches nothing else. Emulator close stays lease-release only.                                                                                                                                     | Today's Android close only releases the lease (D14).                                                                          | none                                                                           |
| Install                    | `app_install` on a physical device reads the APK package name first via `aapt2 dump packagename` (`PATH` or `$ANDROID_HOME/build-tools/*`), checks it against G2, G3 and G4, and refuses any APK whose package cannot be read. Never passes `-g`, `-d` or `-t` to `adb install`.                                  | Replaces iOS `plutil` bundle inspection (D13).                                                                                | `android-device-install-unverifiable`, `android-device-install-failed`         |
| Transport                  | Physical-device errors keep only `adb`'s first output line and mask `host:port` endpoints instead of echoing full argv. Reads retry once after 1 s. Input actions never retry; a transport failure during input reports `android-device-input-unconfirmed`.                                                       | Today `adb-failed` echoes full argv.                                                                                          | `android-device-input-unconfirmed`                                             |

### What the guard rails do not cover

- Actions inside an allowlisted app: if the app under test has a "Send" or "Buy" button, the agent can tap it. Use a dedicated test phone with test accounts.
- Overlay windows and notification banners drawn above an allowlisted app: they are not the focus window, so they can appear in screenshots and intercept taps without tripping G5.
- Time-of-check to time-of-use between the foreground read and the input dispatch: focus can shift between the two `adb` calls.
- Work-profile and secondary-user package clones, which share a package name across Android users.
- Any other local process running as the same OS user that invokes `adb` directly.

## 3. Session open order on a physical device

Mirrors [RFC 0014](0014-ios-real-device-engine.md) section 3. Each step refuses before the next can touch the phone:

1. **Read settings:** parse `BROWX_ANDROID_DEVICE_ALLOWLIST`, `BROWX_ANDROID_DEVICE_APPS`, `BROWX_ANDROID_APP_ID`, `BROWX_ANDROID_DEVICE_URL_SCHEMES`, and `BROWX_ANDROID_DEVICE_MAX_*`. Refuse invalid or missing settings before issuing any `adb` call other than `adb devices`.
2. **Check `adb devices`:** the selected serial must appear in state `device`. State `unauthorized` refuses with `android-device-unauthorized` (prompting the operator to accept the RSA dialog on the phone); `offline` or absent refuses with `android-device-disconnected`.
3. **Take the lease:** acquire the per-serial lease (`native-device-leased` on contention).
4. **Launch and verify foreground:** launch `BROWX_ANDROID_APP_ID` through the app guard (G2, G4) and verify that `foreground()` reports it as frontmost (`android-device-launch-not-frontmost` if locked or obscured).
5. **Wire guarded handles:** construct `AndroidPhoneDevice` and the `NativeSessionHandle` carrying `appGuard`.

Any refusal after step 3 releases the serial lease before returning.

## 4. Code shape and enforcement

**Single chokepoint.** Every input, read and lifecycle operation on `android-app` already flows through `AndroidDevice` (`src/engine/adapters/android-app/device.ts`): `NativeActionSubstrate` accepts it as `NativeInputIO`, `NativeScreen` calls `device.dumpHierarchy()`, capture calls `device.screenshot()`, and `AndroidLifecycle` wraps it. Subclassing it as `AndroidPhoneDevice extends AndroidDevice` places every physical-device guard rail on one boundary without changing any substrate in `src/page/*`.

**Machine-enforced completeness.** A new architecture fitness test, `test/architecture/android-phone-device-guard.test.ts`, inspects `AndroidDevice.prototype` and asserts that every own method is either overridden on `AndroidPhoneDevice` or listed in an explicit allowlist of pure metadata reads (`prop`, `sdkLevel`, `screenSize`). Any new method added to `AndroidDevice` that omits a guard fails the test suite.

**No new capability.** `native-device` already gates `android-app` at engine registration and on every `device_*` / `app_*` tool. No tool, capability, or config-store key is added.

**Rate limiter placement (D11).** Place the per-session limiter in `src/engine/adapters/android-app/device-limits.ts` with the same defaults as iOS and desktop. If `pnpm jscpd:check` flags the third copy, extract a shared limiter in the same slice or a dedicated cleanup PR.

**Planned file map (S1 to S3):**

- New under `src/engine/adapters/android-app/` (each paired with a `.test.ts`): `device-config.ts`, `device-settings.ts`, `device-app-policy.ts`, `device-limits.ts`, `phone-device.ts`, `device-session.ts`, `device-discovery.ts`, `device-startup.ts`, `apk-package.ts`.
- New elsewhere: `src/cli/doctor-android-device.ts`, `test/architecture/android-phone-device-guard.test.ts`, `test/keystone/android-device-guard.keystone.test.ts`, `test/keystone/android-device.keystone.test.ts`, `test/keystone/support/fake-adb.ts`, `docs/rfcs/0017-android-physical-device.md`.
- Edited: `src/engine/adapters/android-app.engine.ts`, `android-app/adb-commands.ts`, `android-app/emulator.ts`, `android-app/lifecycle.ts`, `src/session/native-session.ts`, `src/tools/native-device-tools.ts`, `src/tools/native-app-hold.ts`, `src/policy/confirm.ts`, `src/engine/index.ts`, `src/server.ts`, `src/cli/doctor.ts`, `src/cli/doctor-summary.ts`, `test/keystone/android-device-gate.ts`, `test/keystone/android-app.keystone.test.ts`, and the docs listed in section 8.

## 5. What `doctor` checks

`browxai doctor` gains an `android-device` group (wired into `src/cli/doctor-summary.ts` and `src/cli/doctor.ts` beside `iosDeviceChecks`). It appears when `BROWX_ANDROID_DEVICE_ALLOWLIST` is non-empty or `android-app` is the selected engine. Every row is informational or a warning; none fails doctor. Rows never print a serial, a `host:port` address, or a device name.

| Row             | Source                                                                                | Warn when                                                                          |
| --------------- | ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `adb` present   | `adb version`                                                                         | missing                                                                            |
| Allowlists      | `BROWX_ANDROID_DEVICE_ALLOWLIST`, `BROWX_ANDROID_DEVICE_APPS`, `BROWX_ANDROID_APP_ID` | unset, empty, or app id not on the app list                                        |
| Device listed   | `adb devices`                                                                         | no allowlisted serial listed                                                       |
| Device state    | `adb devices` state column                                                            | `unauthorized` (accept RSA prompt) or `offline`                                    |
| Class           | serial shape                                                                          | allowlisted serial matches `emulator-<digits>` (allowlist is for physical devices) |
| Release and API | `getprop` on allowlisted device only                                                  | API below 30 (`touch_*` refuse)                                                    |
| Package reader  | `aapt2 --version`                                                                     | missing (`app_install` will refuse)                                                |
| Screen          | foreground fence read on app id                                                       | focus window is not the allowlisted app (locked or another app in front)           |

## 6. Secrets and personal data

- Registered secrets do not materialise on `android-app` (`adb shell input text` would place the raw secret in host argv, device process argv, and error logs).
- Physical serials off the allowlist are never queried with `getprop`, never returned in `device_list`, and never logged.
- Physical-device transport errors keep only the first line of `adb` output and mask `host:port` addresses.
- Startup warnings and `doctor` output print model, Android release and allowlisted app count only, never a serial or network address.
- Fixtures and tests use synthetic serials only.

## 7. Tests and keystones

**Unit tests (CI, fake `AndroidDeviceIO`, no `adb`):**

- `device-config.test.ts`: serial classification (`emulator-5554`, USB hex serial, `host:port`, `localhost:5555`, wireless TLS service name, `emulator-5554x`, empty), allowlist and app-list parsing, case-sensitive package matching, single-entry shortcut vs explicit `BROWX_ANDROID_APP_SERIAL`.
- `device-settings.test.ts`: every step-1 refusal and confirmation that emulator launches require none of the physical-device variables.
- `device-app-policy.test.ts`: full verdict matrix (listed, listed system, unlisted system, unlisted across launch/terminate/install) for both `-s` and prefix signals.
- `phone-device.test.ts`: G5 fence on every input verb, `dumpHierarchy` and `screenshot` with allowed, off-list and `null` focus; G8 key vocabulary and raw `KEYCODE_*` refusal; G7 scheme allowlist and `-p` argv pin; G12 uninstall/reset refusals; APK inspection before install and refusal on unreadable APK; rate-limit ordering; read single-retry vs input no-retry (`android-device-input-unconfirmed`); single-use `appGuard.admitOnce`.
- `device-session.test.ts`: step 1 to 5 open order and lease cleanup after step-4 refusal.
- `device-discovery.test.ts`, `device-startup.test.ts`, `native-app-hold.test.ts`, `confirm.test.ts`, `doctor-android-device.test.ts`, and a redaction check confirming no non-allowlisted serial or `host:port` leaks into results or logs.
- `test/architecture/android-phone-device-guard.test.ts`: method-coverage invariant on `AndroidDevice.prototype`.

**CI keystones (gated via `test/keystone/keystone-gate.ts`):**

- `test/keystone/android-device-guard.keystone.test.ts`, gated with `gatedDescribe(hostGate(process.platform !== "win32", ...))`, using a shared POSIX stand-in `adb` script under `test/keystone/support/fake-adb.ts` that logs every argv:
  - S1: only a physical serial attached refuses `open_session({ engine: "android-app" })` with `android-device-real-refused`, logs only `adb devices` for that serial, and `device_list` returns `androidDevicesNotAllowed: 1` with no row for it; an emulator still opens and runs `press({ key: "power" })`.
  - S2: missing allowlist refuses with `android-device-not-allowlisted` before any shell call; allowlisted serial opens; off-list `app_launch` refuses with no human channel; `press power`, unlisted deep-link scheme, `app_uninstall`, `app_reset`, and `click` under an off-list foreground window all refuse with zero dispatched input.
- `test/keystone/android-device-gate.ts` and `test/keystone/android-app.keystone.test.ts`: the live gate considers only `emulator-<digits>` rows unless `BROWX_ANDROID_APP_SERIAL` names a serial, so a plugged-in phone is never picked automatically.

**Manual hardware keystone (S3, never in CI):**

- `test/keystone/android-device.keystone.test.ts`, gated via `hostGate` on `BROWX_KEYSTONE_ANDROID_DEVICE_SERIAL` and `BROWX_KEYSTONE_ANDROID_APP_ID` (absent skips, ready runs, named but unusable fails). Exercises snapshot, tap with verified state change, swipe, `app_foreground`, snapshot timing, plus guard-rail checks (off-list launch refuses, `press home` followed by `click` trips G5, unlisted scheme refuses).

## 8. Semver, docs, and upgrading notes

Everything sits behind `native-device` (off by default), so the stable-surface clock does not reset. It is still a behaviour change for anyone who previously drove a physical Android device with `android-app`:

- **S1:** non-emulator serials refuse with `android-device-real-refused`, and `device_list` counts physical devices in `androidDevicesNotAllowed` without listing them.
- **S2:** physical devices require `BROWX_ANDROID_DEVICE_ALLOWLIST`, `BROWX_ANDROID_DEVICE_APPS` and `BROWX_ANDROID_APP_ID`; `native_device_app` holds Android physical-device launches and installs (and omitting it from a custom `BROWX_CONFIRM_REQUIRED` refuses off-list apps with no prompt). Emulator sessions are unchanged.

Planned Upgrading note text:

> **Upgrading: `android-app` drives emulators only until you opt in a physical device.** Before this release an `android-app` session drove any device `adb` listed, a physical one included. It now refuses a serial that is not `emulator-<port>`, and `device_list` counts physical devices in `androidDevicesNotAllowed` without listing them. To drive one physical device, list its `adb` serial in `BROWX_ANDROID_DEVICE_ALLOWLIST`, the app under test in `BROWX_ANDROID_DEVICE_APPS` and `BROWX_ANDROID_APP_ID`, and read the physical-device section of the tool reference first. Emulator sessions are unchanged.

Docs updated across S1 to S3: `docs/threat-model.md`, `docs/tool-reference.md` (env table, physical-device section, engine evidence row `android-app (physical device)` marked `not run` until S3, `BROWX_CONFIRM_REQUIRED` scope, tool rows), `docs/ai-context/release-process/engine-evidence.md`, `docs/ai-context/architecture/capability-posture-map.md`, `docs/roadmap.md`, `docs/integrations/remotxai.md`, `README.md`, `docs/rfcs/README.md`, and `CHANGELOG.md`.

## 9. Alternatives considered

- **Add `BROWX_ANDROID_TARGET=emulator|device` like iOS.** Rejected (D2). `adb` already separates emulators from physical serials host-side; a second target variable creates mismatched states without adding safety.
- **Classify emulators by reading `ro.kernel.qemu` via `getprop`.** Rejected (D3). Requires touching an attached device before classifying it, cannot be verified in CI, and trusts a device-supplied property.
- **Parse binary `AndroidManifest.xml` inside Node for APK inspection.** Rejected (D13). Maintaining a custom binary XML parser on a security boundary carries higher risk than calling `aapt2 dump packagename` from Android build-tools.
- **Flat refusal with no confirmation hook for off-list apps.** Considered under D6; rejected in favour of reusing `native_device_app` so Android matches iOS, while still refusing whenever no human channel exists and forbidding `approve_actions`.
- **Amend [RFC 0014](0014-ios-real-device-engine.md) instead of writing RFC 0017.** Rejected (D16). Keeps an accepted iOS RFC clean and gives the Android posture change its own signed record.
- **Wait to ship S1 until S2 is complete.** Rejected (D1). S1 closes the unguarded physical-device gap immediately in a small PR with zero new environment variables.

## 10. Signed-off decisions (D1 to D16)

All 16 decisions are signed off with their recommended defaults.

| #   | Decision                                                      | Signed-off default                                                                                                                                    |
| --- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Ship the emulator-only gate (S1) before the allowlist path    | Yes. S1 closes the gap in a small PR with no new env surface.                                                                                         |
| D2  | Add a `BROWX_ANDROID_TARGET` variable like `BROWX_IOS_TARGET` | No. `adb` names the device class host-side, so the serial decides.                                                                                    |
| D3  | How to distinguish an emulator from a physical device         | Serial shape `emulator-<digits>` only, no `getprop` read. Everything else is treated as a physical device.                                            |
| D4  | What the device allowlist matches                             | Exact `adb devices` serial, never a model. Runbook prefers USB because wireless-debugging serials rotate.                                             |
| D5  | App allowlist and app under test                              | `BROWX_ANDROID_DEVICE_APPS` exact and case-sensitive; `BROWX_ANDROID_APP_ID` required for physical devices.                                           |
| D6  | Handling an app off the allowlist                             | Ask a person through `native_device_app`, refuse with no human channel, not grantable by `approve_actions`.                                           |
| D7  | What counts as a system app                                   | `pm list packages -s` plus prefixes `android.`, `com.android.`, `com.google.android.`. Refused unless listed verbatim, and confirmed on every launch. |
| D8  | Allowed key set on a physical device                          | G8 vocabulary only; raw `KEYCODE_*` refuses.                                                                                                          |
| D9  | Pin deep-link intents with `am start -p`                      | Yes, on physical devices only (unverified on hardware, see section 12).                                                                               |
| D10 | Lock-screen detection                                         | Infer from the foreground fence and the open-time frontmost check; no `dumpsys` keyguard parse in v1.                                                 |
| D11 | Rate limiter placement                                        | Separate module in `android-app/device-limits.ts` with identical defaults; extract shared limiter only if duplication checks require it.              |
| D12 | `device_list` output for non-allowlisted physical devices     | Count only (`androidDevicesNotAllowed`), with zero `getprop` calls against them.                                                                      |
| D13 | `app_install` package verification on physical devices        | Inspect APK with `aapt2 dump packagename` (`PATH` or `$ANDROID_HOME/build-tools/*`); missing or unreadable refuses.                                   |
| D14 | Session close behaviour on physical devices                   | Force-stop the allowlisted app under test, then release the lease (G14).                                                                              |
| D15 | Product stance                                                | Guarded and unverified on hardware, not a supported surface (`docs/roadmap.md` keeps "not planned as a supported surface" with updated wording).      |
| D16 | Design record                                                 | Standalone RFC 0017 leaving accepted RFC 0014 unmodified.                                                                                             |

## 11. Slice plan

| Slice | Scope                                                                                                                                                                                                                                                                                                                                                   | Releasable alone                                                                                          | Leaves the product                                                                                 |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| S1    | Emulator-only gate: serial classification, refuse every non-emulator serial (`android-device-real-refused`), hide physical devices in `device_list` as `androidDevicesNotAllowed` count only, restrict `android-device-gate.ts` to emulators, unit + fake-adb keystone tests, doc and Upgrading updates. No new env variable.                           | Yes. Closes the unguarded physical-device gap on its own.                                                 | Emulators work as before; physical phones are refused cleanly.                                     |
| S2    | Opt-in guarded physical-device path: all guard rails G1 to G14, `AndroidPhoneDevice` subclass + prototype-coverage architecture test, APK verification via `aapt2`, transport error masking and no-input-retry, platform-neutral `native_device_app` hook, `doctor` `android-device` group, unit + fake-adb keystone tests, docs and Upgrading updates. | No. Must land whole in one release after S1; no release drives a physical phone with partial guard rails. | Able to drive one allowlisted app on one allowlisted physical phone under the full guard-rail set. |
| S3    | Manual hardware keystone (`test/keystone/android-device.keystone.test.ts`), USB/wireless runbook, hardware verification of section 12 items, and engine evidence row update once a real-phone run passes.                                                                                                                                               | Yes, after S2.                                                                                            | Hardware-verified evidence row on one test device.                                                 |

## 12. Verify on hardware

None of these items can be verified in CI, and no physical Android device was attached when writing this RFC. Each must be checked on real hardware before S3 records an evidence row:

1. Exact serial forms `adb devices` prints for USB, `adb connect`, and wireless debugging on current `platform-tools`.
2. What `dumpsys window` reports as the focus window during a permission dialog, the notification shade, the keyguard, a share sheet, split screen, picture-in-picture, and OEM skins.
3. Whether `am start -p <package> -a android.intent.action.VIEW -d <url>` resolves strictly inside `<package>` and refuses cleanly when the package has no matching intent filter.
4. Whether Play-Store-updated system apps (such as Chrome and Gmail) still appear in `pm list packages -s`.
5. Output format and binary location of `aapt2 dump packagename` on current Android `build-tools`.
6. OEM input-injection toggles (some skins require a secondary "USB debugging (security settings)" switch and otherwise return `SecurityException` on `input tap`).
7. Whether `uiautomator dump` suppresses other active accessibility services on a physical device while running.
8. Work-profile and secondary-user package behaviour (`am start` runs as the current user, and an allowlisted package may be cloned across profiles).
9. Keyguard behaviour: exact foreground reported while locked, and whether input is silently swallowed by a sleeping screen.
10. `screencap` output on `FLAG_SECURE` windows (expected black) and whether overlays or notification banners appear in captured screenshots.
11. Hierarchy dump and screenshot latency over wireless debugging.
12. `input text` escaping limits (non-ASCII characters, `%`), which apply to emulators as well.

Note: the existing Android emulator evidence row (2026-09-23, Android 14) is stale, so the S1 emulator path is also unmeasured on the current build until re-run.

## Honest limits

- Written solely from reading `src/` and docs; no physical Android phone was attached or tested.
- All 12 hardware behaviours in section 12 remain unverified until a real-device run in S3.
- The foreground fence (G5) checks focus before dispatching input, leaving a narrow TOCTOU window and blind spots for non-focused overlays and notification banners.
- Guard rails constrain which device and app the agent can touch, never what the agent does inside an allowlisted app.
- Serial-shape classification assumes the operator controls what is plugged into the host; a hostile USB peripheral advertising an `emulator-<digits>` serial is outside this threat model.

## References

- [RFC 0008](0008-native-app-control.md): native app control model and `android-app` engine.
- [RFC 0014](0014-ios-real-device-engine.md): iOS real-device engine and guard-rail baseline (section 6).
- [RFC 0016](0016-native-desktop-engines.md): native desktop engines and shared guard-rail conventions.
- [`docs/threat-model.md`](../threat-model.md): `native-device` posture and confirmation hooks.
- [`docs/tool-reference.md`](../tool-reference.md): `android-app` tools, environment variables, and engine evidence table.
- [`docs/roadmap.md`](../roadmap.md): real-device product stance.
