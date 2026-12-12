# Windows Desktop Interactive QA Checklist

Manual interactive QA checklist for the `windows-app` engine and its Rust UI Automation helper (`browxai-desktop-helper.exe`). Complements the automated SSH scheduled-task runbook in [`windows-desktop-keystone.md`](./windows-desktop-keystone.md).

> Status: unverified on Windows hardware until a tester completes this checklist on a Windows 10 (version 1903, build 18362+) or Windows 11 host and records results in the table below.

> Helper path: `BROWX_DESKTOP_HELPER_PATH` is read only by `browxai doctor` and `browxai desktop helper status`. The `windows-app` connector (`src/engine/adapters/desktop/connect-windows.ts`) and the pipe client that `serve` uses (`src/util/windows-pipe-client.ts`) ignore it and refuse while `HELPER_PINS["win32-x64"]` is `null`, so a local build does not unlock `windows-app` sessions or `serve`, and the session steps below need a pinned helper.

## Session and Integrity Requirements

Run every step inside a real interactive desktop session that meets all of the following conditions:

- **Interactive logged-on console session**: `SESSIONNAME` is `Console` (or an active unlocked interactive RDP session `RDP-*`). Keep the screen **unlocked** for the entire run.
- **Standard medium integrity (never elevated)**: Run the terminal, `browxai`, `browxai-desktop-helper.exe`, and target test apps as a standard user. Never use "Run as Administrator" (High integrity `S-1-16-12288` or System `S-1-16-16384`). `browxai` never elevates and refuses elevated windows with `windows-app-elevated-target`.
- **Never directly over OpenSSH**: An OpenSSH shell runs without an interactive desktop window station (`SESSIONNAME` unset), so UI Automation (`CUIAutomation8`), `EnumWindows`, `GetForegroundWindow`, and `SendInput` cannot see or drive real top-level desktop windows. For remote SSH verification, use the interactive scheduled-task workflow in [`windows-desktop-keystone.md`](./windows-desktop-keystone.md).
- **Never as a Windows Service**: Session 0 service isolation blocks interactive desktop access and UI Automation.

## Test Targets and App Identities

Windows identities in `BROWX_DESKTOP_APPS` require exact `path:<C:\full\path\app.exe>` (case-insensitive, drive-letter absolute path, no UNC paths) or `aumid:<AppUserModelID>` entries with no wildcards or prefixes.

| Target             | How to Launch                                                                    | Expected Identity Form                                                                                                                                                                                                           |
| ------------------ | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows Calculator | `calc.exe`                                                                       | Typically `aumid:Microsoft.WindowsCalculator_8wekyb3d8bbwe!App` on Windows 10/11 (confirm exact `aumid:` or `path:` on the host).                                                                                                |
| Windows Notepad    | `notepad.exe`                                                                    | Classic Windows: `path:C:\Windows\System32\notepad.exe`. Windows 11 packaged Notepad may report `aumid:Microsoft.WindowsNotepad_8wekyb3d8bbwe!App` or its `WindowsApps` `path:`.                                                 |
| WinForms Fixture   | `powershell.exe -NoProfile -File test\fixtures\desktop\windows\fixture-form.ps1` | `path:C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe` (note: `powershell.exe` is on the built-in `terminal` high-reach list, so opening a session on it also exercises the `native_desktop_app` confirmation prompt). |

Tip: Confirm packaged AUMIDs on the test machine with:

```powershell
Get-StartApps | Where-Object { $_.Name -match 'Calculator|Notepad' }
```

When `BROWX_DESKTOP_APPS` lists more than one app, also set `BROWX_DESKTOP_APP` to the default target for `open_session`, or test one app at a time in `BROWX_DESKTOP_APPS`.

## Step-by-Step Checklist

### 1. Build and `doctor` Verification

1. From the repo root in a standard (non-elevated) interactive PowerShell prompt, build the helper:

   ```powershell
   . .\scripts\windows\build-helper.ps1 -InstallLocal
   ```

   Record the printed **SHA-256**, **byte length**, and **binary path** in the metadata header below.

2. Configure the current session for `windows-app` with one allowlisted test app (for example Notepad):

   ```powershell
   $env:BROWX_CAPABILITIES = "native-desktop"
   $env:BROWX_ENGINE = "windows-app"
   $env:BROWX_DESKTOP_APPS = "path:C:\Windows\System32\notepad.exe"
   ```

3. Run `browxai doctor --json` and inspect all checks with `"name": "desktop"`:
   - Helper row passes with `helper override: <path> (BROWX_DESKTOP_HELPER_PATH)`.
   - Authenticode row warns that the local dev build is unsigned (expected until signed release binaries ship; remember to unset `BROWX_DESKTOP_HELPER_PATH` once `browxai desktop helper install` is published).
   - Session row passes with `Windows session: interactive console (Console)` (or `info` for interactive `RDP-*`).
   - Elevation row passes with `elevation: not elevated (standard user integrity)`.
   - Windows build row passes with `build >= 18362`.
   - Command exits `0` with no failed (`"ok": false`) checks.

### 2. List Windows and Allowlist Refusal

1. Start both `notepad.exe` and `calc.exe`, keeping only Notepad in `BROWX_DESKTOP_APPS`.
2. Open a desktop session: `open_session({ engine: "windows-app" })`.
3. Call `desktop_app_list`:
   - Confirm Notepad appears in `apps` with its `identity`, `pid`, `name`, and `frontmost` state.
   - Confirm unlisted running apps (including Calculator) are counted only under `notAllowed`, with zero unlisted names or window titles exposed.
4. Call `desktop_window_list`:
   - Confirm the target app's open window appears with a decimal HWND `windowId`, `title`, `frame`, `onScreen`, `focused`, and `minimized`.
5. Verify allowlist refusals:
   - Call `desktop_app_quit` with Calculator's identity (not on `BROWX_DESKTOP_APPS`) -> refuses with `desktop-app-not-allowlisted`.
   - Call `desktop_app_launch` with Calculator's identity while no human confirmation channel is active (or decline the `native_desktop_app` prompt) -> refuses with `desktop-app-needs-person`.
   - In a separate shell with `BROWX_DESKTOP_APPS` unset or empty, attempt `open_session({ engine: "windows-app" })` -> refuses with `desktop-app-not-allowlisted`.

### 3. UIA Tree Snapshot on Calculator, Notepad, and `fixture-form.ps1`

1. **Calculator**: Add Calculator's exact identity to `BROWX_DESKTOP_APPS`, open a `windows-app` session on it, and run `snapshot`. Verify digit buttons, operator buttons, and the result display appear with non-zero bounding rects.
2. **Notepad**: Open a `windows-app` session on Notepad and run `snapshot`. Verify the text editor control and top-level controls appear.
3. **`fixture-form.ps1`**: Start the WinForms fixture:

   ```powershell
   powershell.exe -NoProfile -File test\fixtures\desktop\windows\fixture-form.ps1
   ```

   Wait for `READY pid=<pid>`, list `path:C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe` on `BROWX_DESKTOP_APPS`, open a `windows-app` session (approving the `native_desktop_app` high-reach prompt), and run `snapshot`.
   - Verify named controls appear: `AccountBox` (`Edit`), `PasswordBox` (`Edit`), `RememberCheck` (`CheckBox`), `SaveButton` (`Button`), and `StatusLabel` (`Text`).

4. Run `screenshot` on at least one target window and confirm a valid, non-empty PNG is returned.

### 4. `click` and `fill` / Typing with Foreground Fence Verification

1. Focus the target window with `desktop_window_focus` and verify basic actions:
   - **Calculator**: `click` `2`, `+`, `3`, `=` and verify the display reads `5`.
   - **Notepad**: `fill` or type a string longer than 32 characters (for example a 60-character sentence with Unicode characters) to exercise chunked UTF-16 `SendInput`, and verify the full string lands intact.
   - **`fixture-form.ps1`**: `fill` `AccountBox` with `qa-check`, `click` `SaveButton`, and confirm `StatusLabel` updates to `Saved qa-check`.
2. **Foreground fence refusal (other app frontmost)**:
   - Manually click a different application window (for example switch from Notepad to Calculator) so the target app is no longer frontmost.
   - Call `click` or `fill` on the Notepad session without calling `desktop_window_focus`.
   - Verify refusal with `desktop-target-not-frontmost`, zero focus stealing, and zero leaked clicks or keystrokes into Calculator.
3. **Window-lock refusal (second window of the same app frontmost)**:
   - Open a second Notepad window and click it so Window 2 has focus while the session holds the lock on Window 1.
   - Call `click` or `fill` on the session.
   - Verify refusal with `desktop-target-window-not-frontmost` and zero leaked input into Window 2.
4. Call `desktop_window_focus` to return focus to the locked window and confirm `click` / `fill` succeeds again.

### 5. Secure / Password Field Masking and Refusal

1. On `fixture-form.ps1`, inspect the `PasswordBox` node returned by `snapshot` (and `find`):
   - Verify `secure: true` (masked password field) and `value: "<secure>"`.
   - Verify the fixture's literal password text (`top-secret-winforms-value`) NEVER appears in `snapshot`, tool responses, or server logs.
2. Call `fill` targeting `PasswordBox`:
   - Verify immediate refusal with `desktop-secure-field`.
   - Confirm the password field value was not modified.
3. Manually click `PasswordBox` so it holds keyboard focus, then attempt typing or `press` into the window:
   - Verify refusal with `desktop-secure-field` (the helper checks `CurrentIsPassword` on the focused UIA element fail-closed before `SendInput`).

### 6. Human-First Idle Pause (`BROWX_DESKTOP_HUMAN_IDLE_MS`)

1. Set a longer pause for easy manual observation and restart the server:

   ```powershell
   $env:BROWX_DESKTOP_HUMAN_IDLE_MS = "3000"
   ```

2. Focus the target window, then actively move the mouse or press a neutral key (such as `Shift`) immediately before calling `click`, `fill`, or `desktop_window_focus`.
3. Verify the call refuses with `desktop-human-active` and yields immediately without moving the pointer or raising the window.
4. Keep hands off mouse and keyboard for more than 3 seconds (`> BROWX_DESKTOP_HUMAN_IDLE_MS`), retry the same call, and verify it succeeds.

### 7. Window Lock, Minimize / Close Recovery, Elevated Target, and High-Reach Checks

1. **Minimize recovery**:
   - Minimize the session's locked Notepad window.
   - Confirm input refuses while minimized (`desktop-target-not-frontmost` or `desktop-target-window-not-frontmost`).
   - Call `desktop_window_focus` and verify the helper restores and focuses the window (or cleanly reports `windows-app-focus-denied` / `desktop-window-focus-failed` if Windows foreground lock denies focus).
2. **Closed window recovery**:
   - With two Notepad windows open and the session locked to Window 1, manually close Window 1.
   - Call `snapshot` or `click` and confirm refusal with `desktop-window-not-found` directing the caller to `desktop_window_list` and `desktop_window_focus`.
   - Call `desktop_window_list`, then `desktop_window_focus` targeting Window 2, and confirm `snapshot` and `fill` work on Window 2.
3. **Elevated target refusal (UIPI)**:
   - Open an elevated Administrator window (for example Task Manager or an Administrator Command Prompt) while `browxai` stays at medium integrity.
   - Verify the helper refuses inspection or focus against the elevated window with `windows-app-elevated-target` (and never prompts for UAC elevation).
4. **High-reach app confirmation and refusal**:
   - With a high-reach app (such as `path:C:\Windows\System32\cmd.exe`) **not** listed in `BROWX_DESKTOP_APPS`, call `desktop_app_launch` -> refuses immediately with `desktop-app-high-reach`.
   - With a high-reach app **listed** in `BROWX_DESKTOP_APPS` (for example `path:C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`), open a session or attempt `desktop_app_launch` -> confirm the `native_desktop_app` confirmation prompt fires every time, and declining it (or running with no human channel) refuses with `desktop-app-needs-person`. Note that the Windows helper also blocks direct `launch` of denied shell/system binaries (`cmd.exe`, `powershell.exe`, `consent.exe`, and similar) with `desktop-app-high-reach` as defense-in-depth.

## Run Metadata

Fill in before recording pass/fail results:

| Field                                               | Value       |
| --------------------------------------------------- | ----------- |
| Date (UTC)                                          |             |
| Tester Handle                                       |             |
| Machine / Arch                                      | `win32-x64` |
| Windows Edition & Build (`winver` / `os.release()`) |             |
| PowerShell Edition & Version (`$PSVersionTable`)    |             |
| Git Commit SHA                                      |             |
| Rust Toolchain (`rustc --version`)                  |             |
| Helper Binary Path (`BROWX_DESKTOP_HELPER_PATH`)    |             |
| Helper SHA-256                                      |             |
| Helper Byte Length                                  |             |

## Pass / Fail Recording Table

| #   | Check                                                  | Target App                   | Expected Code / Result                                                                              | Status (`Pass` / `Fail` / `Blocked`) | Notes / Evidence |
| --- | ------------------------------------------------------ | ---------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------ | ---------------- |
| 1a  | `build-helper.ps1` build + SHA-256 + safe-path check   | Helper                       | Builds cleanly, prints SHA-256 & bytes, no admin/registry writes                                    |                                      |                  |
| 1b  | `browxai doctor --json` desktop checks                 | Helper                       | Override pass, Console session pass, non-elevated pass, build >= 18362 pass                         |                                      |                  |
| 2a  | `desktop_app_list` & `desktop_window_list`             | Notepad + Calc               | Only allowlisted app listed; unlisted counted in `notAllowed`; decimal HWND                         |                                      |                  |
| 2b  | Allowlist refusal for unlisted / empty list            | Calc / empty                 | `desktop-app-not-allowlisted` / `desktop-app-needs-person`                                          |                                      |                  |
| 3a  | UIA `snapshot` on Calculator                           | `calc.exe`                   | Digit/operator/display controls with valid rects                                                    |                                      |                  |
| 3b  | UIA `snapshot` on Notepad                              | `notepad.exe`                | Editor and window controls present                                                                  |                                      |                  |
| 3c  | UIA `snapshot` + `screenshot` on `fixture-form.ps1`    | WinForms fixture             | `AccountBox`, `PasswordBox`, `RememberCheck`, `SaveButton`, `StatusLabel`, valid PNG                |                                      |                  |
| 4a  | `click` and `fill` / >32-char UTF-16 typing            | Calc / Notepad / fixture     | Actions succeed; text and UI state update accurately                                                |                                      |                  |
| 4b  | Foreground fence refusal (other app frontmost)         | Notepad -> Calc              | `desktop-target-not-frontmost`; no focus steal or leaked input                                      |                                      |                  |
| 4c  | Window-lock refusal (second window frontmost)          | Notepad W1 -> W2             | `desktop-target-window-not-frontmost`; `desktop_window_focus` recovers                              |                                      |                  |
| 5a  | Secure field masking in `snapshot`                     | `fixture-form.ps1`           | `PasswordBox` has `secure: true`, `value: "<secure>"`, zero secret leak                             |                                      |                  |
| 5b  | Secure field `fill` and focused typing refusal         | `fixture-form.ps1`           | Refuses with `desktop-secure-field`                                                                 |                                      |                  |
| 6   | Human-first idle pause (`BROWX_DESKTOP_HUMAN_IDLE_MS`) | Notepad / fixture            | Refuses with `desktop-human-active` during movement/typing; succeeds after pause                    |                                      |                  |
| 7a  | Minimized window recovery                              | Notepad                      | Refuses while minimized; `desktop_window_focus` restores and focuses                                |                                      |                  |
| 7b  | Closed locked window recovery                          | Notepad W1 -> W2             | Refuses with `desktop-window-not-found`; `desktop_window_list` + `desktop_window_focus` recovers    |                                      |                  |
| 7c  | Elevated target refusal (UIPI)                         | Admin window                 | Refuses with `windows-app-elevated-target`; helper never elevates                                   |                                      |                  |
| 7d  | High-reach app refusal / `native_desktop_app` prompt   | `cmd.exe` / `powershell.exe` | Unlisted -> `desktop-app-high-reach`; listed -> confirm prompt (`desktop-app-needs-person` on deny) |                                      |                  |
