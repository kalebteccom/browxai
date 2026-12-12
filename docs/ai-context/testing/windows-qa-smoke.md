# Windows QA Smoke Runner

Non-destructive Windows smoke runner for `browxai` at `scripts/windows/qa-smoke.ps1`. Compatible with both Windows PowerShell 5.1 and PowerShell 7+. Requires zero administrator privileges, performs zero registry writes, and removes its temporary workspace and child stdio server process in `finally`.

`browxai serve` is unavailable on Windows until a signed helper pin exists, so the script never starts a daemon. Step 3 asserts that `serve` refuses a named pipe. Step 4 drives the browser over stdio. The positive named-pipe checks (daemon DACL, `pipe://` connect, server SID pinning) are item 1 of [`windows-manual-checks.md`](windows-manual-checks.md), run against the installed app.

## Hardware verification status

Every check in `scripts/windows/qa-smoke.ps1` is **unverified on Windows hardware** until executed on a real Windows 10 or Windows 11 host and a redacted report is attached to the verification issue or PR.

| Step | Check                                                                                                          | Status                         |
| ---- | -------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| 1    | Environment, Node >= 22, and `browxai --version`                                                               | unverified on Windows hardware |
| 2    | `browxai doctor --json` parse and redaction                                                                    | unverified on Windows hardware |
| 3    | `browxai serve --socket \\.\pipe\...` refusal (exit 2 and the hardened-listener message)                       | unverified on Windows hardware |
| 4    | Real browser session smoke over stdio (`open_session`, `navigate`, `snapshot`, `verify_text`, `close_session`) | unverified on Windows hardware |
| 5    | Clipboard write smoke (`clip.exe` stdin, opt-in via `-TestClipboard`)                                          | unverified on Windows hardware |
| 6    | Isolated `browxai init` in a space-containing temp dir (opt-in via `-CheckInit`)                               | unverified on Windows hardware |

## Invocation

PowerShell 7+:

```powershell
pwsh -File scripts/windows/qa-smoke.ps1
```

Windows PowerShell 5.1:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/windows/qa-smoke.ps1
```

Run with all opt-in checks enabled and write reports to a chosen folder:

```powershell
pwsh -File scripts/windows/qa-smoke.ps1 -TestClipboard -CheckInit -OutDir .\qa-reports
```

Run against a built source checkout (`pnpm build`) when `browxai` is not on `PATH`:

```powershell
pwsh -File scripts/windows/qa-smoke.ps1 -BrowxaiPath .\dist\cli.js
```

## Flags

| Flag                         | Default           | Purpose                                                                                                                                                                                                              |
| ---------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-OutDir <path>`             | current directory | Destination directory for the redacted `.json` and `.md` reports.                                                                                                                                                    |
| `-BrowxaiPath <path>`        | auto-detect       | Explicit path to `browxai.exe`, `browxai.cmd`, `browxai.ps1`, or `dist\cli.js`. Auto-detection checks `PATH` first, then `<repo>\dist\cli.js`.                                                                       |
| `-Channel <name>`            | unset             | Browser channel passed to `open_session` (for example `chrome`, `chromium`, or `msedge`). When omitted and Chrome is absent, Step 4 falls back to bundled `chromium` if installed.                                   |
| `-Headed`                    | off               | Sets `BROWX_HEADLESS=0` for the smoke stdio server. Default runs headless (`BROWX_HEADLESS=1`).                                                                                                                      |
| `-TestClipboard`             | off               | Opt-in live write test through `clip.exe` stdin using a unique marker. Left off by default so your clipboard is never overwritten unexpectedly.                                                                      |
| `-CheckInit`                 | off               | Opt-in isolated `browxai init` check inside `<temp>\qa workspace dir` with `--no-write-user-config --no-smoke`. Verifies `.mcp.json` preserves spaces in `BROWX_WORKSPACE` and leaves user client configs untouched. |
| `-CommandTimeoutSeconds <n>` | `120`             | Per-command timeout in seconds for CLI and browser calls.                                                                                                                                                            |

## What each step checks

1. **Environment and CLI version**: Records OS build (read-only registry query with `.NET` fallback), PowerShell version and edition, Node major version (`>= 22`), resolved `browxai` shim path, and `browxai --version`.
2. **`browxai doctor --json`**: Runs `browxai doctor --json` against an isolated temp `BROWX_WORKSPACE`, validates JSON output (`version`, `ok`, `checks`), and stores the redacted result in the JSON report.
3. **`serve` refuses a Windows named pipe**: Runs `browxai serve --socket \\.\pipe\browxai-qa-<pid>-<rand>` with a 30 second limit. Passes only when the process exits with code `2` and prints `browxai: refusing to listen on Windows named pipe without hardened private DACL listener.` on stderr. The name is not a hardened daemon pipe name, so `serve` refuses it whether or not a helper is installed, and no pipe is created. A timeout, any other exit code, or a missing refusal line fails the step.
4. **Real browser session smoke over stdio**: Starts `browxai --stdio` as a child process, does the MCP `initialize` handshake over its stdin and stdout (one JSON-RPC message per line), and calls tools with `tools/call`. It needs no daemon and does not depend on Step 3. Opens an incognito managed Chromium session, navigates to an offline `data:text/html` page (avoiding Windows Defender Firewall prompts), runs `snapshot` and `verify_text`, and closes the session in `finally`. If Chromium crashes or exits unexpectedly, the step records a `BROWX_CHROMIUM_SANDBOX=off` diagnostic hint (`BROWX_CHROMIUM_SANDBOX=auto` is the default).
5. **Clipboard write smoke (opt-in)**: Without `-TestClipboard`, only checks whether `clip.exe` is on `PATH` and records `SKIP`. With `-TestClipboard`, never reads prior clipboard contents; writes a unique marker (`browxai-win-qa-clip-<pid>-<rand>`) to `clip.exe` stdin (matching `src/page/clipboard.ts`) and verifies only that the marker round-trips without logging raw clipboard text.
6. **Isolated `browxai init` with spaces (opt-in)**: With `-CheckInit`, runs `browxai init "<temp>\qa workspace dir" --no-write-user-config --no-smoke`, validates `.browxai` and `.mcp.json`, confirms `BROWX_WORKSPACE` preserves spaces in JSON and is shell-quoted in stdout, and removes the temp directory during cleanup.

## Redaction rules

Before printing paths or writing `browxai-windows-qa-report-<timestamp>.json` and `browxai-windows-qa-report-<timestamp>.md`, the script scrubs:

- `%USERPROFILE%`, `%APPDATA%`, `%LOCALAPPDATA%` (raw, forward-slash, and JSON-escaped forms) and any `X:\Users\<name>` path
- `%USERDOMAIN%\%USERNAME%` and standalone `%USERNAME%` values
- Environment variable values whose names match `BROWX_*(TOKEN|SECRET|PASSWORD|PASS|KEY|AUTH|COOKIE)` or `*(TOKEN|SECRET|API_KEY|PASSWORD)`
- Inline `BROWX_*TOKEN*=<value>` assignments and `Bearer <token>` strings

## Attaching the report

The script prints an ASCII summary table to stdout and writes two files in `-OutDir`:

- `browxai-windows-qa-report-<timestamp>.md`: compact summary table plus hints for PR comments or issues
- `browxai-windows-qa-report-<timestamp>.json`: full structured step timings and redacted `doctor --json` output

Before attaching either file to a public issue or PR, quickly scan both files to confirm no host-specific paths, corporate domain names, or custom secrets remain. Exit code is `0` when zero steps fail and `1` when one or more steps fail.
