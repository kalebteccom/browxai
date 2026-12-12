// What process a PID names, for `browxai chrome stop`. The PID comes from
// `<workspace>/chrome.pid`, a plain file, so `stop` confirms the process is
// Chrome on this workspace's profile before it sends any signal.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolveWindowsPowerShellPath, windowsSystemToolPath } from "../util/win32-fs.js";

/** How long a `ps` or `tasklist` lookup may take. */
const LOOKUP_TIMEOUT_MS = 5000;
/** Cold-start PowerShell + CIM lookup budget on Windows. */
const WIN32_CIM_TIMEOUT_MS = 10_000;

export interface ProcessLookupDeps {
  readonly execFileSync?: (
    file: string,
    args: readonly string[],
    opts: { encoding: "utf8"; timeout: number; windowsHide?: boolean },
  ) => string;
  readonly readFileSync?: (path: string, encoding: "utf8") => string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * The command line of `pid`, or undefined when it cannot be read. Linux reads
 * `/proc/<pid>/cmdline`, macOS and the other Unixes ask `ps`, and Windows
 * queries `Win32_Process.CommandLine` via `%SystemRoot%\System32\WindowsPowerShell`
 * (falling back to `%SystemRoot%\System32\tasklist.exe` when PowerShell/CIM is
 * unavailable).
 */
/**
 * The PowerShell `-Command` text that prints `pid`'s command line. Windows
 * PowerShell 5.1 writes to a pipe in the OEM code page, which would mangle a
 * non-ASCII profile path when Node decodes it as UTF-8, so the command first
 * sets the console output encoding to UTF-8. `pid` is a checked integer.
 */
export function win32CommandLineQuery(pid: number): string {
  return (
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; " +
    `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`
  );
}

export function processCommandLine(
  pid: number,
  platform: NodeJS.Platform = process.platform,
  deps: ProcessLookupDeps = {},
): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const execFile = deps.execFileSync ?? ((file, args, opts) => execFileSync(file, [...args], opts));
  const readFile = deps.readFileSync ?? ((path, encoding) => readFileSync(path, encoding));
  const env = deps.env ?? process.env;
  try {
    if (platform === "linux") {
      const raw = readFile(`/proc/${pid}/cmdline`, "utf8");
      return raw.split("\0").join(" ").trim() || undefined;
    }
    if (platform === "win32") {
      try {
        const psPath = resolveWindowsPowerShellPath(env);
        const cimOut = execFile(
          psPath,
          ["-NoProfile", "-NonInteractive", "-Command", win32CommandLineQuery(pid)],
          {
            encoding: "utf8",
            timeout: WIN32_CIM_TIMEOUT_MS,
            windowsHide: true,
          },
        );
        const line = cimOut.trim();
        if (line) return line;
      } catch {
        /* fall back to tasklist when CIM/PowerShell fails */
      }
      const tasklistPath = windowsSystemToolPath("tasklist.exe", env);
      const out = execFile(tasklistPath, ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
        encoding: "utf8",
        timeout: LOOKUP_TIMEOUT_MS,
        windowsHide: true,
      });
      const row = /^"([^"]+)","(\d+)"/m.exec(out);
      return row && Number(row[2]) === pid ? row[1] : undefined;
    }
    const out = execFile("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      timeout: LOOKUP_TIMEOUT_MS,
    });
    return out.trim() || undefined;
  } catch {
    return undefined;
  }
}

export interface TaskkillDeps {
  readonly execFileSync?: (
    file: string,
    args: readonly string[],
    opts: { stdio: "ignore"; timeout: number; windowsHide: true },
  ) => unknown;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Signal `pid` on Windows via `%SystemRoot%\System32\taskkill.exe`.
 * Without `force`, sends a graceful `WM_CLOSE` so Chrome flushes cookies and
 * releases `lockfile`; with `force`, passes `/F /T` to terminate the process tree.
 * Returns true when `taskkill.exe` exited 0.
 */
export function taskkillPid(pid: number, force: boolean, deps: TaskkillDeps = {}): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const execFile = deps.execFileSync ?? ((file, args, opts) => execFileSync(file, [...args], opts));
  const taskkillPath = windowsSystemToolPath("taskkill.exe", deps.env ?? process.env);
  const args = force ? ["/F", "/T", "/PID", String(pid)] : ["/PID", String(pid)];
  try {
    execFile(taskkillPath, args, {
      stdio: "ignore",
      timeout: LOOKUP_TIMEOUT_MS,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

/** A Chrome or Chromium executable at the start of a POSIX command line:
 *  `/opt/google/chrome/chrome`, `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,
 *  `chrome.exe`. The directory part has no spaces, except inside a macOS
 *  `.app` bundle path, so `vim /tmp/chrome` does not match. */
const CHROME_EXECUTABLE =
  /^(?:[^\s]*[/\\]|.*\.app\/Contents\/MacOS\/)?(?:google chrome|google-chrome(?:-stable)?|chrome|chrome\.exe|chromium(?:-browser)?|chromium\.exe)(?:\s|$)/i;

/** A Chrome or Chromium executable at the start of a Windows command line,
 *  handling quoted or unquoted paths with spaces (`"C:\Program Files\...\chrome.exe"`)
 *  as well as bare image names (`chrome.exe`) from `tasklist` fallback. */
const WIN32_CHROME_EXECUTABLE =
  /^(?:"(?:[^"\r\n]*[/\\])?(?:chrome|chromium)\.exe"|(?:[A-Za-z]:[/\\](?:(?!\.exe\s)[^\r\n"])*[/\\])?(?:chrome|chromium)\.exe)(?:\s|$)/i;

const WIN32_BARE_CHROME_IMAGE = /^(?:chrome|chromium)\.exe$/i;

/** True when `commandLine` carries `--user-data-dir=<profileDir>` as its own
 *  argument: the value must end at the end of the line or at whitespace (or a
 *  closing quote on Windows), so `/w/profile-other` does not satisfy `/w/profile`. */
export function hasUserDataDir(
  commandLine: string,
  profileDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === "win32") {
    const hay = commandLine.replace(/\//g, "\\").toLowerCase();
    const needle = profileDir.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
    const patterns = [
      { prefix: `--user-data-dir=${needle}`, closeQuote: false },
      { prefix: `--user-data-dir="${needle}"`, closeQuote: false },
      { prefix: `"--user-data-dir=${needle}"`, closeQuote: false },
    ];
    for (const { prefix } of patterns) {
      let from = 0;
      // cap: each pass moves `from` past one match.
      for (;;) {
        const at = hay.indexOf(prefix, from);
        if (at < 0) break;
        const end = at + prefix.length;
        const startsArg = at === 0 || /\s/.test(hay.charAt(at - 1));
        const endsArg = end === hay.length || /\s/.test(hay.charAt(end));
        if (startsArg && endsArg) return true;
        from = at + 1;
      }
    }
    return false;
  }
  const flag = `--user-data-dir=${profileDir}`;
  let from = 0;
  // cap: each pass moves `from` past one match, so the loop ends at the end of the line.
  for (;;) {
    const at = commandLine.indexOf(flag, from);
    if (at < 0) return false;
    const end = at + flag.length;
    const startsArg = at === 0 || /\s/.test(commandLine.charAt(at - 1));
    const endsArg = end === commandLine.length || /\s/.test(commandLine.charAt(end));
    if (startsArg && endsArg) return true;
    from = at + 1;
  }
}

export interface ChromeMatchOptions {
  /** When true on Windows and `profileDir` is known, refuse bare `tasklist.exe`
   *  image names (`chrome.exe`) because `--user-data-dir` could not be verified.
   *  Prevents forced `/F /T` termination from killing an unrelated Chrome tree
   *  on PID reuse. */
  readonly requireProfileMatch?: boolean;
}

/**
 * True when `commandLine` reads as the Chrome `browxai chrome start` launches:
 * a Chrome executable, and a `--user-data-dir=` flag when arguments are
 * present. With `profileDir`, that flag must name exactly that directory. On
 * Windows, bare `chrome.exe` from the `tasklist` fallback has no arguments and
 * is accepted only unless `opts.requireProfileMatch` is set (forced escalation
 * always requires verified `--user-data-dir=` when `profileDir` is known).
 */
export function looksLikeChrome(
  commandLine: string,
  platform: NodeJS.Platform = process.platform,
  profileDir?: string,
  opts: ChromeMatchOptions = {},
): boolean {
  if (platform === "win32") {
    const trimmed = commandLine.trim();
    if (!WIN32_CHROME_EXECUTABLE.test(trimmed)) return false;
    if (WIN32_BARE_CHROME_IMAGE.test(trimmed)) {
      if (profileDir !== undefined && opts.requireProfileMatch) return false;
      return true;
    }
    if (profileDir !== undefined) return hasUserDataDir(trimmed, profileDir, "win32");
    return trimmed.toLowerCase().includes("--user-data-dir=");
  }
  if (!CHROME_EXECUTABLE.test(commandLine)) return false;
  if (profileDir !== undefined) return hasUserDataDir(commandLine, profileDir, platform);
  return commandLine.includes("--user-data-dir=");
}

/**
 * True when `commandLine` is verified tightly enough to allow forced kill
 * escalation (`taskkill /F /T` on Windows, `SIGKILL` on POSIX). On Windows,
 * when `profileDir` is known, refuses bare `chrome.exe` from `tasklist.exe`
 * fallback where `--user-data-dir` could not be checked.
 */
export function canForceKillChrome(
  commandLine: string,
  platform: NodeJS.Platform = process.platform,
  profileDir?: string,
): boolean {
  return looksLikeChrome(commandLine, platform, profileDir, { requireProfileMatch: true });
}
