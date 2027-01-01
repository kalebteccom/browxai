import { describe, expect, it, vi } from "vitest";
import {
  buildSafeCmdShimSpawn,
  expandTilde,
  findOnWin32Path,
  foldAsciiCase,
  getEnvValue,
  isSameOrWithinPath,
  prependEnvPath,
  renameSyncWithRetry,
  resolveWindowsPowerShellPath,
  resolveWindowsSystemRoot,
  rmSyncWithRetry,
  unwrapNpmCmdShim,
  windowsSystemToolPath,
} from "./win32-fs.js";

function errno(code: string): NodeJS.ErrnoException {
  const err = new Error(`mock ${code}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe("renameSyncWithRetry", () => {
  it("retries transient EPERM/EBUSY/EACCES on win32 with bounded backoff", () => {
    const errors = [errno("EPERM"), errno("EBUSY"), errno("EACCES")];
    const delays: number[] = [];
    let calls = 0;
    renameSyncWithRetry("a.tmp", "a.json", {
      platform: "win32",
      rename: () => {
        const next = errors[calls++];
        if (next) throw next;
      },
      sleepSync: (ms) => delays.push(ms),
      baseDelayMs: 10,
    });
    expect(calls).toBe(4);
    expect(delays).toEqual([10, 20, 30]);
  });

  it("rethrows immediately on non-transient errors on win32", () => {
    const delays: number[] = [];
    let calls = 0;
    expect(() =>
      renameSyncWithRetry("a.tmp", "a.json", {
        platform: "win32",
        rename: () => {
          calls++;
          throw errno("ENOENT");
        },
        sleepSync: (ms) => delays.push(ms),
      }),
    ).toThrow(/ENOENT/);
    expect(calls).toBe(1);
    expect(delays).toEqual([]);
  });

  it("rethrows once maxAttempts are exhausted on win32", () => {
    let calls = 0;
    const delays: number[] = [];
    expect(() =>
      renameSyncWithRetry("a.tmp", "a.json", {
        platform: "win32",
        maxAttempts: 3,
        baseDelayMs: 5,
        rename: () => {
          calls++;
          throw errno("EBUSY");
        },
        sleepSync: (ms) => delays.push(ms),
      }),
    ).toThrow(/EBUSY/);
    expect(calls).toBe(3);
    expect(delays).toEqual([5, 10]);
  });

  it("normalizes NaN/non-positive maxAttempts so win32 rename attempts at least once", () => {
    let nanCalls = 0;
    renameSyncWithRetry("a.tmp", "a.json", {
      platform: "win32",
      maxAttempts: Number.NaN,
      baseDelayMs: Number.NaN,
      rename: () => {
        nanCalls++;
      },
    });
    expect(nanCalls).toBe(1);

    let zeroCalls = 0;
    expect(() =>
      renameSyncWithRetry("a.tmp", "a.json", {
        platform: "win32",
        maxAttempts: 0,
        rename: () => {
          zeroCalls++;
          throw errno("EBUSY");
        },
      }),
    ).toThrow(/EBUSY/);
    expect(zeroCalls).toBe(1);
  });

  it("does not retry on POSIX platforms", () => {
    let calls = 0;
    const sleepSync = vi.fn();
    expect(() =>
      renameSyncWithRetry("a.tmp", "a.json", {
        platform: "linux",
        rename: () => {
          calls++;
          throw errno("EPERM");
        },
        sleepSync,
      }),
    ).toThrow(/EPERM/);
    expect(calls).toBe(1);
    expect(sleepSync).not.toHaveBeenCalled();
  });
});

describe("rmSyncWithRetry", () => {
  it("passes maxRetries and retryDelay on win32", () => {
    const rm = vi.fn();
    rmSyncWithRetry("C:\\tmp\\dir", { platform: "win32", rm: rm as never });
    expect(rm).toHaveBeenCalledWith("C:\\tmp\\dir", {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  });

  it("omits retry options on POSIX platforms", () => {
    const rm = vi.fn();
    rmSyncWithRetry("/tmp/dir", { platform: "darwin", rm: rm as never });
    expect(rm).toHaveBeenCalledWith("/tmp/dir", { recursive: true, force: true });
  });
});

describe("getEnvValue and prependEnvPath", () => {
  it("resolves env keys case-insensitively on win32 and strictly on POSIX", () => {
    const env = { Path: "C:\\Windows\\System32", ProgramFiles: "C:\\Program Files" };
    expect(getEnvValue(env, "PATH", "win32")).toBe("C:\\Windows\\System32");
    expect(getEnvValue(env, "PROGRAMFILES", "win32")).toBe("C:\\Program Files");
    expect(getEnvValue(env, "PATH", "linux")).toBeUndefined();
    expect(getEnvValue(env, "Path", "linux")).toBe("C:\\Windows\\System32");
  });

  it("updates existing Path in place with ; on win32 without duplicating PATH", () => {
    const updated = prependEnvPath({ Path: "C:\\Windows", OTHER: "1" }, "C:\\node", "win32");
    expect(updated).toEqual({ Path: "C:\\node;C:\\Windows", OTHER: "1" });
    expect("PATH" in updated).toBe(false);
  });

  it("prepends PATH with : on POSIX", () => {
    const updated = prependEnvPath({ PATH: "/usr/bin" }, "/opt/bin", "linux");
    expect(updated).toEqual({ PATH: "/opt/bin:/usr/bin" });
  });
});

describe("expandTilde", () => {
  it("expands ~\\sub only on win32 and leaves ~\\ untouched on POSIX", () => {
    expect(expandTilde("~", "C:\\Users\\demo", "win32")).toBe("C:\\Users\\demo");
    expect(expandTilde("~/profile", "C:\\Users\\demo", "win32")).toBe("C:\\Users\\demo/profile");
    expect(expandTilde("~\\profile", "C:\\Users\\demo", "win32")).toBe("C:\\Users\\demo\\profile");
    expect(expandTilde("~", "/home/u", "linux")).toBe("/home/u");
    expect(expandTilde("~/profile", "/home/u", "linux")).toBe("/home/u/profile");
    expect(expandTilde("~\\profile", "/home/u", "linux")).toBe("~\\profile");
    expect(expandTilde("~\\profile", "/Users/u", "darwin")).toBe("~\\profile");
    expect(expandTilde("~other/profile", "/home/u", "linux")).toBe("~other/profile");
  });
});

describe("isSameOrWithinPath and foldAsciiCase", () => {
  it("handles ASCII case-folding, root trailing backslashes, and sibling prefixes on win32", () => {
    expect(isSameOrWithinPath("C:\\WS\\sub\\a.txt", "c:\\ws", "win32")).toBe(true);
    expect(isSameOrWithinPath("C:\\WS", "c:\\ws", "win32")).toBe(true);
    expect(isSameOrWithinPath("C:\\file.txt", "C:\\", "win32")).toBe(true);
    expect(isSameOrWithinPath("C:\\ws-other\\a.txt", "C:\\ws", "win32")).toBe(false);
    expect(isSameOrWithinPath("D:\\file.txt", "C:\\", "win32")).toBe(false);
    // Avoids U+212A (Kelvin sign) -> "k" and U+0130 length-expanding Unicode drift.
    expect(foldAsciiCase("C:\\WS\\\u212A\\\u0130")).toBe("c:\\ws\\\u212A\\\u0130");
    expect(isSameOrWithinPath("C:\\ws\\\u212A\\a.txt", "C:\\ws\\k", "win32")).toBe(false);
  });

  it("stays strictly exact on both linux and darwin", () => {
    expect(isSameOrWithinPath("/tmp/WS/a.txt", "/tmp/ws", "linux")).toBe(false);
    expect(isSameOrWithinPath("/tmp/ws/a.txt", "/tmp/ws", "linux")).toBe(true);
    expect(isSameOrWithinPath("/tmp/WS/a.txt", "/tmp/ws", "darwin")).toBe(false);
    expect(isSameOrWithinPath("/tmp/ws/a.txt", "/tmp/ws", "darwin")).toBe(true);
  });
});

describe("resolveWindowsSystemRoot and windowsSystemToolPath", () => {
  it("uses validated SystemRoot / SYSTEMROOT and builds absolute System32 paths", () => {
    expect(resolveWindowsSystemRoot({ SystemRoot: "D:\\Windows\\" })).toBe("D:\\Windows");
    expect(resolveWindowsSystemRoot({ SYSTEMROOT: "C:\\WINNT" })).toBe("C:\\WINNT");
    expect(windowsSystemToolPath("clip.exe", { SystemRoot: "D:\\Windows" })).toBe(
      "D:\\Windows\\System32\\clip.exe",
    );
    expect(windowsSystemToolPath("taskkill.exe", {})).toBe("C:\\Windows\\System32\\taskkill.exe");
    expect(windowsSystemToolPath("WindowsPowerShell\\v1.0\\powershell.exe", {})).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
  });

  it("falls back to C:\\Windows for invalid, UNC, traversal, or control-char SystemRoot values", () => {
    for (const bad of [
      "\\\\attacker\\share",
      "C:\\Windows\\..\\evil",
      'C:\\Windows"&calc',
      "C:\\Win\x00dow",
      "C:\\Win<bad>",
      "relative\\Windows",
    ]) {
      expect(resolveWindowsSystemRoot({ SystemRoot: bad }), bad).toBe("C:\\Windows");
    }
  });

  it("reads WINDIR when SystemRoot is unset and rejects dot segments", () => {
    expect(resolveWindowsSystemRoot({ WINDIR: "E:\\Windows\\" })).toBe("E:\\Windows");
    expect(resolveWindowsSystemRoot({ windir: "E:/Windows" })).toBe("E:\\Windows");
    expect(resolveWindowsSystemRoot({ SystemRoot: "D:\\WinOS", WINDIR: "E:\\Other" })).toBe(
      "D:\\WinOS",
    );
    expect(resolveWindowsSystemRoot({ SystemRoot: "D:\\WinOS\\." })).toBe("C:\\Windows");
    expect(resolveWindowsSystemRoot({ SystemRoot: "C:\\" })).toBe("C:\\Windows");
    expect(resolveWindowsSystemRoot({})).toBe("C:\\Windows");
  });

  it("rejects deeply nested/crafted SystemRoot values quickly without ReDoS", () => {
    const start = Date.now();
    const evil = `C:\\${"a\\".repeat(40)}<bad>`;
    expect(resolveWindowsSystemRoot({ SystemRoot: evil })).toBe("C:\\Windows");
    expect(Date.now() - start).toBeLessThan(100);
  });

  it("refuses a System32-relative path that could leave System32", () => {
    for (const bad of [
      "..\\evil.exe",
      "sub\\..\\..\\evil.exe",
      "C:\\evil.exe",
      "/evil.exe",
      "a/b.exe",
      "",
    ]) {
      expect(() => windowsSystemToolPath(bad, {}), bad).toThrow(/System32-relative/);
    }
  });

  it("resolves PowerShell through the same System32 resolver", () => {
    expect(resolveWindowsPowerShellPath({ SystemRoot: "D:\\WinOS" })).toBe(
      "D:\\WinOS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(resolveWindowsPowerShellPath({ SystemRoot: "\\\\attacker\\share" })).toBe(
      windowsSystemToolPath("WindowsPowerShell\\v1.0\\powershell.exe", {}),
    );
  });
});

describe("buildSafeCmdShimSpawn and findOnWin32Path", () => {
  it("wraps safe .cmd shims via validated %SystemRoot%\\System32\\cmd.exe", () => {
    const spec = buildSafeCmdShimSpawn(
      "C:\\Program Files\\nodejs\\pnpm.cmd",
      ["add", "--ignore-scripts", "--", "@browxai/plugin-figma"],
      { SystemRoot: "D:\\Windows" },
    );
    expect(spec).toEqual({
      command: "D:\\Windows\\System32\\cmd.exe",
      args: [
        "/d",
        "/s",
        "/c",
        '""C:\\Program Files\\nodejs\\pnpm.cmd" add --ignore-scripts -- @browxai/plugin-figma"',
      ],
      windowsVerbatimArguments: true,
    });
  });

  it("quotes cmd tokens containing commas, semicolons, or equals signs", () => {
    const spec = buildSafeCmdShimSpawn("C:\\tools\\pm.cmd", ["a,b", "c;d", "k=v", "plain"], {
      SystemRoot: "C:\\Windows",
    });
    expect(spec.args).toEqual(["/d", "/s", "/c", '"C:\\tools\\pm.cmd "a,b" "c;d" "k=v" plain"']);
  });

  it("refuses cmd.exe metacharacters, parentheses, control chars, and trailing backslash without echoing values", () => {
    const secret = "JBSWY3DPEHPK3PXP";
    for (const [bad, expectedClass] of [
      [`${secret}&calc.exe`, "shell metacharacter"],
      [`${secret}|whoami`, "shell metacharacter"],
      [`${secret}>out`, "shell metacharacter"],
      [`%${secret}%`, "shell metacharacter"],
      [`${secret}(1)`, "shell metacharacter"],
      [`${secret})`, "shell metacharacter"],
      [`${secret}"x`, "shell metacharacter"],
      [`${secret}^b`, "shell metacharacter"],
      [`${secret}\nb`, "control character"],
      [`${secret}\\`, "trailing backslash"],
    ] as const) {
      let thrown: Error | undefined;
      try {
        buildSafeCmdShimSpawn("C:\\tools\\pm.cmd", ["ok", bad]);
      } catch (err) {
        thrown = err as Error;
      }
      expect(thrown, bad).toBeInstanceOf(Error);
      expect(thrown!.message, bad).toContain(expectedClass);
      expect(thrown!.message, bad).toContain("argument #1");
      expect(thrown!.message, bad).not.toContain(secret);
    }
    expect(() => buildSafeCmdShimSpawn("C:\\tools\\pm&bad.cmd", ["install"])).toThrow(
      /unsafe Windows command shim path \(shell metacharacter\)/,
    );
    expect(() => buildSafeCmdShimSpawn("C:\\tools\\pm.cmd\\", ["install"])).toThrow(
      /unsafe Windows command shim path \(trailing backslash\)/,
    );
    expect(() => buildSafeCmdShimSpawn("C:\\tools\\pm(1).cmd", ["install"])).toThrow(
      /unsafe Windows command shim path \(shell metacharacter\)/,
    );
  });

  it("unwraps npm .cmd shims directly to node.exe + script without cmd.exe", () => {
    const shimText =
      '@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@bitwarden\\cli\\build\\bw.js" %*\r\n';
    const existing = new Set(["C:\\npm\\node_modules\\@bitwarden\\cli\\build\\bw.js"]);
    expect(
      unwrapNpmCmdShim("C:\\npm\\bw.cmd", ["get", "totp", "--", "acme"], {
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        exists: (p) => existing.has(p),
        readFile: () => shimText,
      }),
    ).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\npm\\node_modules\\@bitwarden\\cli\\build\\bw.js", "get", "totp", "--", "acme"],
    });
  });

  it("refuses oversized npm .cmd shims over MAX_SHIM_BYTES", () => {
    expect(
      unwrapNpmCmdShim("C:\\npm\\big.cmd", [], {
        exists: () => true,
        readFile: () => " ".repeat(16 * 1024 + 1) + '"%_prog%" "%dp0%\\a.js" %*',
      }),
    ).toBeUndefined();
  });

  it("searches drive-rooted absolute Windows PATH entries only, skipping relative and UNC entries", () => {
    const probed: string[] = [];
    const existing = new Set([
      "bw.exe",
      "relative\\bw.exe",
      "bin\\bw.exe",
      "\\\\attacker\\share\\bw.exe",
      "C:\\tools\\bw.cmd",
      "C:\\bin\\pnpm.exe",
    ]);
    expect(
      findOnWin32Path(
        "bw",
        [".exe", ".cmd"],
        { Path: '.;relative;bin;C:rel;\\\\attacker\\share;"C:\\missing";C:\\tools' },
        (p) => {
          probed.push(p);
          return existing.has(p);
        },
      ),
    ).toBe("C:\\tools\\bw.cmd");
    expect(probed).toEqual([
      "C:\\missing\\bw.exe",
      "C:\\missing\\bw.cmd",
      "C:\\tools\\bw.exe",
      "C:\\tools\\bw.cmd",
    ]);
    expect(
      findOnWin32Path("pnpm", [".exe", ".cmd"], { Path: "C:\\bin" }, (p) => existing.has(p)),
    ).toBe("C:\\bin\\pnpm.exe");
  });
});
