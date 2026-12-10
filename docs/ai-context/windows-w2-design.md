# RFC 0028 Slice W2 Design Breakdown: Windows Tray Host, Flyout, Daemon Supervisor, and Approval Prompt

- **Status:** Design only (no W2 code until W1a merges and W1b review closes)
- **Governing RFCs:** [RFC 0028](../rfcs/0028-windows-native-app.md) (sections 4, 5, 6, 7, 10, 11), [RFC 0023](../rfcs/0023-all-settings-in-the-app.md) (S4, S6, H1 to H7), [RFC 0024](../rfcs/0024-first-run-experience.md), [RFC 0025](../rfcs/0025-desktop-app-permissions.md) (P7, P8, R4 to R7), [RFC 0016](../rfcs/0016-native-desktop-engines.md) (G13)
- **Dependencies:**
  - **W1a (`feat/rfc0028-w1-pipe-hardening`):** narrowed `D:P` named-pipe transport, `pipe-endpoint.json` discovery, `pipe-listen` / `pipe-connect` / `pipe-read-endpoint`, helper SHA-256 staging, operator-channel Windows pipe support.
  - **W1b (`feat/rfc0028-w1b-core`):** authenticated TPM/CNG seal store (`seal_store.rs`), `windows-env-handoff.ts`, C# settings/doctor codegen, `high-reach-windows.json`, and thin `windows/Browxai.Core/` models + shared golden runner.

## 1. W2 Sub-Slices and File Map

W2 builds the Windows tray host shell and pure view models in small, reviewable sub-slices on top of `windows/Browxai.Core/`. Every policy rule stays in `windows/Browxai.Core/` or TypeScript; `windows/Browxai.App/` contains only thin WinUI 3 / Win32 adapters and UI bindings.

### Sub-Slice Breakdown

| Sub-slice | Scope                                                                                                                                                                                                           | Reviewable Gate                                                                        |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| **W2a**   | Pure W2 C# models in `Browxai.Core`: tray/flyout state machine, operator approval prompt view model (bidi/control stripping, 60-char cap, Deny default, cooldown), operator channel wire codec, startup adapter | 100% unit + shared golden tests in `Browxai.Core.Tests` (runs on Linux and Windows CI) |
| **W2b**   | EN/ES `.resw` localization generator (`scripts/gen-app-strings.ts`) with MakePRI `.self` parent-key collision protection + `AppStrings.generated.cs` + TS drift/collision test                                  | `gen-app-strings.ts --check` + `app-strings-generated.test.ts` on Linux and Windows CI |
| **W2c**   | Win32 single-instance guard, Job Object daemon lifecycle supervisor (spawning Node + hardened W1a pipe listener + scrubbed W1b env + `daemon-effective.json`), and desktop helper Stop control (G13)            | Windows CI build + unit tests + local Windows 11 live daemon/pipe lifecycle smoke      |
| **W2d**   | `windows/Browxai.App/` WinUI 3 shell: `Shell_NotifyIconW` tray icon, Acrylic/Mica flyout with outside-click dismissal, right-click native fallback menu, and modal operator approval prompt window + Hello auth | Windows CI Release build + interactive Windows 11 dev host manual QA (DPI, focus, UAC) |

### Exact File Map

```text
scripts/
  gen-app-strings.ts                                 Extend to emit en-US/es-ES .resw + AppStrings.generated.cs (.self-safe)
test/architecture/
  app-strings-generated.test.ts                      Verify .resw byte-exact drift + zero MakePRI dotted parent/leaf collisions

windows/
  Browxai.sln                                        Adds Browxai.App alongside Browxai.Core and Browxai.Core.Tests
  Browxai.Core/
    AppStrings.generated.cs                          Generated catalog-id to .self-safe .resw key lookup table (W2b)
    TrayFlyoutModel.cs                               Pure tray icon status, menu state, footer version, action feedback (W2a)
    OperatorChannelProtocol.cs                       Mutual HMAC-SHA-256 handshake + bounded frame codec (test/fixtures/operator-channel/) (W2a)
    OperatorPromptModel.cs                           Approval prompt view model: bidi/Cc stripping, 60-char cap, R4-R7 checkbox rules, cooldown (W2a)
    StartupTaskModel.cs                              Pure state mapping for StartupTask + Task Scheduler fallback (W2a)
  Browxai.Core.Tests/
    OperatorChannelGoldenTests.cs                    Executes test/fixtures/operator-channel/{handshake,wire,requests,prompts,answers,limits,desktop-lists,desktop-open-notice}.json
    TrayFlyoutAndPromptTests.cs                      Unit tests for flyout state transitions, spoofing sanitizer, Deny default, non-truncating footer
  Browxai.App/
    Browxai.App.csproj                               WinUI 3 + .NET 10 (net10.0-windows10.0.26100.0), x64, TreatWarningsAsErrors=true, no WebView2
    App.xaml / App.xaml.cs                           Headless tray entry, single-instance guard, clean shutdown on Quit
    Strings/
      en-US/Resources.resw                           Generated from src/i18n/catalog-en.ts (W2b)
      es-ES/Resources.resw                           Generated from src/i18n/catalog-es.ts (W2b)
    Assets/                                          Per-monitor DPI tray icons (16/20/24/32 px, neutral/green/amber/red status dots)
    Host/
      SingleInstanceGuard.cs                         Per-user session-scoped named mutex (`Local\BrowxaiApp-<sid-hash>`) + bring-to-front signal
      JobObjectHandle.cs                             Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) for orphan-free child containment
      DaemonSupervisor.cs                            Spawns bundled node.exe + W1a hardened pipe listener with scrubbed W1b env, writes daemon-effective.json, tracks helper Stop (G13)
      OperatorPipeServer.cs                          Hardened `\\.\pipe\browxai-operator-<sid-hash>-<nonce>` listener (`D:P`, `PIPE_REJECT_REMOTE_CLIENTS`, peer SID/IL/non-restricted/non-AppContainer check)
      WindowsOwnerAuthenticator.cs                   HWND-parented `IUserConsentVerifierInterop` (Windows Hello) + verified `CredUIPromptForWindowsCredentialsW` + `LogonUserW`/`SspiValidateAuthIdentity` fallback + `SecureZeroMemory`; mints single-use `OwnerAuthProof`
      StartupRegistration.cs                         MSIX `StartupTask.GetAsync("BrowxaiStartupTask")` + standard-user per-logon Task Scheduler fallback (never elevated)
      HelperBinaryVerifier.cs                        Pins `browxai-desktop-helper.exe` SHA-256 against single canonical pin, rejects reparse points, stages into private owner-only dir
    Tray/
      NotifyIconController.cs                        `Shell_NotifyIconW` icon, DPI scaling, `Shell_NotifyIconGetRect` anchor math, native right-click fallback menu
      FlyoutDismissHook.cs                           Scoped `WH_MOUSE_LL` outside-click hook installed strictly while flyout is visible and unhooked immediately on hide
      TrayFlyoutWindow.xaml / .xaml.cs               Borderless Acrylic/Mica WinUI 3 flyout, 8 px rounded corners, `WS_EX_TOOLWINDOW`, non-topmost modal handoff, non-truncating version footer with tooltip
    Prompts/
      ApprovalPromptWindow.xaml / .xaml.cs           Modal approval window (Deny default + Esc, unchecked/unfocused Always Allow, canonical identity + signer line, passive toast click-to-focus only)
```

### Key W2 Architectural Boundaries

- **Single-instance guard (`SingleInstanceGuard.cs`):** Uses a per-session, per-user named mutex (`Local\BrowxaiApp-<sid-hash>`) with protected owner-only DACL so a second launch activates the existing instance cleanly and never starts a duplicate operator pipe or daemon supervisor.
- **Daemon lifecycle supervisor (`DaemonSupervisor.cs`):**
  1. Verifies `browxai-desktop-helper.exe` SHA-256 + byte length, rejects reparse points, and stages to a private owner-only directory before spawn.
  2. Mints fresh per-start `<nonce>` values for `\\.\pipe\browxai-daemon-<sid-hash>-<nonce>` and `\\.\pipe\browxai-operator-<sid-hash>-<nonce>` plus a fresh 256-bit hex `BROWX_OPERATOR_TOKEN`.
  3. Reads and verifies `%LOCALAPPDATA%\Browxai\daemon-settings.json` against the W1b authenticated TPM/CNG seal store (`seal_store.rs` via native helper/FFI seam; fails closed on tamper, replay, downgrade, or pre-seed).
  4. Builds the scrubbed child environment through `DaemonEnvHandoffModel` (stripping `NODE_OPTIONS`, inherited `BROWX_OPERATOR_*`, inherited `BROWX_DESKTOP_APPS_SOURCE`/`_TEAMS`, and secrets), writes `%LOCALAPPDATA%\Browxai\daemon-effective.json` with RFC 0023 S6 redaction and `sealKeyStrength`, and spawns Node inside a `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object with `CREATE_NO_WINDOW`.
  5. If the W1a hardened pipe listener exits unexpectedly, terminates the managed daemon fail-closed and updates tray status to Stopped/Error.
  6. Exposes the one-click **Stop** action for the desktop helper (RFC 0016 G13 `desktop-stopped-by-operator`).
- **Operator approval prompt (`ApprovalPromptWindow.xaml`):** Closes the tray flyout cleanly before showing; never uses persistent `HWND_TOPMOST` above UAC or Windows Hello; never puts `Allow` or `Approve` buttons on Windows toast notifications; invokes `WindowsOwnerAuthenticator` parented to the prompt's Win32 `HWND` before accepting any owner-gated Allow.
- **Localization wiring (`W2b`):** `scripts/gen-app-strings.ts` detects every catalog key that is a dotted prefix of another key (preventing MakePRI `PRI175`/`PRI222` errors), emits `<key>.self` in `en-US/Resources.resw` and `es-ES/Resources.resw`, and generates `AppStrings.generated.cs` so C# callers look up original catalog IDs transparently.

## 2. Test Matrix

| Layer / Check                                                                                                              | Linux CI (GitHub / Woodpecker) | GitHub `windows-latest` CI | Local Windows 11 Dev Host |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | -------------------------- | ------------------------- |
| TS lint, typecheck, format, `depcruise`, `jscpd`, `settings-inventory.test.ts` (scanning `windows/`)                       | Yes (required)                 | Yes                        | Yes                       |
| `gen-settings-registry.mjs --check`, `gen-doctor-findings.mjs --check`, `gen-app-strings.ts --check` + `.resw` drift tests | Yes (required)                 | Yes                        | Yes                       |
| `dotnet test windows/Browxai.Core.sln` (all shared JSON goldens: settings, gate, handoff, seal, doctor, operator-channel)  | Yes (required)                 | Yes (required)             | Yes                       |
| Rust `cargo fmt --check` + `cargo clippy -D warnings` + cross-platform unit tests (`backend-windows`, `desktop-helper`)    | Yes (cross-check unit tests)   | Yes (required)             | Yes                       |
| Live Win32 named-pipe `D:P` SDDL, `SECURITY_IDENTIFICATION`, creation-time/SID/IL/non-restricted checks, 12-client stress  | No (Win32 kernel)              | Yes (required)             | Yes                       |
| Live Windows Vitest suites (`windows-pipe*`, `windows-env-handoff`, `serve-windows-pipe`, `socket-guard`, `connect-win`)   | No (Win32 runtime)             | Yes (required)             | Yes                       |
| `dotnet build windows/Browxai.sln -c Release -p:Platform=x64` (WinUI 3 XAML + MakePRI `.resw` compilation, 0 warnings)     | No (WinUI 3 / Windows SDK)     | Yes (required)             | Yes                       |
| Hardware TPM 2.0 `Microsoft Platform Crypto Provider` live tests (`windows_seal_store.rs`: planting, replay, downgrade)    | No                             | No (no vTPM on runner)     | Yes (required before tag) |
| Interactive desktop QA: Tray icon DPI (100-200%), Acrylic/Mica corners, `WH_MOUSE_LL` outside-click unhook, right-click    | No                             | No (Session 0 headless)    | Yes (manual QA checklist) |
| Interactive Windows Hello (`IUserConsentVerifierInterop` HWND parenting), `CredUI` + `LogonUserW`, `DisabledByPolicy`      | No                             | No (Session 0 headless)    | Yes (manual QA checklist) |
| Interactive `StartupTask` registration + unpackaged Task Scheduler fallback + live EN/ES locale switch                     | No                             | No                         | Yes (manual QA checklist) |

## 3. Security Checklist (Mapped 1-to-1 to RFC 0028 Sections 4 and 6)

| #   | RFC 0028 Section | Control / Invariant                                                                                                                                                                                                                               | W2 Enforcement Point                                                                  | Verification Method                                                       |
| --- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| S1  | §4.1             | High-reach apps always ask a person per P8; `approve_actions` never pre-approves `native_desktop_app`; Deny is default + `Esc`; Always Allow unchecked/unfocused; 10-min cooldown                                                                 | `OperatorPromptModel.cs`, `ApprovalPromptWindow.xaml.cs`                              | Shared `operator-channel/prompts.json` + unit tests + manual QA           |
| S2  | §4.1             | Display-name spoofing defense: strip bidi overrides/isolates (`U+202A..202E`, `U+2066..2069`, `U+200E/F`, `U+061C`) and `Cc` controls, 60-char cap, canonical basename/PFN + signer                                                               | `OperatorPromptModel.cs`, `ApprovalPromptWindow.xaml.cs`                              | Unit tests with bidi/control/oversized payloads                           |
| S3  | §4.1             | Zero `Allow` or `Approve` action buttons on Windows toast notifications (passive notices or click-to-focus only)                                                                                                                                  | `ApprovalPromptWindow.xaml.cs` + toast builder                                        | Code review + unit test asserting zero action buttons on toasts           |
| S4  | §4.2             | Owner presence via HWND-parented `IUserConsentVerifierInterop`; `DisabledByPolicy` fails closed immediately; fallback `CredUIPromptForWindowsCredentialsW` verified via `LogonUserW` + `SecureZeroMemory`; passwordless accounts fail closed      | `WindowsOwnerAuthenticator.cs`                                                        | State-machine unit tests + Windows 11 dev host manual QA                  |
| S5  | §4.2             | Single-use, SHA-256 digest-bound `OwnerAuthProof` minted solely by authenticator callback; consumed atomically on write; replay/mismatch/cancel writes nothing                                                                                    | `OwnerAuthAndGateModel.cs` (`OwnerAuthProof`) + `WindowsOwnerAuthenticator.cs`        | `DoctorEffectiveAndOwnerAuthTests.cs` + write-path unit tests             |
| S6  | §4.3             | S4 bytes-gate (`EvaluateSettingsBytesGate`) and compare-before-write byte check before any `daemon-settings.json` mutation                                                                                                                        | `OwnerAuthAndGateModel.cs` (`EvaluateSettingsBytesGate`)                              | All 108 cases in `test/fixtures/app-settings/settings-gate.json`          |
| S7  | §4.3             | Authenticated TPM/CNG seal store (`seal_store.rs`), anti-planting signature check, monotonic TPM key-rotation anti-replay, anti-downgrade refusal on TPM hosts, RFC 0025 §2.3 pre-seed                                                            | `seal_store.rs` + `DesktopSealModel.cs` + `DaemonSupervisor.cs`                       | Live Windows 11 TPM 2.0 `windows_seal_store.rs` + golden vectors          |
| S8  | §4.3, §4.5 (H5)  | Fail-closed `BROWX_CONFIG_READONLY`: inherited value never settable or clearable; app displays read-only state and blocks settings writes/import/export                                                                                           | `DaemonEnvHandoffModel.cs` + `SettingsRegistry.generated.cs` (hard-line H5)           | `settings-v2-handoff.json` + `settings-inventory.test.ts`                 |
| S9  | §4.4             | Zero content reading (never reads target window content, screenshots, DOM, cookies, or tokens); `daemon-effective.json` strictly informational with RFC 0023 S6 redaction + `sealKeyStrength`                                                     | `DaemonEffectiveRecordModel.cs` + `DaemonSupervisor.cs`                               | `DoctorEffectiveAndOwnerAuthTests.cs` + `settings-inventory`              |
| S10 | §4.1, §7.3       | Strict env handoff & scrubbing: strip `NODE_OPTIONS`, inherited `BROWX_OPERATOR_*`, `BROWX_DESKTOP_APPS_SOURCE`, `BROWX_DESKTOP_APPS_TEAMS`, secrets; preserve equal-or-stricter inherited values and `BROWX_CAPABILITIES` when sealed file valid | `DaemonEnvHandoffModel.cs` + `src/util/windows-env-handoff.ts`                        | `settings-v2-handoff.json`, `daemon-settings-handoff.json`, TS + C# tests |
| S11 | §3, §6.1         | Zero WebView2 / Electron / embedded browser engine in `windows/Browxai.App/` (pure native WinUI 3 + Win32 controls only)                                                                                                                          | `Browxai.App.csproj` (zero `WebView2` PackageReference or XAML `WebView2` controls)   | Architecture/csproj check in CI                                           |
| S12 | §7.1, §6.2       | Zero elevated privileges (`asInvoker` medium integrity only; no UAC manifest elevation, no Windows Service, no `HKLM` or `Program Files` writes); Job Object kills children on exit                                                               | `Browxai.App.csproj`, `JobObjectHandle.cs`, `StartupRegistration.cs`                  | Manifest inspection + live Windows 11 `whoami /groups` check              |
| S13 | §5.1, §5.2       | Helper SHA-256 digest pinning from single canonical pin (`HELPER_PINS["win32-x64"]`), reject reparse points, stage to private `0700`/owner-only dir, narrowed `D:P` operator pipe                                                                 | `HelperBinaryVerifier.cs`, `OperatorPipeServer.cs`, `src/util/windows-pipe-client.ts` | Unit tests + live Windows 11 named-pipe ACL/SID/IL tests                  |
| S14 | §6.1, §6.2       | Tray flyout UX safety: instant outside-click dismissal with immediate `WH_MOUSE_LL` unhook on hide, never covers UAC/Hello/approval dialogs, native right-click fallback, non-truncating version footer                                           | `TrayFlyoutWindow.xaml.cs`, `FlyoutDismissHook.cs`, `NotifyIconController.cs`         | Pure state unit tests + Windows 11 dev host manual QA                     |
| S15 | §8.1             | Zero signing material, certificates, thumbprints, Partner Center / Store IDs, personal paths, or hostnames anywhere in code, workflows, tests, or docs                                                                                            | Repository-wide hygiene gate                                                          | Automated diff + commit hygiene scan (0 hits)                             |
