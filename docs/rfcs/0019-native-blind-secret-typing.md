# RFC 0019: Native Blind Secret Typing (`android-app` and `ios-app`)

**Date:** 2026-12-02
**Status:** Implemented through S3, behind the off-by-default `native-secrets` capability (0.26.0): S1 (policy, gates, sinks), S2 (Android stdin-fed helper) and S3 (iOS WebDriverAgent transport and docs). S4 (hardware runs V1 to V10, evidence rows, helper pin) is open: `ANDROID_PINCH_HELPER_PIN` is `null` and no V1 to V10 result is recorded in the repo.
**Supersedes / extends:** Extends [RFC 0008](0008-native-app-control.md), [RFC 0014](0014-ios-real-device-engine.md), [RFC 0017](0017-android-physical-device.md), and [RFC 0018](0018-android-multitouch-helper.md) for opt-in password-field entry on mobile engines.

---

## Problem statement

Today, mobile engines enforce two separate refusals around passwords and secrets:

1. **Secure-field refusal:** `android-app` on physical devices refuses typing into `password="true"` fields (`android-device-secure-field` in `src/page/action-substrate-android-app.ts`), and `ios-app` refuses typing into `XCUIElementTypeSecureTextField` (`ios-secure-field` in `src/page/ios-actions.ts`). Desktop engines similarly refuse (`desktop-secure-field`).
2. **Secret-alias refusal:** `src/page/native-secrets.ts` refuses every `<NAME>` alias registered via `register_secret` on native engines (`native-secret-unsupported`), because `adb shell input text` exposes arguments in host and device process listings and iOS has no scoped blind-typing path yet.

This leaves legitimate mobile authentication flows (testing login screens on emulators, simulators, and operator-allowlisted phones) blocked unless a person types every password manually. Simply dropping the secure-field refusal for plaintext `fill({ value: "hunter2" })` would leak raw passwords into agent transcripts, tool envelopes, host `ps` output, and `.browx` replay logs.

This RFC defines **native blind secret typing** for `android-app` and `ios-app`: an opt-in, least-privilege mechanism that lets an agent authenticate an allowlisted mobile app using a `<NAME>` alias without the agent ever seeing the secret value and without exposing the value through `argv`, clipboard, replay, logs, or non-secure fields.

---

## Grounded codebase baseline

| Area                             | Current implementation (verified in tree)                                                                                                                                                                                                                         |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Secret registry & egress masking | `src/util/secrets.ts` (`SecretRegistry`, 32-secret cap, `secretForms()` encoded-form masking) + `src/util/secret-scope.ts` (already parses exact `app://<package-or-bundle-id>` origins).                                                                         |
| Vault registration               | `src/tools/secrets-captcha-tools.ts`: `register_secret` (`secrets` capability) and `get_credential` (`credentials` + `secrets` capabilities) populate `SecretRegistry` without returning values to the model.                                                     |
| Current native alias guard       | `src/page/native-secrets.ts`: `nativeAliasRefusal()` rejects any `<NAME>` alias with `native-secret-unsupported`.                                                                                                                                                 |
| Android text transport           | `src/engine/adapters/android-app/adb-commands.ts`: `inputTextArgs()` runs `adb -s <serial> shell input text '<quoted>'` (leaks plaintext in host `argv` and device shell `argv`).                                                                                 |
| iOS text transport               | `src/engine/adapters/ios/wda-client.ts`: `POST /session/:id/wda/keys` with `{ value: [...text] }` over loopback HTTP / `usbmuxd`.                                                                                                                                 |
| Person-only confirm hooks        | `src/policy/confirm.ts`: `confirmPersonOnly()` implements `native_device_app` and `native_desktop_app`, which `approve_actions` (`self-approval`) can never pre-approve.                                                                                          |
| Native replay & video            | `src/replay/native-capture.ts` (`native/hierarchy`, `native/touch`, `capture/segment`), `src/page/native-video.ts` (`NativeVideoController`), `src/page/native-log-tail.ts`.                                                                                      |
| Pinned Android helper pattern    | `helpers/android/pinch/` and `src/engine/adapters/android-app/pinch-helper-pins.ts` (RFC 0018): reproducible `javac` + `d8` DEX, SHA-256 pin table, `O_NOFOLLOW` host hash, on-device digest verification, `app_process` + `InputManagerGlobal.injectInputEvent`. |

---

## Design decisions (D1 to D10)

### D1: Blind substitution model

- The agent **never** receives the secret value. Secrets enter `SecretRegistry` out-of-band through `get_credential` (backed by the operator's vault CLI) or `register_secret` (provided by the operator harness).
- To enter a password on a mobile engine, the agent calls `fill({ ref | selector, value: "<NAME>" })` targeting a verified password/secure field.
- The server resolves `<NAME>` inside the engine dispatch boundary at the last moment, feeds chunks directly into the safe device input transport, and never writes the resolved string into `ActionResult`, error messages, server logs, replay events, or accessibility trees.
- **`press({ key: "<NAME>" })` stays refused** (`native-secret-press-unsupported`). `press` can dispatch without a targeted element and maps to single-key events; blind secret entry is limited strictly to `fill`.

### D2: Opt-in capability, env-only allowlist, and mandatory `app://` scope

Three independent gates must all be satisfied before any native engine substitutes a secret:

1. **Dedicated off-by-default loud-warn capability: `native-secrets`.**
   - Required **in addition to** `native-device` and `secrets` (all three must be granted).
   - **Alternative considered:** Reusing `secrets` + `native-device` without a new capability. Rejected because a multi-session server running browser auth tests alongside non-auth mobile tests already enables both `secrets` and `native-device`; reusing them would silently broaden existing deployments into phone password typing, violating the no-auto-broadening contract.
   - Enabling `native-secrets` emits a one-time loud startup warning naming the capability and its residual screen/transport risks.
2. **Env-only secret-name allowlist: `BROWX_NATIVE_SECRET_NAMES`.**
   - Comma-separated list of uppercase secret names matching `/^[A-Z][A-Z0-9_]*$/` (e.g. `BROWX_NATIVE_SECRET_NAMES=APP_PASSWORD,PIN_CODE`).
   - Strictly environment-only (never writable via `set_config` or config-store JSON).
   - When unset or empty, **zero** secret names are eligible for native typing. Registering a secret for a browser origin never makes it typeable on a phone.
3. **Mandatory `app://<id>` scope binding.**
   - Every secret materialized on a native engine must declare an explicit `scope` containing `app://<package-or-bundle-id>` (exact match via `src/util/secret-scope.ts`) matching the currently verified foreground app of the session.
   - Unscoped secrets are refused on native engines (`native-secret-scope-required`), preventing accidental submission of a browser or cross-app credential into a mobile app.

### D3: Strict field policy (inverted refusal matrix)

| Input kind                                         | Verified secure / password field of allowlisted foreground app              | Non-secure / ordinary text field               |
| -------------------------------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------- |
| Registered `<NAME>` alias (all D2 gates pass)      | **Allowed** (blind chunked substitution via D5 safe transport)              | **Refused** (`native-secret-non-secure-field`) |
| Plaintext / literal value (not a registered alias) | **Refused** (`android-device-secure-field` / `ios-secure-field`, unchanged) | **Allowed** (normal typing, unchanged)         |

Additional field rules:

- **No blind coordinate typing for secrets:** `fill({ coords, value: "<NAME>" })` is refused (`native-secret-field-unverified`). The caller must supply `ref` or `selector` that re-resolves from a fresh accessibility hierarchy to a single unambiguous secure node (`password="true"` on Android, `XCUIElementTypeSecureTextField` on iOS).
- **Anti-exfiltration invariant:** Refusing `<NAME>` on non-secure fields prevents a prompt-injected agent from typing `<APP_PASSWORD>` into a visible search bar, chat composer, or URL field and reading it back via `snapshot` or `screenshot`.
- **Literal passwords remain refused:** Plaintext `fill` into a secure field keeps its existing refusal (`android-device-secure-field` on physical Android, `ios-secure-field` on iOS; extended consistently to emulator Android when `native-secrets` is active so secrets always flow through aliases).

### D4: Physical device vs emulator / simulator posture

- **Physical devices (`BROWX_ANDROID_TARGET=device`, `BROWX_IOS_TARGET=device`):**
  - Require the existing device app allowlist (`BROWX_ANDROID_DEVICE_APPS` / `BROWX_IOS_DEVICE_APPS`) and G5 foreground fence before launch and before every chunk.
  - Require a **per-use person-only confirm hook `native_secret_type`** implemented on `confirmPersonOnly` (`src/policy/confirm.ts`).
  - `approve_actions` (`self-approval`) can **never** pre-approve `native_secret_type`.
  - The prompt shown to the human names only: the secret alias (`<NAME>`), the target app ID (`com.example.app`), and the field label/identifier, never the secret value or length.
  - Approval is single-use and scoped to that one `fill` call (dropped in `finally` if dispatch fails before typing).
  - **Why mandatory on physical devices:** Real phones host ambient personal password managers (iCloud Keychain, Google Password Manager autofill bars), OS notification shades, and live accounts.
- **Emulator / simulator:**
  - **Recommended default:** `native_secret_type` confirm hook is **optional** (off by default on emulators/simulators, opt-in via `BROWX_CONFIRM_REQUIRED=native_secret_type`).
  - Rationale: Emulators and simulators hold isolated test accounts and already require three explicit operator opt-ins (`native-secrets` capability, `BROWX_NATIVE_SECRET_NAMES`, and `app://<id>` scope) plus secure-field verification and safe transport. Requiring a human click per test run on headless emulators would defeat automated CI/staging auth testing.

### D5: Input transport security and host/device leak analysis

| Transport                                                                            | What leaks                                                                                                                                                                                                                                 | Decision                                                                  |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `adb shell input text '<val>'`                                                       | Leaks plaintext in host `argv` (`ps`, `/proc/<pid>/cmdline`), `adb` server trace logs, and device-side `sh` + `input` `argv`.                                                                                                              | **Forbidden** for blind secrets. Never called when substituting `<NAME>`. |
| OS clipboard (`cmd clipboard`, `UIPasteboard`)                                       | Readable by other apps, persisted in keyboard history / Universal Clipboard, survives after call.                                                                                                                                          | **Forbidden** for blind secrets.                                          |
| **Android: stdin-fed `app_process` helper (recommended)**                            | Zero secret bytes in host `argv`, device `/proc/$pid/cmdline`, shell history, disk, or clipboard. Residual: cleartext over local loopback `127.0.0.1:5037` (`adb` protocol) and USB link, and inspectable by root/ADB debuggers on device. | **Selected for `android-app`.**                                           |
| **iOS: WDA `POST /session/:id/wda/keys` via silent `typeSecretChunk` (recommended)** | Zero secret bytes in host `argv`/`ps`. Residual: loopback HTTP / `usbmuxd` payload; WDA's own internal `os_log` may log HTTP bodies depending on WDA build flags (unverified; see V8).                                                     | **Selected for `ios-app`.**                                               |

#### Android stdin-fed helper mechanics

- Reuses the RFC 0018 helper architecture (`app_process` + `InputManagerGlobal.injectInputEvent` / `InputManager.injectInputEvent`, pinned by SHA-256 + `O_NOFOLLOW` host read + on-device digest verification in a `0700` session dir). Either a second entry mode (`--stdin-text`) in the pinned Android helper DEX or a dedicated `browxai-text.dex` keeps the single-file, zero-external-dependency, reproducible `javac` + `d8` build contract.
- Inherits RFC 0018's execution invariants: per-session single-flight lock, hard per-chunk helper deadline, and `/proc/$pid/cmdline`-verified `SIGTERM -> SIGKILL` remote abort on focus loss, timeout, or session close.
- Host spawns `adb -s <serial> shell ...` with **zero secret bytes in `argv` or `env`**, writes one chunk of UTF-8 bytes to `child.stdin`, flushes, and closes `stdin`.
- Helper reads `System.in` into a bounded buffer (max 64 bytes per chunk), converts characters via `KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD).getEvents(chars)`, injects each `KeyEvent` with `INJECT_INPUT_EVENT_MODE_WAIT_FOR_FINISH`, and zeros both `byte[]` and `char[]` buffers in a `finally` block and in a registered JVM shutdown hook (`Runtime.getRuntime().addShutdownHook`) so abrupt termination leaves no lingering copy.
- Characters with no `KeyCharacterMap` mapping (such as arbitrary non-ASCII Unicode or control chars other than printable ASCII) cause the helper to fail closed (`native-secret-unsupported-chars`) before injecting partial garbage. (Unverified on hardware: exact `VIRTUAL_KEYBOARD` coverage for punctuation symbols like `` ` ``, `~`, `|`, `\` across Android API 29 to 35; covered by V2.)

#### iOS WDA silent transport mechanics

- Add a dedicated `typeSecretChunk(chunk: string): Promise<void>` on `WdaClient` (`src/engine/adapters/ios/wda-client.ts`) calling `POST /session/:id/wda/keys`.
- `typeSecretChunk` must never log the request body, never attach the chunk to thrown errors, and pass any WDA error response through `SecretRegistry.mask()` before returning.

### D6: Ambient sinks mitigation

| Sink                                                  | Risk during blind secret typing                                                                                                                                                                                       | Required mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Native video (`src/page/native-video.ts`)**         | Screen recording can capture keyboard key popups, password-autofill sheets, or Android's last-character flash.                                                                                                        | **Refuse** blind secret typing while native video recording is active (`native-secret-video-active`). Also refuse `startNativeVideo` while a blind secret call is in-flight. Never silently stop/restart recording.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Replay (`.browx`, `src/replay/native-capture.ts`)** | Recording tool arguments or keystrokes writes plaintext into shareable `.browx` archives.                                                                                                                             | Never record `fill` text payloads for secret calls. Emit only a sanitized `native/secret-typed` event containing `{ alias: "<NAME>", appId }`, omitting value, chunks, and exact character length. Suspend periodic `native/hierarchy` capture for the duration of the call plus the settle window.                                                                                                                                                                                                                                                                                                                                                                        |
| **Screenshots & Android last-character flash**        | Secure fields scrub accessibility text to `<secure>`, but Android's `Settings.System.TEXT_SHOW_PASSWORD` (default `1` on many devices) briefly renders the last typed character on screen (~1.5 s) before masking it. | On Android, enforce a post-input settle wait (2,000 ms) before returning or allowing any post-action screenshot/keyframe. On physical Android, query `settings get system show_password`: on stock AOSP this returns `"null"` when unset, which defaults to enabled (`1`). Only `"0"` is a confirmed-masked value; `"1"`, `"null"`, empty output, or a read failure must all be treated as character-flash active (emit a warning in `ActionResult.warnings`, enforce the 2,000 ms settle, and refuse with `native-secret-show-password-enabled` when `BROWX_NATIVE_SECRET_REQUIRE_MASKED_INPUT=1`). Exact flash duration is device/OEM-dependent and unverified until V3. |
| **Device logs (`src/page/native-log-tail.ts`)**       | App debug builds, IMEs, or WDA may log input events or HTTP bodies to `logcat` / unified log.                                                                                                                         | Pass every tailed device-log line through `SecretRegistry.mask()` (including encoded forms from `secretForms()`) before buffering, returning, or writing to replay.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Accessibility tree**                                | Reading back a password field after typing.                                                                                                                                                                           | Existing `<secure>` scrubbing in `native-hierarchy.ts` and `ios-hierarchy.ts` stays unconditional; `verify_value` and `extract` never read back secure fields.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Clipboard**                                         | Persistent cross-app leak.                                                                                                                                                                                            | Forbidden (D5).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

### D7: Chunked typing, per-chunk re-verification, and rate limits

- **Field clearing without readback:** When clearing existing content in a secure field before typing a blind secret, `fill` must never read back the field's text or character length to compute a backspace count; clear via select-all plus delete on the focused secure field (`KEYCODE_A` with `META_CTRL_ON` + `KEYCODE_DEL` on Android, select-all + delete on iOS).
- **Secret length cap:** Hard maximum of 256 UTF-8 bytes per blind secret fill (`native-secret-too-long`).
- **Chunking:** Split the resolved value into chunks of at most **16 characters** (mirroring desktop helper bounded input).
- **Per-chunk pre-check:** Before dispatching **every** chunk:
  1. Re-check the G5 foreground fence (`foregroundApp === expectedAppId`, allowlisted and matching the secret's `app://` scope).
  2. Re-read focused-node state from the accessibility hierarchy and verify focus is still on a secure/password field (`hasFocusedPasswordNode` / `hasFocusedSecureIosNode`).
  3. If focus shifted (for example, an OS dialog, 2FA prompt, or autofill sheet stole focus) or the foreground app changed, **abort immediately** with `native-secret-focus-lost` and do not type remaining chunks.
- **No silent retry:** A failed or aborted chunk never retries automatically (avoids doubling password fragments and triggering account lockouts).
- **Rate limits:** Shares the per-session native input rate limiter (RFC 0014 / RFC 0017) plus a dedicated blind-secret budget of **5 calls per 60 seconds per session** (`native-secret-rate-limited`).
- **Length privacy:** Neither `ActionResult`, error strings, server logs, nor replay events report the secret's length or chunk count.

### D8: Failure model and refusal codes

Every error path scrubs output through `SecretRegistry.mask()` and reports a stable machine-readable prefix:

| Refusal code                                       | Trigger                                                                                                                                                                                                                                                        |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `native-secret-unsupported`                        | `<NAME>` passed to native `fill` when the `native-secrets` capability is off. Preserves the existing refusal code so callers and tests without `native-secrets` see no breaking change; once `native-secrets` is enabled, the more specific codes below apply. |
| `native-secret-name-not-allowed`                   | Secret name is not listed in env-only `BROWX_NATIVE_SECRET_NAMES`.                                                                                                                                                                                             |
| `native-secret-scope-required`                     | Secret has no `app://<id>` scope entry.                                                                                                                                                                                                                        |
| `native-secret-scope-mismatch`                     | Secret `app://<id>` scope does not match the current foreground app.                                                                                                                                                                                           |
| `native-secret-non-secure-field`                   | `<NAME>` targeted at a non-password field.                                                                                                                                                                                                                     |
| `native-secret-field-unverified`                   | Bare `coords` target, or target did not unambiguously resolve to a secure field.                                                                                                                                                                               |
| `native-secret-press-unsupported`                  | `<NAME>` passed to `press` on a native engine.                                                                                                                                                                                                                 |
| `native-secret-video-active`                       | Native video recording is active on the session.                                                                                                                                                                                                               |
| `native-secret-confirm-denied`                     | Human denied or timed out `native_secret_type` confirm hook (physical device or opt-in emulator).                                                                                                                                                              |
| `native-secret-focus-lost`                         | Foreground app or focused secure-field check failed before/between chunks.                                                                                                                                                                                     |
| `native-secret-unsupported-chars`                  | Secret contains characters the Android `KeyCharacterMap` stdin helper cannot map safely.                                                                                                                                                                       |
| `native-secret-too-long`                           | Secret exceeds 256 UTF-8 bytes.                                                                                                                                                                                                                                |
| `native-secret-helper-unavailable`                 | Android stdin text helper pin/override is missing or failed digest verification.                                                                                                                                                                               |
| `native-secret-show-password-enabled`              | Physical Android `settings get system show_password` is not `"0"` (including `"1"`, `"null"`, empty, or unreadable) while `BROWX_NATIVE_SECRET_REQUIRE_MASKED_INPUT=1`.                                                                                        |
| `native-secret-rate-limited`                       | Exceeded 5 blind-secret fills per 60 seconds in the session.                                                                                                                                                                                                   |
| `android-device-secure-field` / `ios-secure-field` | Plaintext (non-alias) typing into a secure field (preserved unchanged).                                                                                                                                                                                        |

---

## CI-provability and hardware verification

### CI-provable stand-in keystones (no device required)

Using fake `adb` (capturing every `argv`, `env`, and `stdin` stream) and a fake loopback WDA HTTP server (capturing every request path, body, and simulated focus drift), CI keystones prove with a high-entropy canary secret (`CANARY_SECRET_9x7kQ_2026`):

1. **Zero leak across all outputs:** The canary (and its URL/base64 forms) appears zero times in `ActionResult`, tool JSON, error messages, captured server logs, `.browx` replay JSONL, or fake `adb` `argv`/`env`.
2. **Zero `input text` calls:** Fake `adb` asserts `input text` is never invoked; chunks arrive exclusively over `child.stdin` to the verified helper command.
3. **Inverted field gate:** `<CANARY>` into a non-secure field refuses (`native-secret-non-secure-field`); literal `"hunter2"` into a secure field still refuses (`android-device-secure-field` / `ios-secure-field`); bare `coords` refuses (`native-secret-field-unverified`).
4. **Gate completeness:** Missing `native-secrets`, missing `BROWX_NATIVE_SECRET_NAMES`, missing/mismatched `app://` scope, active native video, and `press({ key: "<CANARY>" })` each fail closed with their exact refusal code.
5. **Mid-typing focus abort:** Fake hierarchy flips focus off the password field after chunk 1; chunks 2+ are never sent and the call fails with `native-secret-focus-lost`.
6. **Confirm hook non-bypass:** On physical-device mode, `approve_actions` (`self-approval`) cannot pre-approve `native_secret_type`, and the prompt text never contains the canary value or length.
7. **Replay & log scrubbing:** `.browx` replay contains `native/secret-typed` with `{ alias: "<CANARY>", appId }` only (no value, no length), and a simulated `logcat` / WDA error echoing the canary is masked to `<CANARY>`.

### Hardware verification items (V1 to V10)

| ID  | Target                                      | Verification                                                                                                                                                                                                                |
| --- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V1  | Android emulator (API 34/35)                | End-to-end blind login into a fixture `EditText` (`inputType=textPassword`) using `<APP_PASSWORD>` via stdin helper; login succeeds.                                                                                        |
| V2  | Android emulator                            | Punctuation/symbol matrix (`!@#$%^&*()-_=+[]{}\|;:'",.<>/?~\``) via `KeyCharacterMap.VIRTUAL_KEYBOARD`; confirm every mapped char lands accurately and unmappable Unicode fails closed (`native-secret-unsupported-chars`). |
| V3  | Physical Android phone                      | Measure actual `TEXT_SHOW_PASSWORD` character-flash duration; confirm 2,000 ms settle prevents any clear character in immediate post-fill `screenshot`.                                                                     |
| V4  | Physical Android phone                      | Run `ps -ef` on host and `adb shell ps -A` + `adb logcat -d` on device during/after fill; confirm zero occurrences of canary secret.                                                                                        |
| V5  | Physical Android phone                      | Trigger `native_secret_type` confirm hook on human channel; confirm denial aborts before stdin write and `approve_actions` cannot bypass it.                                                                                |
| V6  | Physical Android phone                      | Switch focus / trigger notification shade mid-fill (multi-chunk); confirm remaining chunks abort with `native-secret-focus-lost`.                                                                                           |
| V7  | iOS Simulator                               | End-to-end blind login into a fixture `NSSecureTextField` / `UITextField(isSecureTextEntry: true)` via `typeSecretChunk`; login succeeds and `ios-secure-field` still blocks literal text.                                  |
| V8  | Physical iPhone (`BROWX_IOS_TARGET=device`) | Inspect Console / `idevicesyslog` during `typeSecretChunk` to verify whether WDA's own `os_log` echoes `/wda/keys` payloads; record exact WDA version and build flag result.                                                |
| V9  | Physical iPhone                             | Trigger iCloud Keychain / AutoFill sheet mid-fill; confirm focus check aborts remaining chunks (`native-secret-focus-lost`).                                                                                                |
| V10 | Android + iOS                               | Start native video, attempt blind secret fill, confirm `native-secret-video-active` refusal; stop video, run blind fill with replay active, inspect `.browx` archive to confirm zero secret bytes and zero length leak.     |

---

## Implementation slices and estimates

| Slice                                   | Scope                                                                                                                                                                                                                                                                    | Estimate                |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------- |
| **S1: Policy, gates, and sinks**        | `native-secrets` capability (loud-warn), env-only `BROWX_NATIVE_SECRET_NAMES`, `native_secret_type` person-only confirm hook, inverted alias/secure-field resolver, video active refusal, `native/secret-typed` replay event, `native-log-tail` masking, and unit tests. | 8 to 12 builder-hours   |
| **S2: Android stdin helper & runtime**  | Stdin-fed `KeyCharacterMap` + `InputManagerGlobal` mode in pinned Android helper DEX, reproducible `d8` build check, chunked G5 + focused-password re-check in `AndroidDevice`/`AndroidPhoneDevice`, `show_password` check + settle delay, fake-adb keystone.            | 10 to 14 builder-hours  |
| **S3: iOS WDA silent transport & docs** | `WdaClient.typeSecretChunk`, chunked focus/G5 re-check in `ios-actions.ts`, fake-WDA keystone, updates to `docs/threat-model.md`, `docs/tool-reference.md`, `AGENTS.md`, and `CHANGELOG.md`.                                                                             | 8 to 10 builder-hours   |
| **S4: Hardware verification & pins**    | Execute V1 to V10 on real Android emulator/phone and iOS Simulator/iPhone, update evidence rows, and publish/pin updated Android helper DEX via `helpers-v*` if S2 modified the DEX.                                                                                     | 4 to 6 hours + hardware |

---

## Non-goals

- **Never reading passwords back:** Accessibility tree scrubbing (`<secure>`) stays permanent. No tool returns a secure field's text value.
- **No OS password manager / autofill UI driving:** Driving iCloud Keychain, Google Password Manager, or 1Password mobile overlays is out of scope. Vault credentials enter `SecretRegistry` out-of-band via `get_credential` (`credentials` capability).
- **No desktop (`macos-app`, `linux-app`, `windows-app`) in S1 to S3:** Desktop engines keep `desktop-secure-field` and `native-secret-unsupported`. Extending blind typing to desktop helpers requires a separate helper IPC review (e.g. macOS Secure Input mode `macos-app-secure-input` blocks `CGEvent` injection when password fields enable Secure Event Input).
- **No `press({ key: "<NAME>" })` on native engines:** Blind secret substitution applies to `fill` only.
- **No clipboard path:** Clipboard-based injection is permanently excluded.

---

## Unverified assumptions and open questions

1. **Android `KeyCharacterMap.VIRTUAL_KEYBOARD` symbol coverage:** Exact mapping of all printable ASCII punctuation across Android API 29 to 35 and OEM keyboard layouts is unverified until V2.
2. **Android `TEXT_SHOW_PASSWORD` flash duration:** The 2,000 ms settle window is based on AOSP's ~1,500 ms `PasswordTransformationMethod` delay; OEM skins may differ and must be measured in V3.
3. **WDA internal `os_log` verbosity on physical iPhones:** Whether a prebuilt WebDriverAgent logs `/wda/keys` JSON bodies to iOS unified logs is unverified until V8. If WDA logs payloads in default builds, physical-iPhone blind secret typing must document the required WDA build flag or remain gated behind an additional warning/opt-in.
4. **Helper packaging choice for S2:** Extending the existing RFC 0018 DEX (`browxai-pinch.dex` renamed or multi-command `browxai-android-helper.dex`) vs shipping a second ~10 KiB `browxai-text.dex` is open for S2 review; a single multi-command DEX keeps one pin slot and one reproducible build lane. **Resolved in S2:** one DEX, still named `browxai-pinch.dex` with the `ANDROID_PINCH_HELPER_PIN` slot and `BROWX_ANDROID_PINCH_DEX_PATH` override, gains a second `app_process` entry class `com.kalebtec.browxai.pinch.TextMain` beside `PinchMain`. A separate main class keeps `PinchMain`'s 10-integer argv contract untouched, and `build.sh` fails when either entry class is missing from the DEX.
5. **Android `adb` loopback transport:** Standard `adb` sends stdin bytes in cleartext over `127.0.0.1:5037` and USB; this RFC eliminates host/device `argv` and disk/log exposure but does not add end-to-end encryption over ADB.
