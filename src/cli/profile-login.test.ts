import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { describe, expect, it } from "vitest";
import { safeText, safeUrlText } from "./profile-login-lock.js";
import {
  assertNoForbiddenLoginFlags,
  buildManualLoginArgs,
  findManualLoginChrome,
  FORBIDDEN_MANUAL_LOGIN_FLAGS,
  formatLockRefusalMessage,
  formatManualLoginStartMessage,
  inspectProfileLock,
  manualLoginChromeCandidates,
  parseManualLoginUrl,
  runManualLogin,
  type ManualLoginChild,
  type SignalTarget,
} from "./profile-login.js";
import { PROFILE_USAGE, runProfile } from "./profile.js";

function errno(code: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(code);
  err.code = code;
  return err;
}

class FakeChild extends EventEmitter implements ManualLoginChild {
  readonly pid: number | undefined;
  readonly kills: Array<NodeJS.Signals | number | undefined> = [];

  constructor(pid: number | null = 4242) {
    super();
    this.pid = pid === null ? undefined : pid;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.kills.push(signal);
    return true;
  }
}

class FakeSignals implements SignalTarget {
  private readonly handlers = new Map<"SIGINT" | "SIGTERM", Set<() => void>>();

  on(event: "SIGINT" | "SIGTERM", listener: () => void): this {
    const set = this.handlers.get(event) ?? new Set<() => void>();
    set.add(listener);
    this.handlers.set(event, set);
    return this;
  }

  off(event: "SIGINT" | "SIGTERM", listener: () => void): this {
    this.handlers.get(event)?.delete(listener);
    return this;
  }

  emit(event: "SIGINT" | "SIGTERM"): void {
    for (const listener of [...(this.handlers.get(event) ?? [])]) listener();
  }

  listenerCount(event: "SIGINT" | "SIGTERM"): number {
    return this.handlers.get(event)?.size ?? 0;
  }
}

function fakePosixWorkspace(root: string, onSub?: (name: string) => void) {
  return {
    root,
    sub: (name: string) => {
      onSub?.(name);
      return posix.join(root, name);
    },
    defaultProfile: () => posix.join(root, "profile"),
  };
}

function fakeWin32Workspace(root: string) {
  return {
    root,
    sub: (name: string) => win32.join(root, name),
    defaultProfile: () => win32.join(root, "profile"),
  };
}

describe("assertNoForbiddenLoginFlags", () => {
  it("accepts clean flags and ignores forbidden text after --", () => {
    expect(() =>
      assertNoForbiddenLoginFlags([
        "--user-data-dir=/ws/profiles/work",
        "--no-first-run",
        "--no-default-browser-check",
        "--",
        "https://example.com/?arg=--remote-debugging-port=9222",
      ]),
    ).not.toThrow();
  });

  it("rejects every forbidden flag, single-dash, slash, prefix, and case variants", () => {
    for (const flag of FORBIDDEN_MANUAL_LOGIN_FLAGS) {
      expect(() => assertNoForbiddenLoginFlags([flag]), flag).toThrow(/forbidden/);
      expect(() => assertNoForbiddenLoginFlags([`${flag}=1`]), `${flag}=1`).toThrow(/forbidden/);
    }
    const extra = [
      "--REMOTE-DEBUGGING-PORT=0",
      "--remote-debugging-future=1",
      "-enable-automation",
      "-remote-debugging-port=9222",
      "/use-mock-keychain",
      "--password-store=basic",
      "--remote-allow-origins=*",
      "--disable-site-isolation-trials",
    ];
    for (const flag of extra) {
      expect(() => assertNoForbiddenLoginFlags([flag]), flag).toThrow(/forbidden/);
    }
  });
});

describe("parseManualLoginUrl", () => {
  it("accepts plain http and https URLs including @ outside authority", () => {
    expect(parseManualLoginUrl("https://accounts.google.com/signin")).toBe(
      "https://accounts.google.com/signin",
    );
    expect(parseManualLoginUrl("http://localhost:3000/login")).toBe("http://localhost:3000/login");
    expect(parseManualLoginUrl("https://example.com/@user")).toBe("https://example.com/@user");
    expect(parseManualLoginUrl("https://example.com/?email=a@b.com")).toBe(
      "https://example.com/?email=a@b.com",
    );
  });

  it("rejects non-http(s) schemes, bad authority, credentials, flags, whitespace, and controls", () => {
    const rejected = [
      "",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "chrome://settings",
      "data:text/html,x",
      "about:blank",
      "https:example.com",
      "https:\\example.com",
      "https:///etc/passwd",
      "https://@example.com",
      "https://user:pass@x.com",
      "https://user@x.com",
      "https://:pass@x.com",
      "-flag",
      "--url=https://example.com",
      " https://example.com",
      "https://example.com ",
      "https://example.com/a\nb",
      "https://example.com/\r",
      "https://example.com/\u0000",
      "https://example.com/\u007f",
      "https://",
      "not-a-url",
    ];
    for (const raw of rejected) {
      expect(parseManualLoginUrl(raw), JSON.stringify(raw)).toBeUndefined();
    }
  });
});

describe("buildManualLoginArgs", () => {
  it("builds exact flags with -- separator before url and zero forbidden flags", () => {
    const args = buildManualLoginArgs({
      profileDir: "/ws/profiles/work",
      url: "https://accounts.google.com/signin",
      platform: "linux",
    });
    expect(args).toEqual([
      "--user-data-dir=/ws/profiles/work",
      "--no-first-run",
      "--no-default-browser-check",
      "--",
      "https://accounts.google.com/signin",
    ]);
    expect(() => assertNoForbiddenLoginFlags(args)).not.toThrow();
  });

  it("omits -- when url is omitted and rejects invalid profileDir or leaking credentials", () => {
    expect(buildManualLoginArgs({ profileDir: "/ws/profiles/work", platform: "darwin" })).toEqual([
      "--user-data-dir=/ws/profiles/work",
      "--no-first-run",
      "--no-default-browser-check",
    ]);
    expect(() => buildManualLoginArgs({ profileDir: "relative/dir", platform: "linux" })).toThrow();
    expect(() => buildManualLoginArgs({ profileDir: "-bad", platform: "linux" })).toThrow();
    expect(() => buildManualLoginArgs({ profileDir: "/ws/a\nb", platform: "linux" })).toThrow();
    expect(() =>
      buildManualLoginArgs({ profileDir: "\\\\attacker\\share\\prof", platform: "win32" }),
    ).toThrow();
    expect(() => buildManualLoginArgs({ profileDir: "\\prof", platform: "win32" })).toThrow();
    expect(() =>
      buildManualLoginArgs({ profileDir: "C:\\ws\\profiles\\work", platform: "win32" }),
    ).not.toThrow();
    let caught = "";
    try {
      buildManualLoginArgs({
        profileDir: "/ws/profiles/work",
        url: "https://alice:super-secret@example.com/login",
        platform: "linux",
      });
    } catch (err) {
      caught = err instanceof Error ? err.message : String(err);
    }
    expect(caught).toContain("invalid URL");
    expect(caught).not.toContain("super-secret");
  });
});

describe("manualLoginChromeCandidates / findManualLoginChrome", () => {
  it("uses target-platform separators, keeps Chrome first, and deduplicates case-insensitively on win32", () => {
    const mac = manualLoginChromeCandidates(
      "darwin",
      { BROWX_CHROME_PATH: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
      "/Users/demo",
    );
    expect(mac[0]).toBe("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    expect(mac.filter((p) => p === mac[0])).toHaveLength(1);
    expect(mac.every((p) => !p.includes("\\"))).toBe(true);
    expect(mac).toContain("/Applications/Chromium.app/Contents/MacOS/Chromium");
    expect(mac).toContain(
      "/Users/demo/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    );

    const linux = manualLoginChromeCandidates("linux", {}, "/home/demo");
    expect(linux.slice(0, 3)).toEqual([
      "/opt/google/chrome/chrome",
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
    ]);
    expect(linux).toContain("/usr/bin/chromium");
    expect(linux).toContain("/snap/bin/chromium");
    expect(linux).toContain("/usr/bin/brave-browser");
    expect(linux).toContain("/opt/brave.com/brave/brave-browser");

    const win = manualLoginChromeCandidates(
      "win32",
      {
        BROWX_CHROME_PATH: "c:\\program files\\google\\chrome\\application\\chrome.exe",
        LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local",
        PROGRAMFILES: "C:\\Program Files",
        "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
      },
      "C:\\Users\\demo",
    );
    expect(
      win.filter(
        (p) => p.toLowerCase() === "c:\\program files\\google\\chrome\\application\\chrome.exe",
      ),
    ).toHaveLength(1);
    expect(win.indexOf("C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe")).toBeLessThan(
      win.indexOf("C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe"),
    );
  });

  it("honors BROWX_CHROME_PATH, fails closed, and rejects UNC / drive-relative paths on win32", () => {
    expect(
      findManualLoginChrome({
        platform: "linux",
        env: { BROWX_CHROME_PATH: "/custom/browser" },
        statSync: (p) => ({ isFile: () => p === "/custom/browser" }),
        accessSync: () => undefined,
      }),
    ).toEqual({ ok: true, path: "/custom/browser" });

    for (const badEnv of [
      { platform: "linux" as const, env: { BROWX_CHROME_PATH: "bin/chrome" } },
      { platform: "linux" as const, env: { BROWX_CHROME_PATH: "/missing/chrome" } },
      { platform: "linux" as const, env: { BROWX_CHROME_PATH: "/noexec/chrome" } },
      {
        platform: "win32" as const,
        env: { BROWX_CHROME_PATH: "C:\\Custom\\browser.bat", PROGRAMFILES: "C:\\Program Files" },
      },
      {
        platform: "win32" as const,
        env: {
          BROWX_CHROME_PATH: "\\\\attacker\\share\\chrome.exe",
          PROGRAMFILES: "C:\\Program Files",
        },
      },
      {
        platform: "win32" as const,
        env: { BROWX_CHROME_PATH: "\\chrome.exe", PROGRAMFILES: "C:\\Program Files" },
      },
    ]) {
      const res = findManualLoginChrome({
        ...badEnv,
        statSync: (p) => {
          if (p === "/missing/chrome") throw errno("ENOENT");
          return { isFile: () => true };
        },
        accessSync: (p) => {
          if (p === "/noexec/chrome") throw errno("EACCES");
        },
      });
      expect(res.ok, JSON.stringify(badEnv)).toBe(false);
    }

    const winMissing = findManualLoginChrome({
      platform: "win32",
      env: {},
      statSync: () => ({ isFile: () => false }),
      accessSync: () => undefined,
    });
    expect(winMissing.ok).toBe(false);
    if (!winMissing.ok) {
      expect(winMissing.reason).toContain("Microsoft Edge");
      expect(winMissing.reason).not.toContain("Chromium");
    }
  });

  it("checks executable bit on POSIX, .exe on win32, and skips directories", () => {
    expect(
      findManualLoginChrome({
        platform: "linux",
        env: {},
        statSync: () => ({ isFile: () => false }),
        accessSync: () => undefined,
      }).ok,
    ).toBe(false);

    expect(
      findManualLoginChrome({
        platform: "linux",
        env: {},
        statSync: (p) => ({
          isFile: () => p === "/opt/google/chrome/chrome" || p === "/usr/bin/chromium",
        }),
        accessSync: (p) => {
          if (p === "/opt/google/chrome/chrome") throw errno("EACCES");
        },
      }),
    ).toEqual({ ok: true, path: "/usr/bin/chromium" });

    expect(
      findManualLoginChrome({
        platform: "win32",
        env: { PROGRAMFILES: "C:\\Program Files" },
        statSync: (p) => ({
          isFile: () =>
            p === "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
        }),
        accessSync: () => {
          throw errno("EACCES");
        },
      }),
    ).toEqual({
      ok: true,
      path: "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    });
  });
});

describe("inspectProfileLock / formatLockRefusalMessage", () => {
  it("handles live, stale, foreign-host, out-of-range PID, and unreadable POSIX SingletonLock", () => {
    const host = hostname();
    const base = { platform: "linux" as const, host, existsSync: () => false };

    expect(
      inspectProfileLock("/ws/profiles/live", "/ws", {
        ...base,
        lstatSync: () => ({ isSymbolicLink: () => true }),
        readlinkSync: () => `${host}-1234`,
        pidAlive: (pid) => pid === 1234,
      }),
    ).toEqual({ locked: true, kind: "local", pid: 1234 });

    expect(
      inspectProfileLock("/ws/profiles/dead", "/ws", {
        ...base,
        lstatSync: () => ({ isSymbolicLink: () => true }),
        readlinkSync: () => `${host}-999999`,
        pidAlive: () => false,
      }),
    ).toEqual({ locked: false, stalePid: 999999 });

    expect(
      inspectProfileLock("/ws/profiles/foreign", "/ws", {
        ...base,
        lstatSync: () => ({ isSymbolicLink: () => true }),
        readlinkSync: () => "other-host-777",
      }),
    ).toEqual({ locked: true, kind: "foreign-host", host: "other-host", pid: 777 });

    expect(
      inspectProfileLock("/ws/profiles/huge", "/ws", {
        ...base,
        lstatSync: () => ({ isSymbolicLink: () => true }),
        readlinkSync: () => `${host}-4294967295`,
      }),
    ).toEqual({ locked: true, kind: "unreadable" });

    expect(
      inspectProfileLock("/ws/profiles/file", "/ws", {
        ...base,
        lstatSync: () => ({ isSymbolicLink: () => false }),
      }),
    ).toEqual({ locked: true, kind: "unreadable" });

    expect(
      inspectProfileLock("/ws/profiles/bad", "/ws", {
        ...base,
        lstatSync: () => ({ isSymbolicLink: () => true }),
        readlinkSync: () => "garbage",
      }),
    ).toEqual({ locked: true, kind: "unreadable" });

    if (process.platform !== "win32") {
      const tmp = mkdtempSync(join(tmpdir(), "browxai-login-lock-"));
      try {
        symlinkSync(`${host}-${process.pid}`, join(tmp, "SingletonLock"));
        expect(
          inspectProfileLock(tmp, join(tmp, "ws"), {
            platform: process.platform,
            existsSync: () => false,
          }),
        ).toEqual({ locked: true, kind: "local", pid: process.pid });
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });

  it("handles Windows ENOENT, busy codes, unexpected EISDIR fail-closed, and openable lockfile", () => {
    expect(
      inspectProfileLock("C:\\ws\\profiles\\work", "C:\\ws", {
        platform: "win32",
        openSync: () => {
          throw errno("ENOENT");
        },
        existsSync: () => false,
      }),
    ).toEqual({ locked: false });

    for (const code of ["EBUSY", "EPERM", "EACCES"]) {
      expect(
        inspectProfileLock("C:\\ws\\profiles\\work", "C:\\ws", {
          platform: "win32",
          openSync: () => {
            throw errno(code);
          },
          existsSync: () => false,
        }),
        code,
      ).toEqual({ locked: true, kind: "local" });
    }

    expect(
      inspectProfileLock("C:\\ws\\profiles\\work", "C:\\ws", {
        platform: "win32",
        openSync: () => {
          throw errno("EISDIR");
        },
        existsSync: () => false,
      }),
    ).toEqual({ locked: true, kind: "unreadable" });

    let closed = false;
    expect(
      inspectProfileLock("C:\\ws\\profiles\\work", "C:\\ws", {
        platform: "win32",
        openSync: () => 9,
        closeSync: () => {
          closed = true;
        },
        existsSync: () => false,
      }),
    ).toEqual({ locked: false });
    expect(closed).toBe(true);
  });

  it("prefers browxai-chrome record over SingletonLock when both exist", () => {
    const host = hostname();
    const files: Record<string, string> = {
      "/ws/chrome.pid": "5555\n",
      "/ws/chrome.profile": "/ws/profiles/work\n",
    };
    const common = {
      platform: "linux" as const,
      host,
      lstatSync: () => ({ isSymbolicLink: () => true }),
      readlinkSync: () => `${host}-5555`,
      pidAlive: () => true,
      existsSync: (p: string) => p in files,
      readFileSync: (p: string) => files[p] ?? "",
      chromeProbes: {
        alive: (pid: number) => pid === 5555,
        commandLine: () => "/usr/bin/google-chrome --user-data-dir=/ws/profiles/work",
        portAnswers: () => Promise.resolve(false),
      },
    };
    expect(inspectProfileLock("/ws/profiles/work", "/ws", common)).toEqual({
      locked: true,
      kind: "browxai-chrome",
      pid: 5555,
    });
    expect(inspectProfileLock("/ws/profiles/personal", "/ws", common)).toEqual({
      locked: true,
      kind: "local",
      pid: 5555,
    });
  });

  it("formats sentence-case refusal copy for every lock branch", () => {
    expect(
      formatLockRefusalMessage("work", "/ws/profiles/work", {
        locked: true,
        kind: "browxai-chrome",
        pid: 12,
      }),
    ).toMatch(/^Profile "work" .*browxai chrome stop/s);
    expect(
      formatLockRefusalMessage("work", "/ws/profiles/work", {
        locked: true,
        kind: "foreign-host",
        host: "other",
        pid: 34,
      }),
    ).toMatch(/^Profile "work" .*another host \("other", pid 34\)/s);
    expect(
      formatLockRefusalMessage("work", "/ws/profiles/work", { locked: true, kind: "unreadable" }),
    ).toMatch(/^Profile "work" .*unreadable lock entry/s);
    expect(
      formatLockRefusalMessage("work", "/ws/profiles/work", {
        locked: true,
        kind: "local",
        pid: 56,
      }),
    ).toMatch(/^Profile "work" .*pid 56/s);
    expect(
      formatLockRefusalMessage("work", "/ws/profiles/work", { locked: true, kind: "local" }),
    ).toMatch(/^Profile "work" .*another browser/s);
  });
});

describe("formatManualLoginStartMessage", () => {
  it("uses platform-specific quit shortcuts", () => {
    expect(formatManualLoginStartMessage("w", "/p", "/c", "darwin")).toContain("Cmd+Q");
    expect(formatManualLoginStartMessage("w", "/p", "/c", "linux")).toContain("Ctrl+Q");
    expect(formatManualLoginStartMessage("w", "C:\\p", "C:\\c.exe", "win32")).toContain(
      "Ctrl+Shift+Q",
    );
  });
});

describe("runProfile / runManualLogin", () => {
  it("validates CLI arguments and runs happy path through runProfile", async () => {
    for (const args of [
      [],
      ["--flag"],
      ["unknown"],
      ["login"],
      ["login", "work", "--force"],
      ["login", "work", "https://example.com", "extra"],
    ]) {
      const errs: string[] = [];
      const code = await runProfile(args, { stderr: (t) => errs.push(t) });
      expect(code, JSON.stringify(args)).toBe(2);
      expect(errs.join("")).toContain(PROFILE_USAGE);
    }

    const child = new FakeChild();
    const out: string[] = [];
    const p = runProfile(["login", "work", "https://example.com/"], {
      platform: "linux",
      workspace: fakePosixWorkspace("/ws"),
      findChrome: () => ({ ok: true, path: "/usr/bin/google-chrome" }),
      inspectLock: () => ({ locked: false }),
      spawn: () => child,
      signals: new FakeSignals(),
      stdout: (t) => out.push(t),
      stderr: () => undefined,
    });
    child.emit("close", 0, null);
    expect(await p).toBe(0);
    expect(out.join("")).toContain("closed cleanly");
  });

  it("redacts credentials in invalid-URL errors and does not touch workspace.sub on failure", async () => {
    const errs: string[] = [];
    const urlCode = await runManualLogin(
      { name: "work", url: "https://alice:top-secret-pw@example.com/" },
      { platform: "linux", stderr: (t) => errs.push(t) },
    );
    expect(urlCode).toBe(2);
    expect(errs.join("")).not.toContain("top-secret-pw");

    let subCalled = false;
    let spawned = false;
    const missingCode = await runManualLogin(
      { name: "work" },
      {
        platform: "linux",
        workspace: fakePosixWorkspace("/ws", () => {
          subCalled = true;
        }),
        findChrome: () => ({ ok: false, reason: "no browser found" }),
        spawn: () => {
          spawned = true;
          return new FakeChild();
        },
        stderr: () => undefined,
      },
    );
    expect(missingCode).toBe(1);
    expect(subCalled).toBe(false);
    expect(spawned).toBe(false);

    const lockedCode = await runManualLogin(
      { name: "work" },
      {
        platform: "linux",
        workspace: fakePosixWorkspace("/ws", () => {
          subCalled = true;
        }),
        findChrome: () => ({ ok: true, path: "/usr/bin/google-chrome" }),
        inspectLock: () => ({ locked: true, kind: "local", pid: 888 }),
        spawn: () => {
          spawned = true;
          return new FakeChild();
        },
        stderr: () => undefined,
      },
    );
    expect(lockedCode).toBe(1);
    expect(subCalled).toBe(false);
    expect(spawned).toBe(false);
  });

  it("handles sync spawn throw, undefined pid (no premature banner), and exit cases", async () => {
    const throwErrs: string[] = [];
    const throwCode = await runManualLogin(
      { name: "work" },
      {
        platform: "linux",
        workspace: fakePosixWorkspace("/ws"),
        findChrome: () => ({ ok: true, path: "/usr/bin/google-chrome" }),
        inspectLock: () => ({ locked: false }),
        spawn: () => {
          throw new Error("boom");
        },
        stderr: (t) => throwErrs.push(t),
      },
    );
    expect(throwCode).toBe(1);
    expect(throwErrs.join("")).toContain("No browser state was written");

    const noPidChild = new FakeChild(null);
    const noPidOut: string[] = [];
    const noPidErr: string[] = [];
    const pNoPid = runManualLogin(
      { name: "work" },
      {
        platform: "linux",
        workspace: fakePosixWorkspace("/ws"),
        findChrome: () => ({ ok: true, path: "/usr/bin/google-chrome" }),
        inspectLock: () => ({ locked: false }),
        spawn: () => noPidChild,
        signals: new FakeSignals(),
        stdout: (t) => noPidOut.push(t),
        stderr: (t) => noPidErr.push(t),
      },
    );
    noPidChild.emit("error", new Error("EACCES"));
    expect(await pNoPid).toBe(1);
    expect(noPidOut.join("")).toBe("");
    expect(noPidErr.join("")).toContain("No browser state was written");

    let lockN = 0;
    const postChild = new FakeChild();
    const pPost = runManualLogin(
      { name: "work" },
      {
        platform: "linux",
        workspace: fakePosixWorkspace("/ws"),
        findChrome: () => ({ ok: true, path: "/usr/bin/google-chrome" }),
        inspectLock: () =>
          ++lockN === 1 ? { locked: false } : { locked: true, kind: "local", pid: 99 },
        spawn: () => postChild,
        signals: new FakeSignals(),
        stdout: () => undefined,
        stderr: () => undefined,
      },
    );
    postChild.emit("close", 0, null);
    expect(await pPost).toBe(1);
  });

  it("forwards graceful close on first signal, unblocks on second signal, and supports win32 taskkill", async () => {
    const posixChild = new FakeChild();
    const posixSig = new FakeSignals();
    const posixErr: string[] = [];
    const pPosix = runManualLogin(
      { name: "work" },
      {
        platform: "linux",
        workspace: fakePosixWorkspace("/ws"),
        findChrome: () => ({ ok: true, path: "/usr/bin/google-chrome" }),
        inspectLock: () => ({ locked: false }),
        spawn: () => posixChild,
        signals: posixSig,
        stdout: () => undefined,
        stderr: (t) => posixErr.push(t),
      },
    );
    posixSig.emit("SIGINT");
    expect(posixChild.kills).toEqual(["SIGTERM"]);
    posixSig.emit("SIGINT");
    expect(await pPosix).toBe(1);
    expect(posixChild.kills).toEqual(["SIGTERM"]);
    expect(posixSig.listenerCount("SIGINT")).toBe(0);
    expect(posixSig.listenerCount("SIGTERM")).toBe(0);
    expect(posixErr.join("")).toContain("Stopped waiting");

    const winChild = new FakeChild(777);
    const winSig = new FakeSignals();
    const taskkillCalls: Array<[number, boolean]> = [];
    const pWin = runManualLogin(
      { name: "work" },
      {
        platform: "win32",
        workspace: fakeWin32Workspace("C:\\ws"),
        findChrome: () => ({
          ok: true,
          path: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        }),
        inspectLock: () => ({ locked: false }),
        spawn: () => winChild,
        taskkill: (pid, force) => {
          taskkillCalls.push([pid, force]);
          return true;
        },
        signals: winSig,
        stdout: () => undefined,
        stderr: () => undefined,
      },
    );
    winSig.emit("SIGTERM");
    expect(taskkillCalls).toEqual([[777, false]]);
    winChild.emit("close", null, "SIGTERM");
    expect(await pWin).toBe(1);
    expect(winSig.listenerCount("SIGINT")).toBe(0);
    expect(winSig.listenerCount("SIGTERM")).toBe(0);
  });

  it("redacts malformed URL credentials and escapes DEL/C1 controls across safeText, safeUrlText, and runProfile", async () => {
    const cred = (prefix: string, user: string, pass: string, rest: string): string =>
      [prefix, user, ":", pass, "@", rest].join("");
    for (const raw of [
      cred("https://", "alice", "secret", "example.com:99999/login"),
      cred("https://", "alice", "secret", "exa mple.com/login"),
      cred("https://", "alice", "secret", "example.com\u0000/login"),
      cred("https://", "alice", "secret", "[::1]:bad/login"),
      cred("https://", "alice", "secret", "example.com\u001b[31m"),
      cred("ftp://", "alice", "secret", "bad host/path"),
      cred("https://", "alice", "secret", "example.com/path?token=xyz#frag"),
      cred("https:///", "alice", "secret", "example.com:99999"),
      cred("https:/", "alice", "secret", "example.com:99999/login"),
      cred("https:/\\", "alice", "secret", "example.com:99999"),
      cred("https: //", "alice", "secret", "example.com:99999"),
      cred("https://", "alice", "sec\ret", "example.com:99999"),
      cred("https://", "alice", "sec/ret", "example.com:99999"),
      cred("https://", "alice", "sec?ret", "example.com"),
      cred("https://", "alice", "sec#ret", "example.com"),
      cred("https:", "alice", "secret", "example.com/"),
      cred("prefix https://", "alice", "secret", "example.com/"),
      "https://example.com:99999/?email=u@corp.com&token=TOPSECRET",
      cred("https://", "alice", "secret", "example.com:99999/?email=u@corp.com&token=TOPSECRET"),
      "https://example.com:99999/#tok=a@LEAKED",
      cred("javascript:/", "alice", "secret", "example.com"),
      `${cred('javascript:fetch("https://', "alice", "secret", "example.com")}")`,
      cred("custom:///", "alice", "secret", "example.com"),
      cred("custom:foo/", "alice", "secret", "example.com"),
    ]) {
      const redacted = safeUrlText(raw);
      expect(redacted, raw).not.toContain("alice");
      expect(redacted, raw).not.toContain("secret");
      expect(redacted, raw).not.toContain("sec");
      expect(redacted, raw).not.toContain("token=xyz");
      expect(redacted, raw).not.toContain("TOPSECRET");
      expect(redacted, raw).not.toContain("corp.com");
      expect(redacted, raw).not.toContain("LEAKED");
      expect(redacted, raw).not.toContain("\u0000");
      expect(redacted, raw).not.toContain("\u001b");
    }

    expect(safeText("a\u007fb\u009b[31mc")).toBe('"a\\u007fb\\u009b[31mc"');

    const exampleCredUrl = cred("https://", "alice", "secret", "example.com/");
    for (const args of [
      ["login", "work", `--url=${exampleCredUrl}`],
      ["/token=supersecret"],
      ["=supersecret"],
      ["a b=supersecret"],
      ["login", "work", "https://example.com/", `foo=${exampleCredUrl}`],
      ["login", "work", `--url=prefix ${exampleCredUrl}`],
    ]) {
      const errs: string[] = [];
      const code = await runProfile(args, { stderr: (t) => errs.push(t) });
      expect(code, JSON.stringify(args)).toBe(2);
      const out = errs.join("");
      expect(out, JSON.stringify(args)).toContain("<redacted>");
      expect(out, JSON.stringify(args)).not.toContain("alice");
      expect(out, JSON.stringify(args)).not.toContain("secret");
      expect(out, JSON.stringify(args)).not.toContain("supersecret");
    }

    for (const [args, forbidden] of [
      [
        ["login", "work", "https://example.com/", "https://alice:secret@example.com/?token=abc"],
        ["alice", "secret", "token", "abc"],
      ],
      [["https://alice:secret@example.com/?a=1"], ["alice", "secret"]],
      [
        ["login", "work", "-https://alice:secret@example.com/?a=1"],
        ["alice", "secret"],
      ],
      [["alice:secret@example.com?tok=1"], ["alice", "secret", "tok"]],
      [["https://example.com/?api_key_here&x=1"], ["api_key_here"]],
    ] as const) {
      const errs: string[] = [];
      const code = await runProfile([...args], { stderr: (t) => errs.push(t) });
      expect(code, JSON.stringify(args)).toBe(2);
      const out = errs.join("");
      expect(out, JSON.stringify(args)).toContain("<redacted>");
      for (const word of forbidden)
        expect(out, `${JSON.stringify(args)} (${word})`).not.toContain(word);
    }

    for (const args of [
      ["https:alice:secret@example.com/"],
      ["login", "work", "https://example.com/", "https:alice:secret@example.com/"],
    ]) {
      const errs: string[] = [];
      const code = await runProfile(args, { stderr: (t) => errs.push(t) });
      expect(code, JSON.stringify(args)).toBe(2);
      const out = errs.join("");
      expect(out, JSON.stringify(args)).not.toContain("alice");
      expect(out, JSON.stringify(args)).not.toContain("secret");
    }

    const ctrlErrs: string[] = [];
    const ctrlCode = await runProfile(["bad\u001b[31m\u007f\u009b"], {
      stderr: (t) => ctrlErrs.push(t),
    });
    expect(ctrlCode).toBe(2);
    expect(ctrlErrs.join("")).not.toContain("\u001b");
    expect(ctrlErrs.join("")).not.toContain("\u007f");
    expect(ctrlErrs.join("")).not.toContain("\u009b");
    expect(ctrlErrs.join("")).toContain("\\u007f");
    expect(ctrlErrs.join("")).toContain("\\u009b");
  });

  it("keeps lock and launch path parity with deps.home and rejects invalid BROWX_WORKSPACE before mkdir", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "browxai-home-parity-"));
    try {
      const seenLockPaths: Array<{ profileDir: string; root: string }> = [];
      let spawnedArgs: readonly string[] = [];
      const child = new FakeChild();
      const expectedRoot =
        process.platform === "win32" ? win32.join(tmp, ".browxai") : posix.join(tmp, ".browxai");
      const expectedProfile =
        process.platform === "win32"
          ? win32.join(expectedRoot, "profiles", "work")
          : posix.join(expectedRoot, "profiles", "work");
      const p = runManualLogin(
        { name: "work" },
        {
          platform: process.platform,
          env: {},
          home: tmp,
          findChrome: () => ({
            ok: true,
            path: process.platform === "win32" ? "C:\\chrome.exe" : "/usr/bin/google-chrome",
          }),
          inspectLock: (profileDir, root) => {
            seenLockPaths.push({ profileDir, root });
            return { locked: false };
          },
          spawn: (_cmd, args) => {
            spawnedArgs = args;
            return child;
          },
          signals: new FakeSignals(),
          stdout: () => undefined,
          stderr: () => undefined,
        },
      );
      child.emit("close", 0, null);
      expect(await p).toBe(0);
      expect(seenLockPaths).toEqual([
        { profileDir: expectedProfile, root: expectedRoot },
        { profileDir: expectedProfile, root: expectedRoot },
      ]);
      expect(spawnedArgs).toContain(`--user-data-dir=${expectedProfile}`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    let subCalled = false;
    let lockCalled = false;
    const badCtrlCode = await runManualLogin(
      { name: "work" },
      {
        platform: "linux",
        workspace: fakePosixWorkspace("/ws/bad\u0007dir", () => {
          subCalled = true;
        }),
        findChrome: () => ({ ok: true, path: "/usr/bin/google-chrome" }),
        inspectLock: () => {
          lockCalled = true;
          return { locked: false };
        },
        stderr: () => undefined,
      },
    );
    expect(badCtrlCode).toBe(2);
    expect(subCalled).toBe(false);
    expect(lockCalled).toBe(false);

    const badUncCode = await runManualLogin(
      { name: "work" },
      {
        platform: "win32",
        env: { BROWX_WORKSPACE: "\\\\attacker\\share\\ws" },
        findChrome: () => ({ ok: true, path: "C:\\chrome.exe" }),
        inspectLock: () => {
          lockCalled = true;
          return { locked: false };
        },
        stderr: () => undefined,
      },
    );
    expect(badUncCode).toBe(2);
    expect(lockCalled).toBe(false);
  });
});
