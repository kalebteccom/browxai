import { describe, expect, it, vi } from "vitest";
import {
  canForceKillChrome,
  hasUserDataDir,
  looksLikeChrome,
  processCommandLine,
  taskkillPid,
  win32CommandLineQuery,
} from "./chrome-process.js";

describe("looksLikeChrome", () => {
  it.each([
    ["linux", "/opt/google/chrome/chrome --remote-debugging-port=9222 --user-data-dir=/w/profile"],
    [
      "darwin",
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=9222 --user-data-dir=/Users/a/.browxai/profile",
    ],
    ["linux", "/usr/bin/chromium --user-data-dir=/w/profile"],
    ["win32", "chrome.exe"],
  ] as const)("accepts Chrome on %s: %s", (platform, cmd) => {
    expect(looksLikeChrome(cmd, platform)).toBe(true);
  });

  it.each([
    ["linux", "/usr/bin/vim /tmp/chrome --user-data-dir=/x"],
    ["linux", "/usr/bin/python3 -m http.server"],
    ["linux", "/opt/google/chrome/chrome --type=renderer"],
    ["darwin", "/bin/zsh -l"],
    ["win32", "notepad.exe"],
  ] as const)("refuses on %s: %s", (platform, cmd) => {
    expect(looksLikeChrome(cmd, platform)).toBe(false);
  });
});

describe("hasUserDataDir", () => {
  it("matches the exact directory as its own argument", () => {
    expect(hasUserDataDir("chrome --user-data-dir=/w/profile --no-first-run", "/w/profile")).toBe(
      true,
    );
    expect(hasUserDataDir("chrome --user-data-dir=/w/profile", "/w/profile")).toBe(true);
    expect(hasUserDataDir("chrome --user-data-dir=/w/my profile --x", "/w/my profile")).toBe(true);
  });

  it("refuses a longer directory, a different one and another flag's value", () => {
    expect(hasUserDataDir("chrome --user-data-dir=/w/profile-other", "/w/profile")).toBe(false);
    expect(hasUserDataDir("chrome --user-data-dir=/w/profile/sub", "/w/profile")).toBe(false);
    expect(hasUserDataDir("chrome --user-data-dir=/x", "/w/profile")).toBe(false);
    expect(hasUserDataDir("chrome --x--user-data-dir=/w/profile", "/w/profile")).toBe(false);
  });

  it("finds a later match after an earlier near-miss", () => {
    const line = "chrome --user-data-dir=/w/profile-x --user-data-dir=/w/profile";
    expect(hasUserDataDir(line, "/w/profile")).toBe(true);
  });
});

describe("looksLikeChrome with a profile directory", () => {
  it("requires that directory on platforms that report arguments", () => {
    const cmd = "/opt/google/chrome/chrome --user-data-dir=/w/profile";
    expect(looksLikeChrome(cmd, "linux", "/w/profile")).toBe(true);
    expect(looksLikeChrome(cmd, "linux", "/w/profiles/work")).toBe(false);
    expect(looksLikeChrome("/opt/google/chrome/chrome", "linux", "/w/profile")).toBe(false);
  });

  it("does not check the flag on Windows for bare tasklist image name, but verifies --user-data-dir on full CIM command lines", () => {
    expect(looksLikeChrome("chrome.exe", "win32", "C:\\w\\profile")).toBe(true);
    const full =
      '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --remote-debugging-port=9222 --user-data-dir="C:\\Users\\First Last\\.browxai\\profile"';
    expect(looksLikeChrome(full, "win32", "C:\\Users\\First Last\\.browxai\\profile")).toBe(true);
    expect(looksLikeChrome(full, "win32", "c:\\users\\first last\\.browxai\\profile")).toBe(true);
    expect(looksLikeChrome(full, "win32", "C:\\Users\\Personal\\Chrome")).toBe(false);
    expect(
      looksLikeChrome(
        'C:\\Windows\\System32\\notepad.exe "C:\\Program Files\\chrome.exe" --user-data-dir=C:\\w\\profile',
        "win32",
        "C:\\w\\profile",
      ),
    ).toBe(false);

    // Forced kill escalation refuses bare tasklist image name when profileDir is known.
    expect(canForceKillChrome("chrome.exe", "win32", "C:\\w\\profile")).toBe(false);
    expect(canForceKillChrome("chromium.exe", "win32", "C:\\w\\profile")).toBe(false);
    expect(canForceKillChrome(full, "win32", "C:\\Users\\First Last\\.browxai\\profile")).toBe(
      true,
    );
    expect(canForceKillChrome(full, "win32", "C:\\Users\\Other\\profile")).toBe(false);
  });

  it("matches quoted and unquoted Windows --user-data-dir flags case-insensitively", () => {
    expect(
      hasUserDataDir(
        'chrome.exe "--user-data-dir=C:\\Users\\First Last\\profile" --no-first-run',
        "c:\\users\\first last\\profile",
        "win32",
      ),
    ).toBe(true);
    expect(
      hasUserDataDir(
        'chrome.exe --user-data-dir="C:\\Users\\First Last\\profile-other"',
        "C:\\Users\\First Last\\profile",
        "win32",
      ),
    ).toBe(false);
  });
});

describe("processCommandLine", () => {
  it("reads this process's own command line", () => {
    expect(processCommandLine(process.pid)).toBeTruthy();
  });

  it("returns undefined for a PID that is not a positive integer", () => {
    expect(processCommandLine(0)).toBeUndefined();
    expect(processCommandLine(-1)).toBeUndefined();
    expect(processCommandLine(Number.NaN)).toBeUndefined();
  });

  it("queries Win32_Process via absolute System32 powershell.exe on win32 and falls back to absolute tasklist.exe", () => {
    const calls: Array<{ file: string; args: readonly string[]; windowsHide?: boolean }> = [];
    const cimLine =
      '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir=C:\\w\\profile';
    const got = processCommandLine(4242, "win32", {
      env: { SystemRoot: "D:\\Windows" },
      execFileSync: (file, args, opts) => {
        calls.push({ file, args, windowsHide: opts.windowsHide });
        return `${cimLine}\r\n`;
      },
    });
    expect(got).toBe(cimLine);
    expect(calls).toEqual([
      {
        file: "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        args: [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; (Get-CimInstance Win32_Process -Filter "ProcessId=4242").CommandLine',
        ],
        windowsHide: true,
      },
    ]);

    const fallbackCalls: string[] = [];
    const fallback = processCommandLine(4242, "win32", {
      env: { SystemRoot: "C:\\Windows" },
      execFileSync: (file) => {
        fallbackCalls.push(file);
        if (file.endsWith("powershell.exe")) throw new Error("CIM unavailable");
        return '"chrome.exe","4242","Console","1","123,456 K"\r\n';
      },
    });
    expect(fallback).toBe("chrome.exe");
    expect(fallbackCalls).toEqual([
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      "C:\\Windows\\System32\\tasklist.exe",
    ]);
  });
});

describe("win32CommandLineQuery", () => {
  it("sets UTF-8 output before the CIM query so non-ASCII paths survive", () => {
    const query = win32CommandLineQuery(4242);
    expect(query.startsWith("[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;")).toBe(
      true,
    );
    expect(query).toContain('Win32_Process -Filter "ProcessId=4242"');
  });

  it("passes a UTF-8 command line with a non-ASCII profile through unchanged", () => {
    const line =
      '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir="C:\\Users\\José Müller\\.browxai\\profile"';
    const got = processCommandLine(4242, "win32", {
      env: {},
      execFileSync: () => `${line}\r\n`,
    });
    expect(got).toBe(line);
    expect(canForceKillChrome(got!, "win32", "C:\\Users\\José Müller\\.browxai\\profile")).toBe(
      true,
    );
  });
});

describe("taskkillPid", () => {
  it("invokes absolute System32 taskkill.exe with graceful or forced flags and windowsHide", () => {
    const execFileSync = vi.fn();
    expect(taskkillPid(4242, false, { env: { SystemRoot: "D:\\Windows" }, execFileSync })).toBe(
      true,
    );
    expect(execFileSync).toHaveBeenCalledWith(
      "D:\\Windows\\System32\\taskkill.exe",
      ["/PID", "4242"],
      { stdio: "ignore", timeout: 5000, windowsHide: true },
    );

    execFileSync.mockClear();
    expect(taskkillPid(4242, true, { env: {}, execFileSync })).toBe(true);
    expect(execFileSync).toHaveBeenCalledWith(
      "C:\\Windows\\System32\\taskkill.exe",
      ["/F", "/T", "/PID", "4242"],
      { stdio: "ignore", timeout: 5000, windowsHide: true },
    );
  });
});
