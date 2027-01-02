# Windows Manual Checks

Single ordered checklist of live Windows 11 manual checks that CI cannot run
because GitHub-hosted `windows-latest` runners have no hardware TPM, no
interactive Windows Hello / Secure Desktop prompt session, no live taskbar tray,
and no Microsoft Store package identity (RFC 0028 sections 11.2 and 12.3).

**Before you start:** use a standard medium-integrity Windows 11 x64 user
account (never Administrator), back up `%LOCALAPPDATA%\Browxai\`,
`%APPDATA%\browxai\setup-record.json`, `%USERPROFILE%\.browxai\config.json`,
and your MCP client config files before running checks that edit them. Restore
those backups afterwards.

**Scripted pre-check:** run [`scripts/windows/qa-smoke.ps1`](../../../scripts/windows/qa-smoke.ps1)
first on any Windows 10 or 11 host (see [`windows-qa-smoke.md`](windows-qa-smoke.md)).
It covers the CLI version, `browxai doctor --json`, the `browxai serve` named-pipe
refusal, and a managed-browser session over stdio, with no administrator rights and
no registry writes. It does not replace the numbered checks below, which cover
the app, the daemon pipe, the TPM seal, the tray, and the wizard. Attach its
redacted report to the verification record.

1. **Named-pipe DACL hardening, cross-user refusal, and server-SID pinning**
   - **Command / check:** Start `Browxai.App.exe` and its managed daemon. Inspect
     `%LOCALAPPDATA%\Browxai\run\pipe-endpoint.json` (confirm `version: 1`,
     `\\.\pipe\browxai-daemon-<16hex>-<32hex>`, live listener `pid`,
     `processStartTime`, and zero secrets). Inspect NTFS ACLs on
     `%LOCALAPPDATA%\Browxai\`, `%LOCALAPPDATA%\Browxai\run\`, and
     `pipe-endpoint.json` (`icacls`), confirming protected owner-only ACLs with
     no inherited `Users` or `Everyone` ACEs. From a second local Windows user
     account, attempt to open the daemon, operator, and desktop helper pipes.
     Verify `browxai bridge` and `browxai call get_config` connect cleanly via
     the verified pipe client connector.
   - **Expected:** Only the current user SID has access (`D:P`, zero inherited
     ACEs); the second user gets `ERROR_ACCESS_DENIED`; a client refuses any
     pipe owned by another SID or mismatched process creation time.
   - **Source:** [`docs/rfcs/0028-windows-native-app.md`](../../rfcs/0028-windows-native-app.md)
     (sections 5.1, 5.2, W-T1), `helpers/desktop/crates/backend-windows/src/pipe.rs`.

2. **Hardware TPM CNG KSP seal, tamper detection, pre-seed rejection, and delete-both reset**
   - **Command / check:**
     - Run the hardware TPM integration suite:
       `cargo test --locked -p browxai-desktop-backend-windows --test windows_seal_store`
       (inside `helpers\desktop`).
     - In the running app, save a widening setting so `daemon-settings.json`,
       `desktop-lists.sealkey`, and `desktop-lists.sealkey.permaban-mirror.json`
       exist under `%LOCALAPPDATA%\Browxai\`. Confirm `Advanced` reports
       `sealKeyStrength: cng-ksp`.
     - **Tamper test:** Edit `daemon-settings.json` with Notepad to add an
       unsealed allow entry, restart the daemon, and inspect `Advanced` and
       `browxai call get_config`.
     - **Pre-seed test:** Back up and remove `daemon-settings.json` while
       keeping `desktop-lists.sealkey` (`generation > 0`), restart the daemon,
       and confirm `pre-seeded-key-store` fails closed and rotates on the next
       owner-authenticated save.
     - **Delete-both recovery test:** Delete BOTH `desktop-lists.sealkey` and
       `desktop-lists.sealkey.permaban-mirror.json` while TPM `<base>.auth.g*`
       keys remain. Confirm launch fails closed (no silent auto-reset). Trigger
       the explicit owner-authenticated reset flow in Settings (`seal-reset-family`)
       and verify clean recovery while built-in and env bans stay enforced.
     - **DPAPI fallback posture (vTPM-less VM only):** Confirm `Advanced` and
       `browxai doctor --verbose` (`windows-app` row) visibly warn with
       `dpapi-fallback`.
   - **Expected:** Tampered files drop all file desktop allows and widening
     settings fail-closed while retaining mirrored bans; delete-both fails closed
     until explicit owner-authenticated reset completes.
   - **Source:** [`docs/rfcs/0028-windows-native-app.md`](../../rfcs/0028-windows-native-app.md)
     (section 4.3, W-T2), `helpers/desktop/crates/backend-windows/src/seal_store.rs`.

3. **System tray flyout appearance, DPI scaling, dismissal, and fallback menu**
   - **Command / check:** Left-click the notification-area tray icon across
     100%, 150%, and 200% display scaling and bottom/top/auto-hide taskbar
     placements. Click outside the flyout (desktop, taskbar, another app, and an
     elevated window) and press `Esc`. Right-click the tray icon. Hover the
     footer version string.
   - **Expected:** Native Windows 11 Acrylic/Mica surface with rounded corners,
     zero wallpaper bleed, zero legacy balloon arrow. Instant outside-click and
     `Esc` dismissal with `WH_MOUSE_LL` uninstalled while hidden. Flyout closes
     before Windows Hello, UAC, or Browxai approval dialogs and never stays
     topmost above them. Right-click shows the native fallback menu (`Start
service` / `Stop service`, `Open Browxai`, `Stop desktop helper`, `Quit
Browxai`). Footer `Browxai vX.Y.Z` never truncates with ellipsis and shows
     full tooltip details.
   - **Source:** [`docs/rfcs/0028-windows-native-app.md`](../../rfcs/0028-windows-native-app.md)
     (sections 6.1, 6.2).

4. **Windows Hello owner auth, credential fallback, approval prompts, and G13 Stop control**
   - **Command / check:**
     - Trigger a widening edit (for example enabling `self-approval` or adding a
       Permanent Allow entry) and observe the HWND-parented Windows Hello dialog.
       Repeat and click `Cancel`.
     - On an account with Windows Hello unconfigured, verify the verified
       `CredUIPromptForWindowsCredentialsW` + OS logon verification fallback; on
       `DisabledByPolicy` or a passwordless account, verify fail-closed refusal.
     - Trigger a `native_desktop_app` high-reach approval prompt over the
       operator channel. Confirm `Deny` is default at `t=0`, the 750 ms
       clickjacking guard holds `Allow`, `"Always allow"` is unchecked, display
       names strip bidi/control characters, canonical executable/signer lines
       appear, and Windows toasts carry zero `Allow` buttons.
     - Run the [`windows-desktop-keystone.md`](windows-desktop-keystone.md) flow
       and click **Stop** on the desktop helper row in the tray flyout.
   - **Expected:** Cancel or failed auth writes nothing (`daemon-settings.json`
     SHA-256 unchanged) and denies the prompt. Clicking Stop stops the
     helper and an open desktop session reports that its helper connection closed.
     A session opened later starts a helper again.
   - **Source:** [`docs/rfcs/0028-windows-native-app.md`](../../rfcs/0028-windows-native-app.md)
     (sections 4.1, 4.2, W-T3, W-T4).

5. **Companion Settings window (all 16 panes) and localization (`en-US` / `es-ES`)**
   - **Command / check:** Open `Browxai` from the tray and walk all 16
     `NavigationView` panes (`Overview`, `Health`, `Capabilities`, `Desktop apps`,
     `Approvals`, `Sites`, `Browser`, `Attach`, `Phones`, `Credentials`,
     `Storage`, `Diagnostics`, `Tools`, `MCP Clients`, `Settings`, `Advanced`)
     plus sidebar search:
     - **Desktop apps:** Test installed-app picker (Win32 + MSIX), adding/removing
       Permanent Allow and Permaban entries, and confirming built-in self-app and
       `consent.exe` / `CredentialUIBroker.exe` / `LogonUI.exe` bans cannot be
       removed.
     - **MCP Clients:** Test Connect / Update / Remove for Claude Desktop
       (`%APPDATA%\Claude\claude_desktop_config.json`), Claude Code, Cursor
       (`%USERPROFILE%\.cursor\mcp.json`), Codex, and Antigravity
       (`%USERPROFILE%\.gemini\config\mcp_config.json`, including `agy-compact`),
       verifying backup files and malformed-JSON refusal.
     - **Storage & `BROWX_CONFIG_READONLY` (H5):** Confirm workspace overlap with
       `%LOCALAPPDATA%\Browxai`, `%APPDATA%\browxai`, or `%USERPROFILE%` is
       refused. Relaunch with `BROWX_CONFIG_READONLY=1` and confirm read-only
       banner and disabled Import/Export.
     - **Advanced:** Verify `daemon-effective.json` redacts secrets (`set` only)
       and strips URL userinfo/query/fragment (`containsCredentials: true`), and
       displays H4 override warnings when set.
     - **Localization:** Switch to Spanish (`es-ES`) and verify flyout, wizard,
       approval prompts, and all 16 panes render with zero missing resource keys.
   - **Expected:** Zero crashes, zero unredacted secrets, zero MakePRI resource
     lookup errors.
   - **Source:** [`docs/rfcs/0028-windows-native-app.md`](../../rfcs/0028-windows-native-app.md)
     (sections 4.4, 4.5, 6.3, 6.5, W-T5, W-T6).

6. **W4 First-Run Experience Wizard and isolated `"Example"` prompt**
   - **Command / check:** Move aside `%APPDATA%\browxai\setup-record.json`, launch
     Browxai, and walk the wizard (`Welcome` -> `Service` ->
     `Connect your AI tool` -> `What agents may do` -> `Command line tool` ->
     `Done`). Exercise `Back`, `Finish later`, and `Resume` from the tray flyout.
     Confirm the macOS-only desktop permissions step is omitted cleanly. Open
     `"Show an example"` and click both `Allow` and `Deny`.
   - **Expected:** `%APPDATA%\browxai\setup-record.json` persists person-only
     state with zero reparse points; clicking `Allow` or `Deny` in `"Show an
example"` never touches disk and never sends an IPC answer on the operator
     channel; `Command line tool` verifies `AppExecutionAlias` or safe user PATH.
   - **Source:** [`docs/rfcs/0028-windows-native-app.md`](../../rfcs/0028-windows-native-app.md)
     (section 6.4).

7. **Unsigned MSIX build, payload verification, sideload install, virtualization, and upgrade**
   - **Command / check:**
     - Run `pwsh -NoProfile -File scripts\windows\build-msix-unsigned.ps1 -OutDir C:\browxai-msix-qa -HelperPath <path-to-helper.exe> -HelperSha256 <64hex>`.
     - Confirm `verify-msix-payload.mjs` (invoked via the hash-checked pinned
       `node.exe`) passes with zero WebView2 files, zero symlinks in staged
       `Resources\app\node_modules`, required `Resources\helpers\browxai-desktop-helper.exe`
       present, native binary allowlist satisfied, zero signing/secret files,
       minimal manifest capabilities (`runFullTrust` only, zero
       `unvirtualizedResources` and zero `FileSystemWriteVirtualization`), and a
       valid `payload-manifest.sha256`.
     - Sideload version `N` using a disposable local test certificate kept outside
       the repository, configure settings and `StartupTask`, and open a fresh
       PowerShell window to run `browxai --version` and `browxai doctor --verbose`
       via `AppExecutionAlias` (`%LOCALAPPDATA%\Microsoft\WindowsApps\browxai.exe`).
     - **Package-private AppData virtualization check (`LocalCache`):** Every
       process inside the MSIX package (`Browxai.App.exe`,
       `Resources\helpers\browxai-desktop-helper.exe`, bundled
       `Resources\node\node.exe`, and `browxai.exe` via `AppExecutionAlias`) sees
       the same transparently-virtualized view of `%LOCALAPPDATA%` and `%APPDATA%`
       under the package `LocalCache`, while unpackaged processes outside the
       package see the unpackaged tree. Inside the sideloaded package, verify:
       1. `Browxai.App.exe` writes `daemon-settings.json`, the CNG KSP seal, and
          `pipe-endpoint.json` and succeeds on `seal-read` via the bundled helper.
       2. `browxai doctor --verbose` and `browxai call get_config` (invoked via
          `AppExecutionAlias` `browxai.exe`) discover `pipe-endpoint.json`,
          complete `seal-status` (`cng-ksp`), and connect to the packaged daemon
          pipe cleanly.
       3. An unpackaged `node` process outside the package does not see the
          package-private `LocalCache` endpoint, confirming `browxai.exe`
          (`AppExecutionAlias`) is the supported CLI entry point to reach a
          packaged daemon.
     - Confirm child `node.exe` and `browxai-desktop-helper.exe` inherit MSIX
       package identity (`GetCurrentPackageFamilyName` matches self-app Permaban).
     - Upgrade to version `N+1` with the same package identity.
   - **Expected:** `browxai doctor --verbose` prints the `windows-app` row
     (warning on `Developer` signature during sideload); `StartupTask`,
     `%LOCALAPPDATA%\Browxai\`, and the CNG KSP seal survive the upgrade intact.
   - **Source:** [`docs/rfcs/0028-windows-native-app.md`](../../rfcs/0028-windows-native-app.md)
     (sections 7.1, 7.2, 8.2, 11.2, 12.3), [`docs/windows-store-submission.md`](../../windows-store-submission.md).

8. **Post-certification Microsoft Store-signed package verification**
   - **Command / check:** After Partner Center certification passes, install
     Browxai from the Microsoft Store on a clean Windows 11 host (and verify
     `winget search --source msstore Browxai`). Re-run checks 1 through 7 against
     the Store-installed build, then let the Store apply an update from `N` to
     `N+1`.
   - **Expected:** Zero SmartScreen warning on install or launch; `browxai doctor
--verbose` reports `windows-app` with `signature Store`; bundled `node.exe`
     runs cleanly inside the Store-signed MSIX; `StartupTask`, settings, and the
     seal key survive the Store update.
   - **Source:** [`docs/rfcs/0028-windows-native-app.md`](../../rfcs/0028-windows-native-app.md)
     (sections 8.3, 8.5, 11.2 item 12, 12.3 items 10 to 15).
