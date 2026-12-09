# RFC 0028: Signed Windows native app and system tray

**Date:** 2026-12-09
**Status:** Draft (design only; no code). Every statement about live Windows 11 runtime, MSIX packaging, Windows Hello, DPAPI, or Azure Trusted Signing behavior not yet exercised on hardware is marked "Verify on the Windows dev host" and collected in section 12.
**Extends:** [RFC 0012](0012-signed-macos-app.md) (signed native host app, bundled Node, login agent, separate signing), [RFC 0013](0013-stdio-socket-bridge.md) (stdio-to-socket bridge), [RFC 0016](0016-native-desktop-engines.md) (`windows-app` engine, UIA helper, named-pipe ACL, visible stop control G13), [RFC 0020](0020-app-capability-settings.md) (app-owned settings file, safe writer, owner authentication), [RFC 0022](0022-app-update-check.md) (signature-pinned app updates), [RFC 0023](0023-all-settings-in-the-app.md) (settings registry, version 2 file, S4 gate, S6 effective record, hard lines H1 to H7), [RFC 0024](0024-first-run-experience.md) (unified first-run wizard, shared setup record, doctor findings registry, `en`/`es` catalogs, safe `PATH` link), [RFC 0025](0025-desktop-app-permissions.md) (desktop app permissions, Permanent Allow and Permaban lists, `browxai-desktop-lists-seal-v4`, built-in Permaban seed, P8 high-reach rules), [RFC 0026](0026-linux-server-release-artifact.md) (`packaging/node-pins.json` shared Node pin table), and RFC 0027 (Windows CI and signed helper, separate signing; reserved and pending merge to `main`).
**References:** [Windows desktop keystone runbook](../ai-context/testing/windows-desktop-keystone.md), [threat model](../threat-model.md).

---

## 1. Problem statement and decisions

On macOS, `Browxai.app` ([RFC 0012](0012-signed-macos-app.md), [RFC 0020](0020-app-capability-settings.md), [RFC 0023](0023-all-settings-in-the-app.md), [RFC 0024](0024-first-run-experience.md), [RFC 0025](0025-desktop-app-permissions.md)) hosts the `browxai` daemon as a signed native app with a menu bar item, an authenticated operator approval channel, a companion settings window, a guided first-run wizard, and an embedded desktop helper.

On Windows today, a person runs `browxai` as an unsigned Node process from PowerShell or from an MCP client's stdio entry. There is no system tray host, no background daemon lifecycle, no local approval channel for `native_desktop_app` or confirmation hooks, no settings window backed by owner authentication, and no guided onboarding wizard. Without a local operator channel, every desktop open that requires a live person fails closed with `desktop-app-needs-person` ([RFC 0025](0025-desktop-app-permissions.md) section 1.3).

This RFC defines the signed Windows native app and system tray host for `browxai`: its UI and packaging stack, thin-shell parity with the shared daemon and JSON goldens, non-negotiable security invariants, named-pipe IPC posture, tray flyout UX designed around the lessons from macOS, separate Azure Trusted Signing release flow with zero CI signing secrets, threat-model additions, and a six-slice implementation plan (W1 to W6).

### Decisions

| #   | Topic                                  | Decision                                                                                                                                                                                                      | Status      |
| --- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| D1  | UI and packaging stack                 | **WinUI 3 + `.NET 10` MSIX** (Windows 11 SDK 26100 / MSBuild 18 / DesktopBridge toolchain). Alternatives (Rust `windows-rs` + WebView2, WPF `.NET 10`) evaluated and declined in section 3.                   | Recommended |
| D2  | Thin shell and zero policy duplication | Host the same `browxai` daemon (`node.exe` + `dist/cli.js`), drive settings from `src/settings/registry.json`, and run every C# model against the existing shared JSON goldens in CI.                         | Mandatory   |
| D3  | Security invariants parity             | Carry over RFC 0023 and RFC 0025 invariants verbatim: live-person desktop gates, `approve_actions` exclusion, Windows Hello `OwnerAuthProof`, DPAPI-backed `browxai-desktop-lists-seal-v4`, fail-closed.      | Mandatory   |
| D4  | Named-pipe IPC and peer auth           | Per-user private DACL (`O:<user-sid>D:PAI(A;;GA;;;<user-sid>)`, no `SYSTEM` or `Administrators` ACEs) + `GetNamedPipeClientProcessId` SID check + HMAC-only peer auth in v1; Authenticode check as follow-up. | Mandatory   |
| D5  | Signing and release separation         | Zero CI signing secrets. Build unsigned MSIX in CI and on the Windows dev host; sign separately via Azure Trusted Signing on the dedicated signing host (aligned with RFC 0027).                              | Mandatory   |
| D6  | Windows tray flyout architecture       | Native Windows 11 Acrylic/Mica menu surface, instant outside-click dismissal, never topmost over UAC / Windows Hello / prompts, native right-click fallback menu, non-truncating footer version + tooltip.    | Mandatory   |
| D7  | Runtime and helper bundling            | Bundle pinned official `win-x64` Node from `packaging/node-pins.json`, verified `dist/`, hoisted zero-symlink `node_modules`, and `browxai-desktop-helper.exe` (RFC 0016 / RFC 0027).                         | Recommended |
| D8  | Localization and MakePRI key safety    | Generate `en-US` and `es-ES` `.resw` files from the shared `src/i18n/` catalogs with `.self`-suffixed parent keys so dotted key hierarchies never collide in MakePRI.                                         | Recommended |
| D9  | Auto-update delivery                   | Defer `.appinstaller` / `winget` update checks and in-app update flow to slice W6, separate from the initial MSIX launch (W1 to W5).                                                                          | Recommended |

---

## 2. Grounded codebase baseline

Every file and function cited below was verified on `origin/main` (`a8bdac18`).

| Area                         | Current state in the repository                                                                                                                                                                                                                                                        |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows desktop helper pipe  | `helpers/desktop/crates/backend-windows/src/pipe.rs` builds `\\.\pipe\browxai-desktop-<user>`, applies `O:<sid>D:P(A;;GA;;;<sid>)`, and verifies `GetNamedPipeClientProcessId` against the server's own SID before reading requests.                                                   |
| Daemon socket and guard      | `src/cli/serve-socket.ts` (`listenPrivate`) listens on Windows pipe paths as-is; `src/transport/socket-guard.ts` (`isPipePath`, `assertOwnSocket`) skips POSIX owner/mode checks when `platform === "win32"` or `isPipePath(path)` is true.                                            |
| Operator channel protocol    | `src/helper/operator-protocol.ts` (`takeOperatorEnv`) deletes `BROWX_OPERATOR_SOCKET` and `BROWX_OPERATOR_TOKEN` after reading. `checkOperatorSocket()` currently returns `{ state: "unsafe", reason: "the operator channel needs a POSIX host" }` when `process.getuid` is undefined. |
| Desktop helper binary layout | `src/engine/adapters/desktop/helper-layout.ts` names `browxai-desktop-helper.exe` on `win32` and validates directory ownership and workspace separation.                                                                                                                               |
| Settings registry and gate   | `src/settings/registry.json`, `src/settings/settings-gate.ts`, `src/settings/settings-validators.ts`, and `scripts/gen-settings-registry.mjs` (currently emits Swift only).                                                                                                            |
| Doctor findings and i18n     | `src/doctor/findings.json`, `scripts/gen-doctor-findings.mjs`, `src/i18n/catalog-en.ts`, `src/i18n/catalog-es.ts`, `scripts/gen-app-strings.ts` (currently emits Swift `.strings` only).                                                                                               |
| Shared setup record          | [RFC 0024](0024-first-run-experience.md) section 2.4 and `src/setup/setup-record-file.ts` already reserve `%APPDATA%\browxai\setup-record.json` on Windows and block workspace overlap.                                                                                                |
| Desktop policy and seed      | `test/fixtures/desktop-policy/verdicts.json` and `test/fixtures/desktop-permabans/seed.json` already define the verdict table and Windows built-in Permaban seed (`browxai-desktop-helper.exe`, `consent.exe`, `CredentialUIBroker.exe`, `LogonUI.exe`).                               |
| Shared golden fixtures       | `test/fixtures/app-settings/` (v2 schema, validators, handoff, gate, seal), `test/fixtures/desktop-policy/`, `test/fixtures/desktop-permabans/`, `test/fixtures/operator-channel/`, `test/fixtures/setup-record/`, `test/fixtures/command-link/`, `test/fixtures/doctor/`.             |
| MCP client config detection  | `src/cli/init-clients.ts` already computes `%APPDATA%\Claude\claude_desktop_config.json` on Windows; `macos/launcher/status-mcp-json-model.swift` models Claude Desktop, Cursor, and Antigravity (`.gemini/config/mcp_config.json` plus detection markers).                            |
| Node runtime pin file        | `packaging/node-pins.json` pins Node `26.13.1` for `linux-x64`, `linux-arm64`, `darwin-arm64`, and `darwin-x64`. No `win-x64` or `win-arm64` entries exist yet.                                                                                                                        |
| Windows manual keystone      | [windows-desktop-keystone.md](../ai-context/testing/windows-desktop-keystone.md) documents running `windows-app.keystone.test.ts` over SSH via an interactive (`/it`, medium-integrity) scheduled task.                                                                                |

---

## 3. Stack decision and alternatives considered

### 3.1 Recommended stack: WinUI 3 + `.NET 10` MSIX

**Recommendation (D1): build the Windows native app in C# on WinUI 3 + `.NET 10`, packaged as an MSIX app.**

Why WinUI 3 + `.NET 10` MSIX fits `browxai`:

- **Proven Windows 11 toolchain:** Targets Windows 11 SDK 26100, MSBuild 18, and DesktopBridge / MSIX packaging, the first-party Windows desktop pipeline.
- **Native Windows 11 surface and controls:** First-class `DesktopAcrylicBackdrop` and `MicaBackdrop` materials, rounded system geometry, light/dark/high-contrast themes, and standard WinUI 3 controls for the tray flyout and companion Settings window without emulating OS chrome in HTML/CSS.
- **Built-in OS primitives:** Native MSIX `StartupTask` integration (visible in Windows Settings > Apps > Startup, with a standard-user Task Scheduler fallback for unpackaged dev runs), `Windows.Security.Credentials.UI.UserConsentVerifier` for Windows Hello owner authentication, `AppExecutionAlias` for exposing `browxai` on `PATH` cleanly, and native Windows App SDK toast notifications for RFC 0025 passive notices.
- **Native XAML accessibility:** UI Automation (`AutomationProperties`), keyboard navigation, focus rings, Narrator announcements, and text scaling work out of the box across every wizard step, approval dialog, and Settings pane.
- **Clean `.resw` localization:** First-party `en-US` and `es-ES` `.resw` resource loading with compile-time MakePRI checks, paired with deterministic `.self`-suffixed parent-key generation (section 6.5) so dotted keys from `src/i18n/` never collide.
- **Cross-platform CI testability for pure models:** Pure C# model assemblies (`Browxai.Core`) target standard `.NET 10` (`net10.0`) with zero Windows UI dependency, so `dotnet test` runs the full shared JSON golden suite on Linux CI runners as well as Windows CI runners.

### 3.2 Alternatives considered

| Criterion                         | WinUI 3 + `.NET 10` MSIX (Recommended)                                                                  | Rust `windows-rs` tray + WebView2                                                                                                       | WPF (`.NET 10`)                                                                                                      |
| --------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Native Windows 11 look & material | Native Acrylic/Mica, rounded corners, Quick Settings parity, native light/dark/high-contrast.           | Requires custom HTML/CSS emulation of Windows 11 menus and controls; WebView2 edge/backdrop flicker and focus quirks.                   | Legacy Win32 chrome; requires third-party theme libraries to approximate Mica/Acrylic and modern controls.           |
| Runtime & security surface        | Single `.NET 10` + Windows App SDK process; no embedded browser engine inside the privileged host UI.   | Lighter tray binary, shares Rust with `helpers/desktop`, but adds Edge WebView2 runtime dependency and an HTML/JS-to-native IPC bridge. | Mature `.NET 10` runtime, no embedded browser, smaller package than Windows App SDK.                                 |
| Windows Hello & modal parenting   | Direct WinRT `UserConsentVerifier` + Win32 `CredUIPromptForWindowsCredentialsW` with native HWND owner. | Possible via `windows-rs` COM/WinRT interop, but parenting modal prompts over WebView2 windows is fragile.                              | Works via WinRT interop package, but less ergonomic than WinUI 3's direct WinRT surface.                             |
| Accessibility / UI Automation     | Native XAML UI Automation tree, Narrator, high-contrast, keyboard focus rings built in.                 | Depends on ARIA inside WebView2 plus custom focus-trap plumbing between Win32 frame and web document.                                   | Mature UI Automation, though modern Windows 11 contrast and fluent control conventions lag behind WinUI 3.           |
| Packaging, `StartupTask`, alias   | Native MSIX `Package.appxmanifest` (`StartupTask`, `AppExecutionAlias`, clean uninstall).               | Requires separate MSIX wrapper or legacy Inno/WiX installer; manual registry/shortcut management.                                       | Can be wrapped in MSIX via DesktopBridge, adding a second packaging project without gaining WinUI 3 UI capabilities. |
| Localization (`en` / `es`)        | Native `.resw` with MakePRI compile checks (plus `.self` parent-key rule).                              | Custom JSON bundle loaded into WebView2 plus Win32 tray strings in Rust (two localization pipelines).                                   | `.resx` works well, though lacks WinUI 3 / MSIX PRI resource qualification.                                          |
| Shared golden testability in CI   | `Browxai.Core` (`net10.0`) runs `dotnet test` directly against `test/fixtures/` on Linux and Windows.   | Pure Rust crates also test well on Linux and Windows CI, while UI logic splits across Rust and JS/TS.                                   | `Browxai.Core` (`net10.0`) shares the same CI advantage as WinUI 3.                                                  |

**Rationale for declining alternatives:**

1. **Rust `windows-rs` + WebView2** is rejected because embedding a Chromium WebView inside the host that owns `daemon-settings.json`, the DPAPI seal key, and Windows Hello approval prompts enlarges the trusted UI attack surface and forces custom HTML/CSS emulation of native Windows 11 flyout behavior, dismissal, and accessibility.
2. **WPF (`.NET 10`)** is rejected because it brings legacy Win32 window chrome and lacks native WinUI 3 Acrylic/Mica flyout materials and first-class Windows App SDK packaging and notification integration.

### 3.3 Thin-shell architecture and zero policy duplication

The Windows app is strictly a thin native shell over the **same `browxai` daemon**, the **same `src/settings/registry.json`**, and the **same shared JSON golden fixtures** that govern the TypeScript daemon and `Browxai.app`:

- **One daemon, one policy engine:** The Windows app never enforces tool capabilities, origin allowlists, confirmation hooks, or desktop verdict logic inside C# as a replacement for the daemon. The bundled Node daemon runs `dist/cli.js` unchanged and remains the sole runtime policy enforcer.
- **No divergent copy of shared rules:** Any pure logic the Windows shell needs to read, validate, gate, or display settings and onboarding state (the registry metadata, S4 widening gate, canonical `browxai-desktop-lists-seal-v4` payload, desktop verdict display helpers, setup record merge, `PATH` link decision, doctor facts-to-findings mapping, and operator-channel wire parsing) stays pinned to a single source of truth:
  - **Code generation from JSON:** `scripts/gen-settings-registry.mjs`, `scripts/gen-doctor-findings.mjs`, and `scripts/gen-app-strings.ts` emit checked-in C# files (and `.resw` files) from `src/settings/registry.json`, `src/doctor/findings.json`, and `src/i18n/catalog-{en,es}.ts`. TS architecture tests regenerate them in memory on every CI run and fail on any diff.
  - **Mandatory golden execution in CI:** Every C# model under `windows/Browxai.Core/` MUST execute the exact existing shared JSON goldens in CI (`dotnet test`), covering:
    - `test/fixtures/app-settings/` (`daemon-settings.json`, `daemon-settings-v2.json`, `daemon-settings-handoff.json`, `daemon-settings-write.json`, `settings-gate.json`, `settings-registry.json`, `settings-v2-handoff.json`, `capabilities.json`, `config-json-repair.json`)
    - `test/fixtures/desktop-policy/verdicts.json` and `test/fixtures/desktop-permabans/seed.json`
    - `test/fixtures/operator-channel/` (`wire.json`, `handshake.json`, `requests.json`, `prompts.json`, `answers.json`, `desktop-lists.json`, `desktop-open-notice.json`, `limits.json`)
    - `test/fixtures/setup-record/`, `test/fixtures/command-link/cases.json`, and `test/fixtures/doctor/facts-to-findings.json`
  - **Optional future Rust shared crate:** If policy or seal logic ever outgrows golden-pinned C# + Swift mirrors, a single shared Rust crate (FFI-consumed by Swift and C#) can replace both mirrors without changing the goldens or the daemon wire protocol.

---

## 4. Hard security invariants (non-negotiable)

Every security invariant from [RFC 0016](0016-native-desktop-engines.md), [RFC 0020](0020-app-capability-settings.md), [RFC 0023](0023-all-settings-in-the-app.md), [RFC 0024](0024-first-run-experience.md), and [RFC 0025](0025-desktop-app-permissions.md) carries over verbatim to the Windows native app. No slice may weaken or defer any rule in this section.

### 4.1 Desktop app permissions and live-person gate

- **Live person required for desktop and high-reach apps ([RFC 0025](0025-desktop-app-permissions.md)):** Every `native-desktop` app open not already covered by a verified Permanent Allow entry requires an interactive approval from a live person over the operator channel. High-reach apps (browsers, terminals, password managers, credential stores, file managers, system tools) display the category risk warning on every prompt. Once slice P8 high-reach "Always allow" is active, an owner-authenticated saved high-reach allow has no expiry, writes an audit line to the daemon log on every R5 open, and displays a passive Windows notification and tray status notice on every use; removing the allow in Settings or adding a Permaban applies immediately to the next open.
- **`approve_actions` never pre-approves desktop apps:** `approve_actions` NEVER answers or pre-approves `native_desktop_app` (nor `native_device_app`, `self-approval`, or `human-gate-override`). `native_desktop_app` stays in `STRICTER_WHEN_ABSENT`: removing it from `BROWX_CONFIRM_REQUIRED` refuses rows R7 to R9 with no prompt.
- **Built-in non-removable Permaban seed:** Compiled into both the daemon and the Windows app (pinned by `test/fixtures/desktop-permabans/seed.json`), never editable or removable:
  - Browxai's own Windows executables and package family (`Browxai.exe`, `browxai-desktop-helper.exe`, the bundled `node.exe` under the app's package directory, and the Browxai MSIX package family / AUMID).
  - Windows security and authentication hosts: `consent.exe` (UAC), `CredentialUIBroker.exe` (Windows Hello / credential prompts), and `LogonUI.exe` (sign-in / lock screen).
- **Windows desktop identities ([RFC 0016](0016-native-desktop-engines.md) section 2.1):** `aumid:<AppUserModelID>` for packaged apps and `path:<full image path>` (case-insensitive) for Win32 desktop apps. No wildcards and no prefixes in user lists.
- **Prompt defaults and anti-flooding:** Deny is the default button and `Esc`; the "Always allow" checkbox is unchecked by default, never remembers its last state, and never takes initial keyboard focus. At most one desktop prompt is pending per daemon (`desktop-app-prompt-busy`), and three denials for the same identity within 10 minutes trigger a 10-minute cooldown (`desktop-app-prompt-cooldown`).

### 4.2 Owner authentication via Windows Hello (`OwnerAuthProof`)

Every widening settings edit ([RFC 0023](0023-all-settings-in-the-app.md) section 2.6, S4/S7), every Allow grant on a desktop open prompt, every addition to Permanent Allow in Settings, and every removal of a Permaban entry requires owner authentication:

1. **Primary mechanism:** `Windows.Security.Credentials.UI.UserConsentVerifier.RequestVerificationAsync(reason)` (Windows Hello: PIN, fingerprint, or face), parented cleanly to the active Settings or prompt window.
2. **OS-credential fallback:** When `UserConsentVerifier.CheckAvailabilityAsync()` reports `DeviceNotPresent`, `NotConfiguredForUser`, or `DisabledByPolicy`, fall back to `CredUIPromptForWindowsCredentialsW` (`CREDUIWIN_GENERIC` / Windows account verification against the current logged-on user SID). Never fall back to a plain click-through confirmation button.
3. **Single-use, digest-bound `OwnerAuthProof`:**
   - Before prompting, the pure model prepares the exact before/after state (`expectedBeforeBytes`, `proposedAfterBytes`) and computes a canonical SHA-256 `changeDigest`.
   - Only the authentication completion callback mints a non-forgeable `OwnerAuthProof` object bound to that exact `changeDigest`.
   - The writer enforces `authProof != null`, `!authProof.IsConsumed`, and `authProof.ChangeDigest == prepared.ChangeDigest`, marks the proof consumed immediately, and fails closed without touching disk or the key store on any mismatch, missing proof, or replay.
   - Cancelled, failed, or unavailable authentication writes nothing ("Nothing was changed.") and denies any pending prompt.

### 4.3 Seal HMAC key in a DPAPI / Windows Hello-protected store and fail-closed semantics

The Windows app writes `%LOCALAPPDATA%\Browxai\daemon-settings.json` using the exact version 2/3 schema and canonical `browxai-desktop-lists-seal-v4` HMAC-SHA-256 seal defined in [RFC 0025](0025-desktop-app-permissions.md) section 2.3 and [RFC 0023](0023-all-settings-in-the-app.md) section 2.3:

- **Canonical seal coverage:** `browxai-desktop-lists-seal-v4` covers `desktopListsGeneration`, `desktopAlwaysAllow`, `desktopPermaban`, `desktopApp`, `axTreeApps`, and the full normalized version 2 `settings` map (matching the exact byte serialization pinned by `test/fixtures/app-settings/`).
- **Protected key store:** The 256-bit random HMAC key, its SHA-256 `keyCheckValue`, monotonic positive `generation` counter, and mirrored `lastGoodPermaban` are serialized and sealed into `%LOCALAPPDATA%\Browxai\desktop-lists.sealkey` using:
  - Per-user DPAPI (`CryptProtectData` with `CRYPTPROTECT_UI_FORBIDDEN` so background daemon startup never hangs on a dialog, NEVER `CRYPTPROTECT_LOCAL_MACHINE`, with application-specific entropy) and an explicit owner-only NTFS DACL (`O:<user-sid>D:PAI(A;;GA;;;<user-sid>)`), or
  - A per-user Windows CNG Key Storage Provider (KSP) / Windows Hello-backed key where available without blocking non-interactive logon launch (Verify on the Windows dev host whether non-interactive `StartupTask` logon launch can unwrap a CNG/TPM key without UI; DPAPI per-user is the guaranteed baseline).
- **Fail-closed write rules:**
  - A locked, unreadable, corrupted, or ACL-violated key store blocks EVERY settings write, including narrowing writes. The app never silently regenerates a fresh key on read failure.
  - Before sealing a write, the app verifies the current on-disk file against the key store and strips any allow, `desktopApp`, `axTreeApps`, or widening/sensitive `settings.*` entry not backed by either a verified prior file or explicit owner authorization on that write, so an unrelated save never blesses tampered entries.
  - **Compare-before-write TOCTOU refusal:** The writer re-reads the on-disk bytes of `daemon-settings.json` and compares them byte-for-byte against `expectedBeforeBytes` immediately before replacing with `proposedAfterBytes` (matching RFC 0024 S12). On mismatch, it refuses the write and notifies the user to reload.
  - **Safe file writer on NTFS:** Rejects any reparse point, symlink, or junction (`FILE_ATTRIBUTE_REPARSE_POINT`) on the file or its directory chain, verifies owner equals current user SID, enforces the 8 MB size cap, writes a temp file in the same directory with owner-only DACL, calls `FlushFileBuffers`, and atomically replaces the target (`ReplaceFileW` / `MoveFileExW` with `MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH`).
- **Fail-closed launch handoff rules:**
  - If `daemon-settings.json` is invalid, or `desktopListsSeal` / `desktopListsGeneration` is missing, malformed, mismatched, stale (`file.generation < store.generation`), or the key store is unreadable, the launcher drops ALL file desktop allows and every widening, secret-adjacent, fail-closed, or gated `settings.*` entry.
  - File bans unioned with the key store's mirrored `lastGoodPermaban`, inherited environment bans, purely operational settings, and strictest narrowing values still apply.
  - If a disk write fails after the key store advances to `generation + 1`, the older file stays on disk and intentionally fails closed as `stale-generation` until the next sealed save advances to `generation + 2`.
- **`BROWX_CONFIG_READONLY` enforcement (hard line H5):** Inherited `BROWX_CONFIG_READONLY` is never settable or clearable from the Windows app. While set, the daemon enforces read-only config store behavior, the app displays a read-only banner on config-store panes, and Settings import/export are disabled.
- **Documented DPAPI residual boundary:** Per-user DPAPI protects the seal key at rest against other local accounts and offline disk copies, and blocks arbitrary text-editor tampering with `daemon-settings.json`. As on macOS's file keychain ([RFC 0025](0025-desktop-app-permissions.md) section 2.3), a same-user process with arbitrary code execution (RFC 0020 T5) can still call `CryptUnprotectData` or delete `desktop-lists.sealkey`. This residual is bounded by RFC 0020 T5, high-reach owner-authenticated prompts, inherited environment bans, and the compiled built-in Permaban seed.

### 4.4 Zero content reading and `daemon-effective.json` redaction parity

- **No content inspection:** The Windows native app NEVER reads target application window contents, screenshots, browser page bodies, DOM snapshots, cookies, or credential/token values. It communicates with the daemon exclusively over the operator channel (approvals, desktop list updates, open notices, health/session counts) and launches the bundled CLI / daemon without reading workspace artifacts.
- **`daemon-effective.json` parity ([RFC 0023](0023-all-settings-in-the-app.md) S6):** At each daemon start, the Windows launcher writes `%LOCALAPPDATA%\Browxai\daemon-effective.json` (max 512 KiB, owner-only NTFS DACL) strictly for read-only display in the Advanced pane:
  - Strictly informational; never an enforcement input. The TS daemon never reads `daemon-settings.json` or `daemon-effective.json` (enforced by existing fitness tests).
  - Every registry entry whose `kind` includes `secret` or `secret-adjacent` NEVER serializes its value; it emits only `set: true|false` and `source`.
  - Every URL, endpoint, or origin-list entry strips embedded userinfo, query, and fragment components (keeping only scheme, host, optional port, and path) and records `containsCredentials: true` when any component was stripped.
  - Default-deny on invalid values: any value failing its registry validator is never recorded verbatim (emits only `set: true` with no `value` key).
  - `failClosedCode` and `sealFailureCode` emit stable, value-free codes only.

### 4.5 Hard lines carried verbatim from RFC 0023 (H1 to H7)

| Hard line | Scope on Windows                                                                                                                                      | Enforcement in Windows app                                                |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| H1        | `BROWX_OPERATOR_SOCKET`, `BROWX_OPERATOR_TOKEN`, `operator-channel`, `live-view`                                                                      | Launcher-owned; never settable; Overview shows status, no token.          |
| H2        | `BROWX_SOCKET`                                                                                                                                        | Launcher chooses `\\.\pipe\browxai-daemon-<user>`; read-only in Advanced. |
| H3        | Secret values (`BROWX_CAPTCHA_API_KEY`, `BROWX_OATHTOOL_SEEDS`, any future token)                                                                     | Never stored in settings file; shown as "set" / "not set" only.           |
| H4        | Helper and trust overrides (`BROWX_DESKTOP_HELPER_PIPE`, `_PATH`, `_DIR`, `BROWX_DESKTOP_HELPER_ALLOW_UNSIGNED_PEER`, `BROWX_ANDROID_PINCH_DEX_PATH`) | Never settable; Advanced shows a warning row when any is set.             |
| H5        | `BROWX_CONFIG_READONLY`                                                                                                                               | Never settable; read-only banner + import/export disabled.                |
| H6        | Any path letting an agent widen its own posture or write settings / Permanent Allow                                                                   | Zero MCP tool or `set_config` path reaches app settings files.            |
| H7        | npm runtime updater variables and internal child variables                                                                                            | Not shown in UI; registry marks `not-app` / `not-a-setting`.              |

---

## 5. Named-pipe IPC posture and peer authentication

Windows has no POSIX Unix domain socket mode `0600` on the daemon or helper transport in `browxai` today; local IPC uses Windows named pipes (`\\.\pipe\...`).

### 5.1 Three private per-user pipes

| Pipe                               | Host process                     | Client process(es)                                                  | Purpose                                                                                      |
| ---------------------------------- | -------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `\\.\pipe\browxai-daemon-<user>`   | Bundled `node.exe` daemon        | `browxai bridge`, `browxai call`, `browxai tools`, app status probe | MCP JSON-RPC transport (`BROWX_SOCKET`).                                                     |
| `\\.\pipe\browxai-operator-<user>` | `Browxai.exe` (Windows host app) | Bundled `node.exe` daemon                                           | Operator approval prompts, `desktop-lists`, `desktop-open-notice` (`BROWX_OPERATOR_SOCKET`). |
| `\\.\pipe\browxai-desktop-<user>`  | `browxai-desktop-helper.exe`     | Bundled `node.exe` daemon, `Browxai.exe` (status/stop)              | UI Automation desktop engine (`helpers/desktop/crates/backend-windows/src/pipe.rs`).         |

`<user>` is derived using the exact safe ASCII sanitization rule already implemented in `helpers/desktop/crates/backend-windows/src/pipe.rs` (`pipe_name_for_user`), or a per-start random nonce (`pipe_name_with_nonce`) for the operator pipe so an earlier instance cannot pre-claim the path.

### 5.2 Private DACL and squatting defense

Every named pipe hosted by `Browxai.exe` and `browxai-desktop-helper.exe` is created with:

1. **Explicit owner and protected private DACL:** `O:<user-sid>D:PAI(A;;GA;;;<user-sid>)` (owner = current logged-on user SID; `P` protected DACL with `AI` inheritance disabled; single Allow ACE granting `GENERIC_ALL` exclusively to `<user-sid>`). Explicit ACEs for `SYSTEM`, `Administrators`, `Everyone`, and `Authenticated Users` are removed.
2. **Local-only flag:** `PIPE_REJECT_REMOTE_CLIENTS` on `CreateNamedPipeW`, blocking all SMB / network named-pipe connections.
3. **Anti-squatting flag:** `FILE_FLAG_FIRST_PIPE_INSTANCE` on the initial instance creation; if another process already owns the pipe name, creation fails closed instead of joining a foreign pipe server.
4. **Connected peer SID verification:** Immediately after `ConnectNamedPipe`, the server calls `GetNamedPipeClientProcessId`, opens the client process token, and verifies the peer SID equals the current user SID before reading any frame.

**Daemon pipe hardening (`browxai serve --socket`):** Node's `net.Server.listen("\\\\.\\pipe\\...")` uses libuv's default pipe security attributes (which do not strip `Administrators` or set `O:<user-sid>D:PAI(A;;GA;;;<user-sid>)`). In W1/W2, `Browxai.exe` will verify how to pass a pre-secured pipe or tighten the pipe DACL on the daemon listener (or use a small native handle/wrapper); exact Node/libuv behavior is marked "Verify on the Windows dev host" in section 12.

### 5.3 Operator channel extension and peer auth (v1 vs follow-up)

- **Closing the grounded codebase gap in `src/helper/operator-protocol.ts`:** `checkOperatorSocket()` currently refuses non-POSIX hosts (`process.getuid === undefined`). In W1, add a Windows named-pipe branch that validates the strict `\\.\pipe\<leaf>` format (non-empty ASCII leaf, no `..`, no control chars, length cap) and delegates channel trust to the host's private DACL plus the mutual HMAC handshake.
- **v1 peer authentication (HMAC-only):** On every daemon launch, `Browxai.exe` generates a fresh 256-bit random hex `BROWX_OPERATOR_TOKEN`, passes it solely via the child process environment (never on the command line, never written to a world-readable file, never logged), and the daemon strips it immediately via `takeOperatorEnv()`. Both sides complete the existing RFC 0013 / `operator-protocol.ts` mutual HMAC-SHA-256 handshake (`test/fixtures/operator-channel/handshake.json`) before any prompt or `desktop-lists` frame is accepted.
- **Explicit follow-up (post-RFC 0027 signed builds): peer-process Authenticode verification.** Once signed Windows binaries ship via RFC 0027 and W5, add peer-process Authenticode verification on both `Browxai.exe` (verifying the connecting daemon / helper image) and `browxai-desktop-helper.exe` (verifying the connecting daemon / app image): resolve peer PID via `GetNamedPipeClientProcessId`, read full image path via `QueryFullProcessImageNameW`, verify the binary sits inside the installed MSIX package root (or pinned helper path) and passes `WinVerifyTrust` against the expected publisher certificate chain. Recording this explicitly as a follow-up keeps v1 honest and prevents unverified signature assertions during unsigned development.

---

## 6. Windows tray flyout and companion UI (macOS popover lessons baked in)

Experience with macOS `NSPopover` in `macos/launcher/status-bar.swift` revealed concrete UX failure modes around translucency bleed, sticky dismissal, modal overlap, missing fallback menus, and footer version clipping. The Windows tray flyout design bakes those lessons in from day one.

### 6.1 Tray flyout architecture

- **Notification-area icon:** Created via `Shell_NotifyIconW` (`NOTIFYICONDATAW` with `NIF_ICON | NIF_MESSAGE | NIF_TIP | NIF_GUID`), supporting per-monitor DPI icon selection (16/20/24/32 px) and status-dot icon variants (neutral during first run, active green, warning amber, stopped/error red).
- **Native Windows 11 Acrylic/Mica menu surface:** Left-clicking the tray icon shows a borderless top-level WinUI 3 `Window` configured with `DesktopAcrylicBackdrop` (or `MicaBackdrop` fallback when transparency effects are disabled in Windows Settings), rounded 8 px corners (`DWMWA_WINDOW_CORNER_PREFERENCE = DWMWCP_ROUND`), crisp system border (`DWMWA_BORDER_COLOR`), and `WS_EX_TOOLWINDOW` (stays out of Alt+Tab and taskbar). No legacy balloon arrow and no wallpaper bleed behind translucent regions.
- **Exact anchor calculation:** Positioned above (or beside) the tray icon using `Shell_NotifyIconGetRect` clamped to the active monitor's work area (`MonitorFromPoint` + `MONITORINFO.rcWork`), scaled cleanly for 100% to 250% DPI and bottom/top/left/right or auto-hide taskbars.
- **Instant outside-click dismissal:**
  - Dismisses immediately on `WM_ACTIVATE` (`WA_INACTIVE`), window focus loss, or `Esc` key.
  - While the flyout is visible, installs a scoped low-level mouse hook (`WH_MOUSE_LL`) that hides the flyout immediately on any left/right/middle click outside its screen bounds; the hook is **uninstalled immediately on hide/close**, leaving zero background input hooks active while idle.
- **Never blocks critical OS or approval dialogs:** The flyout does NOT use persistent `HWND_TOPMOST` above system UAC (`consent.exe`), Windows Hello (`CredentialUIBroker.exe`), or Browxai's own approval prompts. Whenever an operator approval dialog or Windows Hello sheet is about to appear, the flyout closes cleanly first.
- **Clean right-click native fallback context menu:** Right-clicking the tray icon opens a crisp native context menu (`Start Service` / `Stop Service`, `Open Browxai`, `Stop Desktop Helper` when running, `Quit Browxai`) so the user always has an immediate, zero-friction control path even if the XAML flyout is closed or suppressed.
- **Non-truncating footer version string with full tooltip:** The flyout footer lays out `Browxai vX.Y.Z` in a non-truncating row (sized with explicit minimum width and zero ellipsis clipping on semver strings) with a full tooltip displaying app version, channel, bundled Node version, daemon status, and desktop helper status.

### 6.2 Tray flyout controls (W2)

- **Header:** Brand icon, live status dot, and plain-language state line (`Running`, `Stopped`, `Finish setting up Browxai` when `completedOnce` is absent).
- **First-run resume row (when incomplete):** `Finish setup (step X of Y)` opening the wizard at the first incomplete fact-backed step ([RFC 0024](0024-first-run-experience.md) section 2.3).
- **Running toggle:** Starts or stops the managed daemon cleanly, displaying inline action feedback (never silent failure).
- **Desktop helper row:** Live status dot (`Running`, `Stopped`, `Off`) and one-click **Stop** button satisfying [RFC 0016](0016-native-desktop-engines.md) G13 (`desktop-stopped-by-operator` immediate kill switch).
- **Start at logon toggle:** Backed by MSIX `Windows.ApplicationModel.StartupTask.GetAsync("BrowxaiStartupTask")` (with a standard-user per-logon Task Scheduler fallback for unpackaged dev runs; never elevated). When disabled by user or policy in Windows Settings, displays a one-click link to `ms-settings:startupapps`.
- **Primary actions:** `Open Browxai` (opens or focuses the Companion Settings window) and `Quit` (stops the managed daemon and desktop helper cleanly, releases the Job Object, removes the tray icon, and exits).
- **Footer:** Non-truncating version string with full tooltip.

### 6.3 Companion Settings window (W3)

Mirrors [RFC 0023](0023-all-settings-in-the-app.md) section 5.1, [RFC 0024](0024-first-run-experience.md) S14, and [RFC 0025](0025-desktop-app-permissions.md) P7 inside a standard WinUI 3 `NavigationView` window with `MicaBackdrop` and sidebar search driven by the generated registry:

1. **Overview:** Service state, operator channel state (H1, never showing the token), first-run line, pending-changes summary, and version info.
2. **Health:** Live doctor findings from the shared `findings.json` registry with one-click local fixes and Copy report (redacted: zero tokens, paths, origins, or app names).
3. **Capabilities:** Per-capability switches with risk tiers, batched Apply bar, and Windows Hello owner auth for `self-approval` / `human-gate-override`.
4. **Desktop Apps:** Permanent Allow and Permaban lists ([RFC 0025](0025-desktop-app-permissions.md) P7), installed Windows app picker (enumerating installed Start Menu / Win32 apps and MSIX packages, with no free-text bypass), Windows Hello owner auth when adding an allow or removing a ban, default target picker, quit-on-close, idle pause, and Limits disclosure.
5. **Approvals:** Per-hook switches (`BROWX_CONFIRM_REQUIRED`) with owner auth on widening.
6. **Sites:** Allowed origins, blocked origins, and extra URL schemes (`BROWX_NAVIGATE_EXTRA_SCHEMES`).
7. **Browser, Attach, Phones, Credentials, Storage, Diagnostics, Tools:** Registry-driven parity with [RFC 0023](0023-all-settings-in-the-app.md). iOS-specific rows under Phones display a plain "macOS only" note on Windows; Diagnostics offers "Open in Explorer" for the daemon log folder; Storage enforces workspace overlap refusals against `%LOCALAPPDATA%\Browxai`, `%APPDATA%\browxai`, and `%USERPROFILE%`.
8. **MCP Clients:** Detects installed clients on Windows and writes/removes the safe bridge entry (`{ "command": <browxai-path>, "args": ["bridge"] }`, empty `env`, backup created before write, invalid JSON/TOML refused and left untouched):
   - **Claude Desktop:** `%APPDATA%\Claude\claude_desktop_config.json`
   - **Claude Code:** `claude` on `PATH` (`claude mcp add/remove --scope user`, `%USERPROFILE%\.claude.json`)
   - **Cursor:** `%USERPROFILE%\.cursor\mcp.json`
   - **Codex:** `codex` on `PATH` (`codex mcp add/remove`, `%CODEX_HOME%\config.toml` or `%USERPROFILE%\.codex\config.toml`)
   - **Antigravity:** `%USERPROFILE%\.gemini\config\mcp_config.json` (detected via `%USERPROFILE%\.gemini\antigravity-cli`, `%USERPROFILE%\.gemini\antigravity`, or `agy` on `PATH`, supporting both standard Antigravity and `agy-compact` client/profile configuration; card omitted when not detected, matching `status-mcp-json-model.swift`). Verify exact Windows Antigravity config and `agy-compact` paths on the Windows dev host.
9. **Settings:** General (Start at logon, language `en`/`es`, "Set up again"), plus an Updates placeholder populated in W6.
10. **Advanced:** Read-only effective table built strictly from `daemon-effective.json` (RFC 0023 S6), settings file path, schema version, last write time, handoff status, hard-line H4 override warnings, and Import/Export (disabled with a banner when `BROWX_CONFIG_READONLY` is inherited).

### 6.4 First-Run Experience Wizard (W4, RFC 0024 S11 to S13 parity)

Implements the exact state model of [RFC 0024](0024-first-run-experience.md) sections 2 and 3:

- **Shared facts and record:** Reads live facts (`service.running`, `service.answering`, `command.onPath`, `clients.connected`, `capabilities.effective`, `browser.available`, `workspace.writable`, `approvals.channel`) and merges person-only fields (`deviceKind`, `language`, `consent`, `skipped`, `completedOnce`, per-surface `drafts.app`) into `%APPDATA%\browxai\setup-record.json`.
- **Steps:** Welcome (language picker) -> Background service (Start + `StartupTask`) -> Connect your AI tool (inline MCP client cards) -> What agents may do (default capabilities + `native-desktop` switch through S4 gate and compare-before-write byte check + `"Show an example"` sheet) -> Command line tool (`AppExecutionAlias` verification or safe user-owned `%LOCALAPPDATA%\Browxai\bin` PATH entry checked against `decideCommandLink`) -> Done (`You're all set` or `Almost there`).
- **Windows desktop permissions step omission:** Because Windows UI Automation requires no macOS TCC grants (`permissions: "not-applicable"` per RFC 0016), the macOS-only `permissions` step drops out of the step count cleanly with no gaps (RFC 0024 section 2.2).
- **Isolated `"Example"` approval prompt:** Rendered with a clear `"Example"` badge using a standalone view model completely isolated from the live operator-channel prompt coordinator, so pressing Allow or Deny on the example can never dispatch an IPC answer or write `daemon-settings.json` (matching RFC 0024 S12).

### 6.5 Localization (`en` / `es` `.resw`) and MakePRI parent-key protection

- `scripts/gen-app-strings.ts` is extended to generate `windows/Browxai/Strings/en-US/Resources.resw` and `windows/Browxai/Strings/es-ES/Resources.resw` directly from `src/i18n/catalog-en.ts` and `src/i18n/catalog-es.ts` (excluding `agent.*` keys, matching `test/architecture/app-strings-generated.test.ts`).
- **MakePRI `.self`-suffix protection:** Windows MakePRI builds a nested resource map splitting keys on `.`. Whenever one catalog key is a dotted prefix of another (for example both `wizard.step` and `wizard.step.title` exist), MakePRI fails the build with a parent/leaf collision (`PRI175` / `PRI222`). The generator detects every key that is a prefix of another key, writes it to `.resw` as `<key>.self`, and emits a generated C# lookup table (`AppStrings.generated.cs`) that maps original catalog IDs to their `.self`-suffixed resource names transparently. A TS architecture test verifies both the `.resw` XML output and zero MakePRI prefix collisions on every CI run.

---

## 7. Bundle layout, runtime, and daemon lifecycle

### 7.1 MSIX package layout

```text
Browxai_<VERSION>_x64.msix
  AppxManifest.xml                    Identity Name="Kalebtec.Browxai", Publisher="<PUBLISHER_CN>",
                                      runFullTrust, AppExecutionAlias (browxai.exe), StartupTask
  Browxai.exe                         WinUI 3 + .NET 10 tray & companion host (medium integrity)
  Browxai.Core.dll                    Pure shared models (registry, gate, seal, wire, wizard)
  Assets\                             Square44x44Logo, Square150x150Logo, tray status icons
  Strings\
    en-US\Resources.resw              Generated from src/i18n/catalog-en.ts (.self-safe)
    es-ES\Resources.resw              Generated from src/i18n/catalog-es.ts (.self-safe)
  Resources\
    node\
      node.exe                        Pinned official win-x64 Node binary (packaging/node-pins.json)
      node-LICENSE
    app\
      package.json
      dist\                           Verified dist/ matching release.yml reproducibility output
      node_modules\                   Production dependencies, hoisted, zero symlinks
    helpers\
      browxai-desktop-helper.exe      Optional / release-bundled Rust UIA helper (RFC 0016 / RFC 0027)
    bin\
      browxai.exe                     Thin CLI launcher shim (AppExecutionAlias target)
    THIRD_PARTY_NOTICES.md
    sbom.cdx.json
```

- **Bundled Node runtime:** Follows [RFC 0012](0012-signed-macos-app.md) and [RFC 0026](0026-linux-server-release-artifact.md) D1. Slice W5 adds `win-x64` (and `win-arm64` as a follow-up) to `packaging/node-pins.json` with its exact SHA-256 hash. System Node is not required. Chromium stays an on-demand browser download, not bundled inside the MSIX.
- **CLI shim (`Resources\bin\browxai.exe`):** Exposed as `browxai.exe` via MSIX `AppExecutionAlias` (`%LOCALAPPDATA%\Microsoft\WindowsApps\browxai.exe`, which Windows places on user `PATH` automatically). It resolves its own executable path, defaults `BROWX_SOCKET` to `\\.\pipe\browxai-daemon-<user>` when unset, and forwards stdin/stdout/stderr and exit codes directly to `Resources\node\node.exe Resources\app\dist\cli.js <args>`.
- **No elevation:** `Browxai.exe`, `node.exe`, `browxai.exe`, and `browxai-desktop-helper.exe` all run at standard medium integrity (`asInvoker`). No UAC elevation, no Windows Service (`LocalSystem`), and no writes to `HKLM` or `Program Files`.

### 7.2 User data layout and MSIX virtualization

| File / directory                                | Purpose                                                      | Owner / ACL                              |
| ----------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------- |
| `%LOCALAPPDATA%\Browxai\daemon-settings.json`   | App-owned settings file (v2/v3 + seal)                       | Owner-only NTFS DACL, outside workspace. |
| `%LOCALAPPDATA%\Browxai\daemon-effective.json`  | Read-only effective settings snapshot (RFC 0023 S6)          | Owner-only NTFS DACL, outside workspace. |
| `%LOCALAPPDATA%\Browxai\desktop-lists.sealkey`  | DPAPI-protected seal key, KCV, generation, mirrored bans     | Owner-only NTFS DACL, outside workspace. |
| `%LOCALAPPDATA%\Browxai\desktop-app-usage.json` | Unsealed last-used timestamp cache for Settings display      | Owner-only NTFS DACL.                    |
| `%LOCALAPPDATA%\Browxai\Logs\browxai.log`       | Daemon stdout/stderr log, rotated at 5 MB                    | Owner-only NTFS DACL.                    |
| `%APPDATA%\browxai\setup-record.json`           | Shared setup record read/written by both CLI and Windows app | Owner-only NTFS DACL, outside workspace. |
| `%USERPROFILE%\.browxai`                        | Default workspace (unchanged from npm CLI)                   | User default; never overlaps app state.  |

**MSIX file-system virtualization guard:** Packaged `runFullTrust` MSIX apps normally redirect writes under `%LOCALAPPDATA%` and `%APPDATA%` into per-package `LocalCache` unless disabled. Because the Windows app must share `%APPDATA%\browxai\setup-record.json` with the npm CLI and edit real MCP client config files (`%APPDATA%\Claude\claude_desktop_config.json`), `Package.appxmanifest` must declare `desktop6:FileSystemWriteVirtualization` (`disabled`) or `unvirtualizedResources` (Verify on the Windows dev host).

### 7.3 Daemon lifecycle and `browxai doctor`

- **Job Object containment:** `Browxai.exe` spawns bundled `node.exe dist/cli.js serve --socket \\.\pipe\browxai-daemon-<user>` with `CREATE_NO_WINDOW` and attaches it to a Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. Exiting or crashing the host never leaves an orphaned `node.exe` holding the pipe.
- **Clean launch environment:** Passes only essential Windows system variables (`PATH`, `USERPROFILE`, `LOCALAPPDATA`, `APPDATA`, `TEMP`, `TMP`, `SystemRoot`, `ComSpec`), inherited `BROWX_*` values merged through the registry-driven handoff, `BROWX_SOCKET`, `BROWX_OPERATOR_SOCKET`, and `BROWX_OPERATOR_TOKEN`.
- **`browxai doctor` `windows-app` row:** Informational row emitted on `win32` only (never changes exit code), matching RFC 0012's `macos-app` row. Reports whether `browxai` is running from the MSIX package, its Authenticode signature status (value-free: signed/unsigned and publisher verification outcome, never printing private paths), `StartupTask` registration status, and daemon pipe reachability.

---

## 8. Signing, packaging, and release separation

### 8.1 Hard rule: zero CI signing secrets

- **No signing credentials in CI or the repository:** `.github/workflows/` holds zero certificates, zero private keys, zero `.pfx` files, zero thumbprints, zero Azure tenant/account/endpoint identifiers, and zero signing secrets.
- **No secret or certificate paths in code or manifests:** Scripts never hardcode local certificate paths, thumbprints, or key vault URIs. All signing inputs are read from environment variables on the dedicated signing host only.

### 8.2 Unsigned MSIX build (CI and Windows dev host)

`scripts/windows/build-msix-unsigned.ps1` produces a reproducible unsigned MSIX package on Windows CI runners (per RFC 0027) and on the Windows dev host for QA:

1. Reads the app version from `package.json` and the `win-x64` Node pin from `packaging/node-pins.json`.
2. Downloads official `node-v<VERSION>-win-x64.zip`, verifies its SHA-256 against `packaging/node-pins.json` (failing closed on mismatch), and extracts `node.exe` and `LICENSE`.
3. Stages `dist/`, `package.json`, hoisted zero-symlink production `node_modules/` via `pnpm deploy --prod`, `THIRD_PARTY_NOTICES.md`, `sbom.cdx.json`, and optional `browxai-desktop-helper.exe` (verified against `BROWXAI_WIN_DESKTOP_HELPER_SHA256` when supplied).
4. Builds `Browxai.sln` (`Release`, `x64`, `.NET 10` / Windows 11 SDK 26100) and verifies `.resw` PRI generation passes with zero collisions.
5. Runs `MakeAppx.exe pack` to emit `browxai-<VERSION>-windows-x64-unsigned.msix` and its `.sha256` file.

For local QA on the Windows dev host, a developer may either run unpackaged (`dotnet run`) or sideload using a disposable local test certificate kept outside the repository.

### 8.3 Separate signing via Azure Trusted Signing (dedicated signing host)

Matching [RFC 0012](0012-signed-macos-app.md) and RFC 0027's separate-signing model, official releases are signed on the dedicated signing host using **Azure Trusted Signing**:

1. Check out the verified release tag (whose `dist/` already passed the reproducibility job in `.github/workflows/release.yml`) and build or download the unsigned staging bundle plus RFC 0027's signed `browxai-desktop-helper.exe` (verified by SHA-256).
2. Run `scripts/windows/sign-msix.ps1` on the dedicated signing host with environment variables (`BROWXAI_WIN_SIGNING_ENDPOINT`, `BROWXAI_WIN_SIGNING_ACCOUNT`, `BROWXAI_WIN_SIGNING_CERT_PROFILE`, `BROWXAI_WIN_PUBLISHER_CN`) and short-lived operator Azure authentication.
3. **Inside-out signing:**
   - Verify or sign `browxai-desktop-helper.exe` (RFC 0027).
   - Sign `Browxai.exe`, `Browxai.Core.dll`, `Resources\bin\browxai.exe`, and first-party app binaries with SHA-256 + RFC 3161 timestamp via Azure Trusted Signing. Keep the pinned official OpenJS Foundation signature on `node.exe` intact (Verify on the Windows dev host that `MakeAppx` and Windows MSIX install accept a third-party-signed bundled `node.exe` inside a Trusted-Signing-signed MSIX).
   - Stamp `Package.appxmanifest` with `Publisher="<PUBLISHER_CN>"` matching the Azure Trusted Signing certificate subject, pack the `.msix`, and sign the `.msix` with Azure Trusted Signing + RFC 3161 timestamp.
4. Verify with `signtool.exe verify /pa /v` and `Get-AuthenticodeSignature` on the `.msix` and every signed payload binary (masking any local paths in logs).
5. Write `browxai-<VERSION>-windows-x64.msix` and `browxai-<VERSION>-windows-x64.msix.sha256`, and upload to the GitHub Release alongside optional `.appinstaller` and `winget` manifest updates.

**Stable Package Identity:** `Name="Kalebtec.Browxai"` and the Azure Trusted Signing `Publisher` subject are chosen once before the first signed release and never changed, preserving `StartupTask`, `%LOCALAPPDATA%\Browxai\`, and upgrade continuity across releases.

---

## 9. Threat-model additions

The following rows will be added to [docs/threat-model.md](../threat-model.md) as slices W1 to W5 land.

| #    | Threat                                                                                 | Control                                                                                                                                                                                                                                           | Residual                                                                                                                                                                       |
| ---- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| W-T1 | Cross-user connection or pipe squatting on daemon, operator, or desktop helper pipe    | Private DACL `O:<user-sid>D:PAI(A;;GA;;;<user-sid>)` (no `SYSTEM`/`Administrators` ACEs), `PIPE_REJECT_REMOTE_CLIENTS`, `FILE_FLAG_FIRST_PIPE_INSTANCE`, `GetNamedPipeClientProcessId` SID check, mutual HMAC handshake (`BROWX_OPERATOR_TOKEN`). | Same-user code execution can connect to the daemon pipe; peer Authenticode signature verification is tracked as a post-v1 follow-up.                                           |
| W-T2 | Allowed desktop editor or same-user tool tampers with `daemon-settings.json`           | `browxai-desktop-lists-seal-v4` HMAC sealed with a 256-bit key in per-user DPAPI (`desktop-lists.sealkey`), monotonic generation, mirrored `lastGoodPermaban`, fail-closed handoff, compare-before-write TOCTOU refusal.                          | Same-user process with code execution (RFC 0020 T5) can call `CryptUnprotectData` or delete the key blob; bounded by high-reach prompts, env bans, and built-in Permaban seed. |
| W-T3 | Agent attempts to drive Browxai's own Windows UI, Windows Hello, or UAC prompts        | Compiled built-in Permaban seed (`Browxai.exe`, `browxai-desktop-helper.exe`, `consent.exe`, `CredentialUIBroker.exe`, `LogonUI.exe`) plus Windows UIPI (medium-integrity helper cannot inspect or inject into elevated windows).                 | None within medium-integrity user session.                                                                                                                                     |
| W-T4 | Forged or replayed widening settings write or approval bypass                          | Single-use, digest-bound `OwnerAuthProof` minted solely by Windows Hello (`UserConsentVerifier`) or OS-credential fallback (`CredUIPromptForWindowsCredentialsW`); fails closed if absent, consumed, or mismatched.                               | Same-user code execution (RFC 0020 T5) bypassing the app UI directly.                                                                                                          |
| W-T5 | Secret or credential leakage through `daemon-effective.json` or Advanced pane          | RFC 0023 S6 redaction: `secret` and `secret-adjacent` entries emit `set: true                                                                                                                                                                     | false` only; URL/origin/endpoint entries strip userinfo/query/fragment (`containsCredentials: true`); default-deny invalid values; informational only.                         | Same-user attacker can alter informational display file; daemon never reads it. |
| W-T6 | NTFS reparse-point, symlink, or junction redirect on settings, setup record, or `PATH` | Reject `FILE_ATTRIBUTE_REPARSE_POINT` across directory chain, verify owner SID, enforce file size caps, flush and atomic replace, refuse workspace overlap with `%LOCALAPPDATA%\Browxai` and `%APPDATA%\browxai`.                                 | Standard NTFS same-user permissions outside Browxai-owned directories.                                                                                                         |
| W-T7 | Compromised CI runner attempting to forge a signed Windows release                     | Zero CI signing secrets; CI builds unsigned MSIX only; official signing runs exclusively on the dedicated signing host via Azure Trusted Signing.                                                                                                 | Compromise of the dedicated signing host or operator Azure credentials (out of repo scope).                                                                                    |

---

## 10. Phased slice plan (W1 to W6)

Each slice is scoped for zero-trust review, ships with automated tests in CI, and builds cleanly on the prior slice.

| Slice | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Depends on                  | Verification                                                 |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------ |
| W1    | **Shared C# model and golden runner (`windows/Browxai.Core/`):** extend `scripts/gen-settings-registry.mjs` and `scripts/gen-doctor-findings.mjs` to emit C# + CI text-diff parity tests; implement version 2 settings parser, S4 bytes-gate, `browxai-desktop-lists-seal-v4` canonical seal, DPAPI key store with fail-closed semantics, `OwnerAuthProof` single-use digest binding, `daemon-effective.json` builder with RFC 0023 S6 redaction, named-pipe SDDL DACL builder (`O:<sid>D:PAI(A;;GA;;;<sid>)`), operator-channel Windows pipe support in `src/helper/operator-protocol.ts` + C# HMAC client/server, and `dotnet test` executing ALL existing shared JSON goldens in CI. | none                        | `dotnet test` (Linux + Windows CI) + TS architecture tests.  |
| W2    | **System tray icon and rich WinUI 3 flyout (`windows/Browxai/`):** `Shell_NotifyIconW` icon with live status dots, native Windows 11 Acrylic/Mica flyout with instant outside-click dismissal (`WM_ACTIVATE`, focus loss, scoped `WH_MOUSE_LL`, `Esc`), non-topmost modal handoff, native right-click fallback context menu, non-truncating version footer with tooltip, Running toggle + Job Object daemon host, Desktop helper status and Stop control (RFC 0016 G13), Start at logon (`StartupTask` + Task Scheduler fallback), Open Browxai, Quit, and `en-US`/`es-ES` `.resw` generation with `.self`-suffixed MakePRI parent-key protection.                                      | W1                          | CI build + `.resw` drift test + Windows dev host manual QA.  |
| W3    | **Companion Settings window:** `NavigationView` shell with sidebar search, Overview, Health, Capabilities, Approvals, Sites, Desktop Apps Permanent Allow & Permaban lists with installed-app picker and Windows Hello (`UserConsentVerifier` + `CredUIPromptForWindowsCredentialsW` fallback) `OwnerAuthProof`, MCP Clients detection/config for Claude Desktop, Claude Code, Cursor, Codex, and Antigravity (including `agy-compact`), Advanced read-only effective view (`daemon-effective.json`, `BROWX_CONFIG_READONLY` H5 lock), and remaining RFC 0023 panes.                                                                                                                    | W2                          | `dotnet test` pane models + Windows dev host manual QA.      |
| W4    | **First-Run Experience Wizard (RFC 0024 S11 to S13 parity):** live doctor facts from shared registry, `%APPDATA%\browxai\setup-record.json` safe reader/writer and merge, wizard steps with Back / Finish later / Resume, isolated `"Example"` approval prompt separate from live prompt coordinator, Windows command-link / `AppExecutionAlias` / safe user `PATH` setup, and consent gate with compare-before-write byte check.                                                                                                                                                                                                                                                       | W2, W3                      | `dotnet test` wizard goldens + Windows dev host manual QA.   |
| W5    | **Unsigned MSIX packaging and release templates:** `Package.appxmanifest`, `Assets/`, `Resources\bin\browxai.exe` shim, `win-x64` entry in `packaging/node-pins.json`, `scripts/windows/build-msix-unsigned.ps1`, `scripts/windows/sign-msix.ps1` (dedicated signing host Azure Trusted Signing runbook, zero CI secrets), `.appinstaller` and `winget` manifest templates, `browxai doctor` `windows-app` row, `docs/threat-model.md` W-T1 to W-T7 rows, and `docs/ai-context/testing/windows-manual-checks.md`.                                                                                                                                                                       | W4, RFC 0027 (helper build) | Windows CI unsigned MSIX build + Windows dev host manual QA. |
| W6    | **(Later) Auto-update check and update flow:** signature-pinned GitHub Releases / `.appinstaller` / `winget` update check (RFC 0022 parity), Settings Updates section, and rollback/relaunch verification. Separate from initial MSIX launch.                                                                                                                                                                                                                                                                                                                                                                                                                                           | W5                          | `dotnet test` update goldens + Windows dev host signed QA.   |

---

## 11. Test plan and verification

### 11.1 Automated CI checks

1. **C# shared golden suite (`dotnet test windows/Browxai.Core.Tests`):** Runs on Linux and Windows CI runners directly against `test/fixtures/app-settings/`, `test/fixtures/desktop-policy/`, `test/fixtures/desktop-permabans/`, `test/fixtures/operator-channel/`, `test/fixtures/setup-record/`, `test/fixtures/command-link/`, and `test/fixtures/doctor/`.
2. **Codegen and i18n drift tests (TS, CI):** Regenerate C# settings registry, C# doctor findings, and `en-US`/`es-ES` `.resw` files (asserting zero MakePRI dotted parent/leaf collisions via `.self` suffixing) in memory and fail on any diff against checked-in files.
3. **Architecture fitness tests (TS, CI):**
   - Extend `test/architecture/settings-inventory.test.ts` to scan `windows/` for `BROWX_*` references so no undocumented variable lands.
   - Keep `src/` isolation fitness tests enforcing that no daemon module names `daemon-settings.json`, `daemon-effective.json`, or `setup-record.json`.
   - Assert zero certificate paths, thumbprints, or Azure signing secret variables in CI workflows.
4. **Unsigned MSIX CI smoke build (Windows CI runner, RFC 0027):** Compiles `Browxai.sln`, runs `scripts/windows/build-msix-unsigned.ps1`, verifies `MakeAppx` succeeds, verifies zero symlinks in staged `node_modules`, and verifies bundled `node.exe` SHA-256 matches `packaging/node-pins.json`.

### 11.2 Manual verification checklist on the Windows dev host

Executed before releasing W2 to W5 (added to `docs/ai-context/testing/windows-manual-checks.md` in W5):

1. **Flyout appearance and DPI:** Verify native Windows 11 Acrylic/Mica surface, 8 px rounded corners, zero wallpaper bleed, zero legacy balloon arrow, and crisp alignment across 100%, 150%, and 200% DPI plus bottom/top/auto-hide taskbar positions.
2. **Outside-click and modal dismissal:** Verify left-clicking outside the flyout, clicking another app, or pressing `Esc` dismisses the flyout instantaneously; verify `WH_MOUSE_LL` is unhooked when closed; verify flyout closes cleanly before Windows Hello, UAC, or Browxai approval prompts and never covers them.
3. **Right-click fallback and version footer:** Verify right-click shows the native fallback menu; verify `Browxai vX.Y.Z` never truncates with ellipsis and displays full build/daemon/helper info in its tooltip.
4. **Windows Hello and fallback auth:** Verify widening a setting, adding a Permanent Allow entry, or removing a Permaban entry invokes Windows Hello (or OS-credential fallback when Hello is unconfigured); verify cancelling writes nothing and leaves `daemon-settings.json` unchanged.
5. **DPAPI seal tamper and fail-closed:** Manually edit `daemon-settings.json` with Notepad after sealing, restart daemon, and confirm file desktop allows and widening `settings.*` are stripped fail-closed while mirrored `lastGoodPermaban` bans stay enforced and Advanced reports the seal failure code.
6. **Named-pipe DACL check:** Inspect `\\.\pipe\browxai-operator-<user>`, `\\.\pipe\browxai-desktop-<user>`, and `\\.\pipe\browxai-daemon-<user>` ACLs and verify a second local user account is denied access.
7. **Desktop helper Stop control (G13):** Run the [windows-desktop-keystone.md](../ai-context/testing/windows-desktop-keystone.md) flow, press Stop in the tray flyout, and verify the helper stops immediately and sessions refuse with `desktop-stopped-by-operator`.
8. **MCP clients and `AppExecutionAlias`:** Open a fresh PowerShell window, run `browxai --version` and `browxai doctor` (confirming `windows-app` row), connect Claude Desktop, Claude Code, Cursor, Codex, and Antigravity (including `agy-compact`), and verify backup creation and bridge round-trip.
9. **First-Run Wizard and `"Example"` prompt:** Clear `%APPDATA%\browxai\setup-record.json`, launch app, walk Back / Finish later / Resume, open `"Show an example"` and confirm clicking Allow/Deny touches neither disk nor operator channel.
10. **Localization:** Switch Windows display language or wizard language picker to Spanish (`es-ES`) and verify every flyout, wizard, prompt, and Settings string renders cleanly with zero missing resource keys.
11. **MSIX install and upgrade:** Sideload unsigned/dev-signed build vN, configure settings and `StartupTask`, upgrade to vN+1 with the same package identity, and confirm `StartupTask`, `%LOCALAPPDATA%\Browxai\`, and DPAPI seal survive intact.

---

## 12. Open questions, defaults taken, and items to verify on the Windows dev host

### 12.1 Open questions and defaults taken

| #   | Question                                                                | Default taken                                                                                                                                    |
| --- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Q1  | Support `win-arm64` in initial MSIX release?                            | `win-x64` first (matching the Windows dev host and RFC 0027); `win-arm64` joins `packaging/node-pins.json` and MSIX matrix later.                |
| Q2  | Bundle `browxai-desktop-helper.exe` inside MSIX or download separately? | Bundle inside MSIX `Resources\helpers\` for signed releases (one install, one identity); optional in unsigned local dev builds.                  |
| Q3  | Keep `npm install -g browxai` working side-by-side on Windows?          | Yes, identical to RFC 0012. `PATH` order decides between `AppExecutionAlias` (`WindowsApps\browxai.exe`) and npm's global shim.                  |
| Q4  | Peer-process Authenticode verification in v1 or follow-up?              | Explicit follow-up after RFC 0027 + W5 signed builds land; v1 uses private per-user DACL + client SID check + mutual HMAC handshake.             |
| Q5  | Where does `daemon-settings.json` live on Windows?                      | `%LOCALAPPDATA%\Browxai\daemon-settings.json` (machine-local, paired with per-user DPAPI blob; `%APPDATA%\browxai\` holds `setup-record.json`).  |
| Q6  | Support Windows 10 or target Windows 11+?                               | Minimum OS version Windows 10 1903 (build 18362, matching RFC 0016 UIA/WGC floor), with Windows 11 Acrylic/Mica graceful fallback on Windows 10. |
| Q7  | How should `Browxai.exe` handle `BROWX_DESKTOP_APPS_TEAMS` on Windows?  | Strip inherited env value as on macOS; populate Windows Authenticode signer bindings only when peer/app Authenticode follow-up lands.            |
| Q8  | Auto-update mechanism (`.appinstaller` vs `winget` vs GitHub Releases)? | Deferred to slice W6; W5 ships static `.appinstaller` and `winget` manifest templates only.                                                      |

### 12.2 Verify on the Windows dev host

1. **MSIX file-system virtualization:** Confirm `desktop6:FileSystemWriteVirtualization` (`disabled`) allows packaged `Browxai.exe` to read and write real `%APPDATA%\browxai\setup-record.json` and `%APPDATA%\Claude\claude_desktop_config.json` without silent `LocalCache` redirection.
2. **Daemon named-pipe DACL with Node/libuv:** Confirm how to enforce `O:<user-sid>D:PAI(A;;GA;;;<user-sid>)` on the Node daemon's `\\.\pipe\browxai-daemon-<user>` listener (either via pre-created pipe handle inheritance or native pipe security tightening on startup).
3. **`UserConsentVerifier` window parenting:** Confirm `UserConsentVerifierInterop.RequestVerificationForWindowAsync(hwnd, reason)` parents Windows Hello cleanly over WinUI 3 Settings and approval prompt windows and falls back cleanly to `CredUIPromptForWindowsCredentialsW` when Windows Hello is unconfigured.
4. **DPAPI vs CNG KSP on non-interactive logon:** Confirm non-interactive `StartupTask` launch reads DPAPI-sealed `desktop-lists.sealkey` with `CRYPTPROTECT_UI_FORBIDDEN` without hanging or prompting.
5. **Tray flyout backdrop and hook behavior:** Confirm `DesktopAcrylicBackdrop` + `DWMWA_WINDOW_CORNER_PREFERENCE = DWMWCP_ROUND` renders cleanly with zero wallpaper bleed and that scoped `WH_MOUSE_LL` dismisses immediately on clicks to taskbar, desktop, and elevated windows.
6. **Antigravity Windows paths and `agy-compact`:** Confirm exact Windows install markers, config file paths, and `agy-compact` registration shape on the Windows dev host.
7. **Bundled `node.exe` signature inside MSIX:** Confirm `MakeAppx` and Windows MSIX installation accept the official OpenJS Foundation signature on `Resources\node\node.exe` inside an Azure Trusted Signing MSIX package without requiring re-signing of `node.exe`.
8. **`StartupTask` across MSIX upgrade:** Confirm an enabled `StartupTask` remains enabled after upgrading from version `N` to `N+1` under the same Package Family Name.
