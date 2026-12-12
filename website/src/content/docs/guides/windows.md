---
title: Windows
description: What works in browxai on Windows 10 and 11 today, what is refused and why, how init and doctor behave there, the state of the Windows app and the Microsoft Store route, the known limits, and where the manual checks live.
---

browxai runs on Windows today as an npm install that an MCP client starts over
stdio and that drives Google Chrome. The Windows app, `browxai serve` and
`windows-app` sessions are not available yet. This page says what each of those
means, so you know which route to take.

No run of browxai's browser sessions on Windows hardware is on record. The code
paths are covered by unit tests that fake `win32` on macOS and Linux, and the
scripted checks in [Checks to run on Windows](#checks-to-run-on-windows) have not
had a recorded run. Treat everything below as implemented and not yet verified
on a real machine.

The Windows entries `browxai init` writes, the six Windows findings in
`browxai doctor` and the QA smoke runner are in the repository after 0.31.0 and
ship with the next release.

## What works and what does not

| Area                                                        | State on Windows                                                                                                                                     |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP server over stdio (`browxai --stdio`, a client's entry) | Implemented. A managed Chrome session needs Google Chrome or the bundled Chromium.                                                                   |
| `browxai init`                                              | Implemented, with Windows-specific MCP entries. See [Connect an MCP client](#connect-an-mcp-client).                                                 |
| `browxai doctor`                                            | Implemented, with six Windows findings. See [Check the machine with doctor](#check-the-machine-with-doctor).                                         |
| `browxai chrome start`, `login`, `stop`, `status`           | Implemented. `stop` checks the Chrome command line before it signals anything.                                                                       |
| `clipboard` capability                                      | Implemented through `clip.exe`, write-only.                                                                                                          |
| `browxai serve`, `bridge`, `call`, `tools`, SDK `pipe://`   | Refused. See [What is refused](#what-is-refused).                                                                                                    |
| `windows-app` sessions and `browxai desktop helper install` | Refused until a signed helper release is pinned.                                                                                                     |
| `browxai runtime`                                           | No launcher and no background job. See [Install](#install).                                                                                          |
| The Windows app and the Microsoft Store listing             | Foundations built in the repository. No installable app and no Store listing exist. See [The Windows app](#the-windows-app-and-the-microsoft-store). |

## Prerequisites

- Windows 10 or Windows 11, in a logged-on desktop session when you want a
  headed browser.
- Node 22 or newer. `browxai doctor` fails on an older major version.
- PowerShell 7, Windows PowerShell 5.1 or `cmd.exe`.
- Google Chrome. A managed session with no `channel` launches the installed
  Chrome and refuses with `chrome-not-installed` when there is none.
  `browxai chrome start` and `browxai chrome login` look for
  `Google\Chrome\Application\chrome.exe` under `%LOCALAPPDATA%`,
  `%PROGRAMFILES%` and `%PROGRAMFILES(X86)%`, in that order.

Without Chrome, fetch Playwright's bundled Chromium and opt in to it with
`BROWX_CHANNEL=chromium`:

```powershell
npx playwright-core@1.65.1 install chromium
```

The [troubleshooting page](/guides/troubleshooting/#chrome-not-installed) has
the full refusal text.

## Install

```powershell
npm install -g browxai
browxai --version
```

npm puts `browxai.cmd` and `browxai.ps1` in its global prefix, usually
`%APPDATA%\npm` (`npm prefix -g` prints it). That folder has to be on your user
`PATH`. Open a new terminal after you change `PATH`, then check:

```powershell
where.exe browxai
```

PowerShell runs `browxai.ps1` before `browxai.cmd`. When the execution policy is
`Restricted` or `AllSigned`, PowerShell refuses the script. Allow locally
created scripts for your account, or run `browxai.cmd` or use `cmd.exe`:

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

`browxai doctor` raises a finding for both of these, described below.

There is no launcher and no background job for `browxai runtime` on Windows.
Update with `npm install -g browxai@latest` and restart your MCP client, or make
the client run `npx -y browxai@latest`. The
[runtime guide](/guides/runtime-updates/#windows) says the same.

## Connect an MCP client

```powershell
browxai init .
```

`init` takes the folder to set up as its argument. On Windows it does this:

1. Creates `.browxai\` and writes `.mcp.json` with a `browxai` entry and a
   `browxai-attached` entry, both with `BROWX_WORKSPACE` set to
   `<folder>\.browxai`. An existing `.mcp.json` is left alone, and `init` prints
   the snippet to merge by hand.
2. Looks for MCP clients: Claude Code (`claude` on `PATH`), Cursor, Codex and
   Claude Desktop.
3. Adds a `browxai` entry to the user-level config of Cursor
   (`%USERPROFILE%\.cursor\mcp.json`), Codex (`%USERPROFILE%\.codex\config.toml`,
   or `%CODEX_HOME%\config.toml` when `CODEX_HOME` is absolute) and Claude
   Desktop (`%APPDATA%\Claude\claude_desktop_config.json`). It prints each
   change first, merges into an existing file and keeps the old copy as
   `<config>.browxai-bak`. A rewritten config takes the ACL of its folder.
   Claude Code keeps its settings in a file `init` does not edit, so `init`
   prints the `claude mcp add` line instead. `claude mcp add-json` needs
   PowerShell 7.3 or newer, because Windows PowerShell 5.1 and `cmd.exe` mangle
   the quotes in the JSON.
4. Starts a headless server, opens an incognito session and takes one snapshot.

`--no-write-user-config` leaves the client files alone. `--no-write` prints
everything and writes nothing. `--no-smoke` skips the snapshot check.

### What the entries run

An MCP client starts its server without a shell. Node 22 and later refuse to
start a `.cmd` file that way, so the entries never name npm's `browxai.cmd`.
They name `node.exe` and this install's `cli.js` by absolute path:

```json
{
  "mcpServers": {
    "browxai": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\Users\\<user>\\AppData\\Roaming\\npm\\node_modules\\browxai\\dist\\cli.js"],
      "env": { "BROWX_WORKSPACE": "C:\\Users\\<user>\\My Project\\.browxai" }
    }
  }
}
```

JSON needs every backslash doubled. Put the program in `command` and each
argument as its own string in `args`, with no shell quotes inside the values.

Two variations:

- Run from the npx cache, the user-level entries run `node.exe` with npm's
  `npx-cli.js`, or the `npx.cmd` beside `node.exe` through
  `<SystemRoot>\System32\cmd.exe /d /c` when its path has no space and no
  `cmd.exe` metacharacter. When neither exists, `init` writes no user-level
  entry and prints how to add one by hand. A bare `cmd` or `npx` is never
  written, because Windows searches the working directory for both first.
- Run from the packaged Windows app, the user-level entries would name the app's
  `Resources\bin\browxai.exe` with `bridge`. No installable app exists yet, so
  this applies to nobody today.

The `init` output ends with next steps for PowerShell and `cmd.exe`. Keep
`BROWX_WORKSPACE` set on every `browxai chrome` command. A Chrome started
without it uses `%USERPROFILE%\.browxai\profile`, which is a different profile
from the one the entries use.

```powershell
$env:BROWX_WORKSPACE = 'C:\Users\<user>\My Project\.browxai'
browxai chrome login
```

```cmd
set "BROWX_WORKSPACE=C:\Users\<user>\My Project\.browxai"
browxai chrome login
```

`cmd.exe` expands `%` even inside `set "..."`. When the workspace path holds a
`%`, `init` leaves the `cmd.exe` lines out and prints a warning.

## Check the machine with doctor

```powershell
browxai doctor
browxai doctor --verbose
browxai doctor --json
```

`doctor` exits 0 when no row fails. Windows warnings never fail it. `--json`
prints `version`, `ok`, `checks` and `findings`. Its rows can hold your user name
and local paths, so replace those before you paste the output into an issue.

Six findings are specific to Windows. All six are `attention`, and they show in
the command line only. `--verbose` adds a detail line to each.

| Finding                            | Raised when                                                                                                                                                                                             | Fix it prints                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `windows.long-paths-disabled`      | The workspace or default profile path is 100 characters or longer, or six folders deep, and `LongPathsEnabled` is off.                                                                                  | Turn on `LongPathsEnabled`, or move the workspace to a shorter folder.            |
| `windows.powershell-policy`        | `Get-ExecutionPolicy` says `Restricted` or `AllSigned`.                                                                                                                                                 | `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`, or run `browxai.cmd`.      |
| `windows.path-shim-missing`        | No folder on `PATH` holds `browxai.cmd` or `browxai.exe`.                                                                                                                                               | Add the npm global folder to your user `PATH` and open a new terminal.            |
| `windows.not-interactive-session`  | Desktop apps are on (`native-desktop` or the `windows-app` engine), and the process runs over SSH, in session 0, or in a session that is not `Console` or `RDP-*`.                                      | Run from an unlocked console or Remote Desktop session.                           |
| `windows.onedrive-workspace`       | The workspace or default profile sits under a OneDrive folder.                                                                                                                                          | Move the workspace and profile to a local folder outside OneDrive.                |
| `windows.defender-quarantine-hint` | The desktop helper is missing or fails its Authenticode check, or a `BROWX_DESKTOP_HELPER_PATH` copy is unsigned. A missing helper raises it only when desktop apps are on or the helper folder exists. | Check Protection history in Windows Security, or install a signed release helper. |

Two more rows appear on Windows. The `windows-app` row is informational. It says
whether browxai runs from the Windows app, the package signature, the startup
task state, the seal key strength (`cng-ksp` or `dpapi-fallback`) and whether the
daemon pipe answers. With no pinned helper installed it reads `daemon pipe
unverified (no pinned Windows helper installed)`. The `desktop` rows appear only
when `native-desktop` is on or a desktop engine is selected. They report the
helper, its Authenticode state, the session type, whether the process runs
elevated (`whoami /groups` shows High or System integrity) and whether the
Windows build is 18362 (version 1903) or newer.

`doctor` runs PowerShell, `reg.exe` and `whoami.exe` from the System32 folder by
absolute path.

## Browser sessions

A managed session launches Google Chrome, or the bundled Chromium with
`BROWX_CHANNEL=chromium`. The [configuration guide](/guides/configuration/)
covers `BROWX_CHANNEL` and the other keys.

### Chromium sandbox

`BROWX_CHROMIUM_SANDBOX` defaults to `auto`, which asks Playwright for the OS
sandbox on Windows. Windows gives no launch-time error when the sandbox cannot
run in a restricted environment such as a Server Core container or a service
account, so `auto` cannot retry without it there. If pages crash on load in such
an environment, set `BROWX_CHROMIUM_SANDBOX=off` in the server's environment and
restart the server. `off` launches with `--no-sandbox`, so the container or VM is
the only boundary left. The `chromium-sandbox` row in `browxai doctor` shows what
the host got. See the [threat model](/security/threat-model/).

### Chrome you start yourself

`browxai chrome login` opens the installed Chrome on the workspace profile with
no debug port, so you can sign in by hand. Quit that Chrome completely
afterwards. `browxai chrome start` launches Chrome with `--remote-debugging-port`
(9222 by default) for the `browxai-attached` entry, which needs the
`byob-attach` capability. `browxai chrome status` and `browxai chrome stop`
complete the set.

`browxai chrome stop` reads the PID in `chrome.pid`, then reads that process's
full command line through PowerShell and checks that it is Chrome launched with
`--user-data-dir=<this workspace's profile>`. Only then does it send
`taskkill /PID`, which asks Chrome to close so it saves cookies and releases the
profile lock. If Chrome is still alive after 2 seconds and still reads as that
Chrome, `stop` runs `taskkill /F /T`. When only a bare `chrome.exe` image name can
be read, `stop` refuses to signal the process at all and tells you to quit Chrome
by hand and delete `chrome.pid`.

A profile is open in one Chrome at a time. The
[`profile-in-use` entry](/guides/troubleshooting/#profile-in-use) says how to
free it or use another one.

### Clipboard

The `clipboard` capability is off by default. To turn it on, keep the four
defaults and add it:

```powershell
$env:BROWX_CAPABILITIES = "read,navigation,action,human,clipboard"
```

On Windows the `shortcut` copy and cut chords run `clip.exe` from System32 with
fixed arguments and no shell, and send it UTF-16LE text. The sync only writes:
browxai never reads the OS clipboard into a session. When `clip.exe` fails, the
per-session clipboard buffer still works and the result says `osSync: false`.

## What is refused

### `serve` and everything that talks to it

`browxai serve --socket ...` exits 2 on Windows and prints:

```text
browxai: refusing to listen on Windows named pipe without hardened private DACL listener.
```

The cause is in `src/cli/serve-socket.ts`. Node's own pipe listener creates a
pipe with a default access list and does not reject remote clients. browxai
listens only through its desktop helper, `browxai-desktop-helper pipe-listen`, which
creates the pipe with an owner-only access list, rejects remote clients and
checks each client's SID. The helper has to match a SHA-256 and byte-length pin
in `src/util/helper-pins-data.ts`. The `win32-x64` pin is `null`, because no
signed helper release exists. With no pin, `serve` finds no helper, starts
nothing and exits 2. That holds for any socket path, `\\.\pipe\browxai` included.

The client side has the same dependency. `browxai bridge`, `browxai call`,
`browxai tools` and an SDK `createBrowxai({ endpoint: "pipe://..." })` connect to
a Windows pipe only through the same pinned helper, which verifies the server's
SID before a byte leaves Node. With no pin they refuse. The
[bridge](/guides/bridge/) and [shell route](/guides/shell-route/) guides describe
the POSIX socket route. Their Windows notes predate this refusal.

The way to use several MCP clients on one Windows machine today is one stdio
server per client, with a distinct `profile` or `mode: "incognito"` for each
session that would otherwise share the default profile.

### `windows-app` sessions

The `windows-app` engine drives an allowlisted native app through UI Automation,
guarded `SendInput` and `PrintWindow`. It needs the `native-desktop` capability,
an app on `BROWX_DESKTOP_APPS` and the helper. Once a session passes the
capability, allowlist and approval steps, it refuses with
`windows-app-helper-missing`. Each route to the helper is closed:

- `browxai desktop helper install` refuses with `desktop-helper-not-published`,
  because no pin exists.
- `BROWX_DESKTOP_HELPER_PATH` points at a local build, and only
  `browxai doctor` and `browxai desktop helper status` read it. The connector
  ignores it, so a local build does not unlock sessions.
- `BROWX_DESKTOP_HELPER_PIPE` and the default per-user pipe need the same pinned
  helper to verify the server, so they refuse too.

`scripts\windows\build-helper.ps1` builds the helper for development, and
`browxai desktop helper status` reports what browxai sees. Neither makes a session
open. The helper's design refuses elevated targets (`windows-app-elevated-target`)
and the UAC and logon surfaces, and runs at standard medium integrity. None of
that has run on Windows hardware.

## The Windows app and the Microsoft Store

[RFC 0028](https://github.com/kalebteccom/browxai/blob/main/docs/rfcs/0028-windows-native-app.md)
designs a signed Windows app with a system tray. It hosts the same daemon
the macOS app does, with an operator channel for desktop approvals and a
settings window behind Windows Hello. The RFC is a draft.

Built in the repository, in the `windows/` folder and the helper crates:

- a hardened named pipe and its verified client connector
- a sealed key store (a TPM-backed CNG key, with a labelled DPAPI fallback)
- the tray host and approval prompts
- a settings window with 16 panes
- MCP client configuration with owner-only backups
- the first-run wizard, with English and Spanish text
- unsigned MSIX packaging: `scripts\windows\build-msix-unsigned.ps1`, a payload
  checker, a manifest template and winget templates

Not built, as the [roadmap](/reference/roadmap/) item for the app says: a signed
helper pin, a Store submission and a release. There is no installable app. No
Microsoft Store listing exists, so `winget` cannot find one either.

The planned distribution is a Microsoft Store MSIX. Microsoft signs the package
on submission, so browxai holds no Windows signing certificate for the app and
CI holds no signing secret. The Store delivers updates, with no in-app updater.
The operator steps are in the
[Store submission runbook](https://github.com/kalebteccom/browxai/blob/main/docs/windows-store-submission.md).

When the app ships, the daemon, `serve`-style sharing and the approval prompts
for desktop apps come with it. Until then, use the npm route above.

## Known limits

- **OneDrive.** Keep `BROWX_WORKSPACE` and the profile out of OneDrive folders.
  Sync can lock browser profile and state files and uploads session data to the
  cloud. `doctor` warns about it.
- **Long paths.** A deep workspace plus Chrome's profile folders can pass the
  260-character `MAX_PATH`. Use a short workspace path such as `C:\bw\app`, or
  turn on `LongPathsEnabled` (`HKLM\SYSTEM\CurrentControlSet\Control\FileSystem`,
  which needs Administrator rights and a reboot).
- **Locked files.** Windows refuses to delete or rename a file that is open.
  browxai retries renames of `config.json`, the setup record and profile
  snapshots a few times, and treats a Chromium `lockfile` as in use only while
  another process holds it open. A leftover `chrome.exe` can still keep a profile
  held. Antivirus scanning can lock a new file for a moment, so retry once.
- **Workspace permissions.** A workspace or default profile folder that browxai
  creates outside `%USERPROFILE%` and `%LOCALAPPDATA%` gets its inherited ACL
  removed and one full-control grant for your SID, set with System32 `icacls.exe`.
  When that fails, the start logs the `icacls` command to run by hand. An existing
  folder there keeps its ACL, and the start warns about it.
- **Credential CLIs.** A password manager CLI installed as an npm `.cmd` shim
  runs through `node.exe` and the shim's script. Other `.cmd` and `.bat` files
  run through `cmd.exe` only when no argument holds a `cmd.exe` metacharacter.
- **Building from source.** The `build` script in `package.json` has a
  `chmod +x dist/cli.js` step, and `cmd.exe` has no `chmod`. A run on Windows 11
  on 2026-12-09 failed at that step, and the steps around it passed. Build under
  Git Bash, or run the other steps from `package.json` by hand.
- **Electron.** Attaching to an Electron app over `--remote-debugging-port` on
  Windows has no recorded run.

## Checks to run on Windows

Three sets of checks exist. All of them are unverified on Windows hardware until
someone runs them and records the result.

**The smoke runner.** `scripts\windows\qa-smoke.ps1` runs on Windows PowerShell
5.1 and PowerShell 7. It needs no administrator rights, writes no registry keys
and removes its temporary workspace. It checks the version, `browxai doctor
--json`, the `serve` refusal above (it passes only on exit 2 and the refusal
line), and a managed-browser session over `browxai --stdio`. Two switches add
checks: `-TestClipboard` and `-CheckInit`.

```powershell
pwsh -File scripts\windows\qa-smoke.ps1 -TestClipboard -CheckInit -OutDir .\qa-reports
```

From a source checkout that is built, add `-BrowxaiPath .\dist\cli.js`. The
script writes a redacted `.json` and a `.md` report to `-OutDir`, with user
paths, domain and user names, and token-like values scrubbed. Read both files
before you attach them to an issue. The
[runbook](https://github.com/kalebteccom/browxai/blob/main/docs/ai-context/testing/windows-qa-smoke.md)
lists every flag and step.

**The manual checks.**
[`windows-manual-checks.md`](https://github.com/kalebteccom/browxai/blob/main/docs/ai-context/testing/windows-manual-checks.md)
is an ordered list of eight checks for what CI cannot run: no hosted runner has a
TPM, a Windows Hello prompt, a live tray or a Store package identity. They cover
the daemon pipe's access list and cross-user refusal, the TPM seal and its
recovery, the tray flyout, Windows Hello and approval prompts, the settings
window and Spanish text, the first-run wizard, the unsigned MSIX sideload and
upgrade, and a Store-signed install. They need a standard-user Windows 11 x64
machine and the app, so none of them can run before an installable app exists.
Run the smoke runner first, as the list says.

**The desktop checks.**
[`windows-desktop-interactive-checklist.md`](https://github.com/kalebteccom/browxai/blob/main/docs/ai-context/testing/windows-desktop-interactive-checklist.md)
walks the `windows-app` engine by hand in an unlocked, non-elevated desktop
session, and the
[keystone runbook](https://github.com/kalebteccom/browxai/blob/main/docs/ai-context/testing/windows-desktop-keystone.md)
runs the keystone test over SSH through an interactive scheduled task. The
session steps need a pinned helper, so only the `doctor` steps of the checklist
can run today.

## Report a problem

Open an issue at
[github.com/kalebteccom/browxai/issues](https://github.com/kalebteccom/browxai/issues)
with the Windows build (`winver`), Node version, `browxai --version`, how you
installed, the browser and channel, the session type (console, RDP, SSH,
container) and whether the terminal was elevated. Add the exact error code and the
output of `browxai doctor --json`. Replace your user name, machine and domain
names, internal URLs and private paths in all of it first, and leave out cookies,
tokens and screenshots of private pages.

## Related

- [Getting started](/getting-started/)
- [Troubleshooting](/guides/troubleshooting/)
- [Configuration](/guides/configuration/)
- [Keep browxai current with a runtime](/guides/runtime-updates/)
- [Threat model](/security/threat-model/)
- [Roadmap](/reference/roadmap/)
