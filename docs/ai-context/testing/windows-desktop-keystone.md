# Windows Desktop Keystone Runbook

Manual verification runbook for `test/keystone/windows-app.keystone.test.ts` on a Windows verification host reached over SSH (RFC 0016 section 12.3).

## Why a scheduled task is required

An OpenSSH session on Windows runs in a non-interactive session with no access to the logged-on desktop window station. UI Automation (`CUIAutomation8`), `EnumWindows`, `GetForegroundWindow`, and `WindowFromPoint` only see real top-level application windows inside an unlocked, interactive logged-on user session.

## Prerequisites

1. A Windows 10 (version 1903, build 18362 or later) or Windows 11 verification host reachable over SSH.
2. The target user is logged on to the desktop console and the screen is kept **unlocked** for the duration of the run.
3. The repository is checked out and built (`pnpm install --frozen-lockfile && pnpm build`), and the helper binary is built in `helpers/desktop`:

```powershell
cd helpers\desktop
cargo build --release --locked --bin browxai-desktop-helper
```

## Running the keystone over SSH

1. Pick an absolute workspace directory writable by the logged-on user (for example `C:\browxai-verify\workspace`) and set `BROWX_WORKSPACE` to it.
2. Write a short wrapper script inside the workspace (for example `C:\browxai-verify\workspace\run-keystone.ps1`) that:
   - Starts `browxai-desktop-helper.exe --socket \\.\pipe\browxai-desktop-<user>` in the background (medium integrity, never elevated).
   - Sets `BROWX_KEYSTONE_DESKTOP_HELPER=\\.\pipe\browxai-desktop-<user>` and `BROWX_WORKSPACE=C:\browxai-verify\workspace`.
   - Runs `pnpm test:keystone test/keystone/windows-app.keystone.test.ts`, redirecting stdout and stderr to `C:\browxai-verify\workspace\windows-keystone.log` and writing the exit code to `C:\browxai-verify\workspace\windows-keystone.exit`.
   - Stops the helper process before exiting.
3. Over SSH, register a one-shot scheduled task configured with **run only when the user is logged on** (`/it`, interactive token, standard medium integrity; never `/rl HIGHEST`):

```powershell
schtasks /create /tn "BrowxaiDesktopKeystone" /sc ONCE /st 00:00 /it `
  /tr "powershell.exe -NoProfile -File C:\browxai-verify\workspace\run-keystone.ps1" /f
```

4. Start the task on demand over SSH:

```powershell
schtasks /run /tn "BrowxaiDesktopKeystone"
```

5. Poll task completion and read the results back over SSH from the workspace:

```powershell
schtasks /query /tn "BrowxaiDesktopKeystone" /fo LIST
Get-Content C:\browxai-verify\workspace\windows-keystone.log
Get-Content C:\browxai-verify\workspace\windows-keystone.exit
```

6. Remove the scheduled task when done:

```powershell
schtasks /delete /tn "BrowxaiDesktopKeystone" /f
```

## What to check in the output

- `hello` returns `platform: "windows"`, a real `RtlGetVersion` string (`major.minor.build`), `permissions: "not-applicable"`, and `stopped: false`.
- `apps` and `windows` discover the PowerShell WinForms fixture (`test/fixtures/desktop/windows/fixture-form.ps1`) with a decimal HWND string.
- `tree` returns `SaveButton` and `PasswordBox` (`secure: true`, `value: "<secure>"`, zero leakage of the password text).
- `pointer` refuses with `desktop-input-not-built` and `captureWindow` refuses with `desktop-capture-not-built`.
- Attempting `windows` or `tree` against an elevated process (for example an Administrator Task Manager window) refuses with `windows-app-elevated-target`.
- Connecting to `\\.\pipe\browxai-desktop-<user>` from a different local user account is denied by the `D:P(A;;GA;;;<sid>)` pipe DACL and `GetNamedPipeClientProcessId` SID check.
