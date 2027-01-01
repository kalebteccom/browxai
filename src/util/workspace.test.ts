import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  assertReadableWorkspacePath,
  assertSafeName,
  assertWritableWorkspacePath,
  assertWriteStaysInside,
  currentWin32UserSid,
  isSafeName,
  parseWhoamiUserSid,
  protectedFileCopy,
  resolveDefaultProfileDir,
  resolveWorkspace,
  resolveWorkspacePath,
  resolveWorkspaceReadPath,
  resolveWorkspaceWritePath,
} from "./workspace.js";

// Build steps (build, docs build, package audit, coverage) create these in the checkout
// while the unit suite runs. A before/after listing of the repo root must not count them.
const BUILD_OUTPUT_DIRS = new Set(["dist", "node_modules", ".audit", "coverage"]);

/** `readdirSync(dir)` minus known build output, so only files the code under test makes show up. */
function listIgnoringBuildOutput(dir: string): string[] {
  return readdirSync(dir).filter((n) => !BUILD_OUTPUT_DIRS.has(n) && !n.startsWith(".tmp"));
}

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "browx-test-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("resolveWorkspace (no-trace contract)", () => {
  it("uses BROWX_WORKSPACE env (absolute) and creates it if missing", () => {
    const root = join(tmp, "ws");
    expect(existsSync(root)).toBe(false);
    const ws = resolveWorkspace({ BROWX_WORKSPACE: root });
    expect(ws.root).toBe(resolve(root));
    expect(existsSync(root)).toBe(true);
  });

  it("creates subdirs on demand without polluting cwd", () => {
    const cwdBefore = listIgnoringBuildOutput(process.cwd());
    const root = join(tmp, "ws");
    const ws = resolveWorkspace({ BROWX_WORKSPACE: root });
    const profile = ws.sub("profile");
    const logs = ws.sub("logs");
    expect(existsSync(profile)).toBe(true);
    expect(existsSync(logs)).toBe(true);
    expect(profile).toBe(join(resolve(root), "profile"));
    if (process.platform !== "win32") {
      expect(statSync(ws.root).mode & 0o777).toBe(0o700);
      expect(statSync(profile).mode & 0o777).toBe(0o700);
    }
    // cwd untouched — the no-trace contract holds for the resolver.
    expect(listIgnoringBuildOutput(process.cwd())).toEqual(cwdBefore);
  });

  it("falls back to ~/.browxai when BROWX_WORKSPACE is unset", () => {
    // We don't actually create here — assert path shape only.
    const ws = resolveWorkspace({ BROWX_WORKSPACE: "" });
    expect(ws.root).toMatch(/\.browxai$/);
  });
});

describe("listIgnoringBuildOutput (test helper)", () => {
  it("hides build output and .tmp* entries and keeps everything else", () => {
    for (const d of ["dist", "node_modules", ".audit", "coverage", ".tmp-build", ".tmp"]) {
      mkdirSync(join(tmp, d));
    }
    for (const d of ["src", ".browxai", "profile", "distro"]) mkdirSync(join(tmp, d));
    writeFileSync(join(tmp, "stray.txt"), "x");
    expect(listIgnoringBuildOutput(tmp).sort()).toEqual([
      ".browxai",
      "distro",
      "profile",
      "src",
      "stray.txt",
    ]);
  });

  it("still shows a new entry that is not build output", () => {
    const before = listIgnoringBuildOutput(tmp);
    mkdirSync(join(tmp, "dist"));
    expect(listIgnoringBuildOutput(tmp)).toEqual(before);
    writeFileSync(join(tmp, "leaked.json"), "{}");
    expect(listIgnoringBuildOutput(tmp)).not.toEqual(before);
  });
});

describe("BROWX_DEFAULT_PROFILE", () => {
  it("is unset by default, and the default profile stays <root>/profile", () => {
    expect(resolveDefaultProfileDir({})).toBeUndefined();
    const ws = resolveWorkspace({ BROWX_WORKSPACE: join(tmp, "ws") });
    expect(ws.defaultProfile()).toBe(join(ws.root, "profile"));
  });

  it("creates a missing directory with mode 0700 and the workspace routes to it", () => {
    const dir = join(tmp, "outside", "profile-a");
    const env = { BROWX_WORKSPACE: join(tmp, "ws"), BROWX_DEFAULT_PROFILE: dir };
    expect(resolveDefaultProfileDir(env)).toBe(dir);
    expect(statSync(dir).isDirectory()).toBe(true);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(resolveWorkspace(env).defaultProfile()).toBe(dir);
  });

  it("refuses a relative path, the root, the home directory, a file and a symlink", () => {
    expect(() => resolveDefaultProfileDir({ BROWX_DEFAULT_PROFILE: "rel/profile" })).toThrow(
      /absolute path/,
    );
    expect(() => resolveDefaultProfileDir({ BROWX_DEFAULT_PROFILE: "/" })).toThrow(
      /filesystem root/,
    );
    expect(() => resolveDefaultProfileDir({ BROWX_DEFAULT_PROFILE: "~" })).toThrow(
      /home directory/,
    );
    const file = join(tmp, "a-file");
    writeFileSync(file, "x");
    expect(() => resolveDefaultProfileDir({ BROWX_DEFAULT_PROFILE: file })).toThrow(
      /not a directory/,
    );
    const real = join(tmp, "real");
    mkdirSync(real);
    const link = join(tmp, "link");
    symlinkSync(real, link);
    expect(() => resolveDefaultProfileDir({ BROWX_DEFAULT_PROFILE: link })).toThrow(/symlink/);
    const dangling = join(tmp, "dangling");
    symlinkSync(join(tmp, "nowhere"), dangling);
    expect(() => resolveDefaultProfileDir({ BROWX_DEFAULT_PROFILE: dangling })).toThrow(/symlink/);
    expect(existsSync(join(tmp, "nowhere"))).toBe(false);
  });

  it("keeps an existing directory's mode (warns, does not chmod) when it is group-readable", () => {
    const dir = join(tmp, "loose");
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    const warn = vi.fn();
    expect(
      resolveDefaultProfileDir({ BROWX_DEFAULT_PROFILE: dir }, { platform: "linux", warn }),
    ).toBe(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o755);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("skips openSync/fchmodSync on win32 and applies System32 icacls.exe when outside USERPROFILE/LOCALAPPDATA", () => {
    const fakeHome = join(tmp, "user-home");
    mkdirSync(fakeHome);
    const insideDir = join(fakeHome, "win-new", "profile");
    const openSync = vi.fn(() => {
      throw new Error("openSync on directory must not run on win32");
    });
    const fchmodSync = vi.fn(() => {
      throw new Error("fchmodSync on directory must not run on win32");
    });
    const execFileSync = vi.fn();
    const warn = vi.fn();
    const userSid = vi.fn(() => "S-1-5-21-1111111111-2222222222-3333333333-1001");
    expect(
      resolveDefaultProfileDir(
        { BROWX_DEFAULT_PROFILE: insideDir, USERPROFILE: fakeHome, USERNAME: "alice" },
        {
          platform: "win32",
          home: fakeHome,
          getuid: () => undefined,
          openSync,
          fchmodSync,
          execFileSync,
          userSid,
          warn,
        },
      ),
    ).toBe(insideDir);
    expect(statSync(insideDir).isDirectory()).toBe(true);
    expect(openSync).not.toHaveBeenCalled();
    expect(fchmodSync).not.toHaveBeenCalled();
    expect(execFileSync).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();

    const outsideDir = join(tmp, "shared-drive", "profile");
    expect(
      resolveDefaultProfileDir(
        {
          BROWX_DEFAULT_PROFILE: outsideDir,
          USERPROFILE: fakeHome,
          LOCALAPPDATA: join(fakeHome, "AppData", "Local"),
          SystemRoot: "D:\\Windows",
          USERDOMAIN: "WORK",
          USERNAME: "alice",
        },
        {
          platform: "win32",
          home: fakeHome,
          getuid: () => undefined,
          openSync,
          fchmodSync,
          execFileSync,
          userSid,
          warn,
        },
      ),
    ).toBe(outsideDir);
    expect(execFileSync).toHaveBeenCalledWith(
      "D:\\Windows\\System32\\icacls.exe",
      [
        outsideDir,
        "/inheritance:r",
        "/grant:r",
        "*S-1-5-21-1111111111-2222222222-3333333333-1001:(OI)(CI)F",
      ],
      { stdio: "ignore", timeout: 5000, windowsHide: true },
    );
    expect(warn).not.toHaveBeenCalled();

    const outsideFallback = join(tmp, "shared-drive-2", "profile");
    const failingIcacls = vi.fn(() => {
      throw new Error("icacls failed");
    });
    expect(
      resolveDefaultProfileDir(
        { BROWX_DEFAULT_PROFILE: outsideFallback, USERPROFILE: fakeHome, USERNAME: "alice" },
        {
          platform: "win32",
          home: fakeHome,
          getuid: () => undefined,
          openSync,
          fchmodSync,
          execFileSync: failingIcacls,
          userSid,
          warn,
        },
      ),
    ).toBe(outsideFallback);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/icacls.*cookies and saved logins|cookies and saved logins.*icacls/),
    );
  });

  it("runs no icacls on win32 when the user's SID cannot be read, and warns", () => {
    const fakeHome = join(tmp, "sid-home");
    mkdirSync(fakeHome);
    const outsideDir = join(tmp, "no-sid", "profile");
    const execFileSync = vi.fn();
    const warn = vi.fn();
    expect(
      resolveDefaultProfileDir(
        { BROWX_DEFAULT_PROFILE: outsideDir, USERPROFILE: fakeHome, USERNAME: "alice" },
        {
          platform: "win32",
          home: fakeHome,
          getuid: () => undefined,
          execFileSync,
          userSid: () => undefined,
          warn,
        },
      ),
    ).toBe(outsideDir);
    expect(execFileSync).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not restrict its Windows ACL/));
  });

  it("reads the SID from System32 whoami.exe and ignores USERNAME", () => {
    expect(
      parseWhoamiUserSid('"work\\alice","S-1-5-21-1111111111-2222222222-3333333333-1001"\r\n'),
    ).toBe("S-1-5-21-1111111111-2222222222-3333333333-1001");
    expect(parseWhoamiUserSid("")).toBeUndefined();
    expect(parseWhoamiUserSid('"work\\alice","alice"')).toBeUndefined();
    expect(parseWhoamiUserSid('"work\\alice","S-1-5-21-1 & calc"')).toBeUndefined();

    const exec = vi.fn(() => '"work\\alice","S-1-5-21-1111111111-2222222222-3333333333-1001"\r\n');
    expect(currentWin32UserSid({ SystemRoot: "D:\\Windows", USERNAME: "mallory" }, exec)).toBe(
      "S-1-5-21-1111111111-2222222222-3333333333-1001",
    );
    expect(exec).toHaveBeenCalledWith(
      "D:\\Windows\\System32\\whoami.exe",
      ["/user", "/fo", "csv", "/nh"],
      { encoding: "utf8", timeout: 5000, windowsHide: true },
    );
    expect(
      currentWin32UserSid({}, () => {
        throw new Error("whoami failed");
      }),
    ).toBeUndefined();
  });

  it("restricts a new win32 workspace by SID and warns once for an existing one outside the user folders", () => {
    const fakeHome = join(tmp, "ws-home");
    mkdirSync(fakeHome);
    const execFileSync = vi.fn();
    const warn = vi.fn();
    const deps = {
      platform: "win32" as const,
      home: fakeHome,
      execFileSync,
      userSid: () => "S-1-5-21-1111111111-2222222222-3333333333-1001",
      warn,
    };
    const fresh = join(tmp, "shared", "ws");
    resolveWorkspace({ BROWX_WORKSPACE: fresh, USERPROFILE: fakeHome }, deps);
    expect(execFileSync).toHaveBeenCalledWith(
      "C:\\Windows\\System32\\icacls.exe",
      [
        fresh,
        "/inheritance:r",
        "/grant:r",
        "*S-1-5-21-1111111111-2222222222-3333333333-1001:(OI)(CI)F",
      ],
      { stdio: "ignore", timeout: 5000, windowsHide: true },
    );
    expect(warn).not.toHaveBeenCalled();

    const existing = join(tmp, "existing-ws");
    mkdirSync(existing);
    resolveWorkspace({ BROWX_WORKSPACE: existing, USERPROFILE: fakeHome }, deps);
    resolveWorkspace({ BROWX_WORKSPACE: existing, USERPROFILE: fakeHome }, deps);
    expect(execFileSync).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/left its ACL as it is/));

    const inside = join(fakeHome, "ws-inside");
    mkdirSync(inside);
    resolveWorkspace({ BROWX_WORKSPACE: inside, USERPROFILE: fakeHome }, deps);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("warns on existing win32 directories outside USERPROFILE/LOCALAPPDATA but skips false POSIX mode warnings inside them", () => {
    const fakeHome = join(tmp, "win-home");
    const insideDir = join(fakeHome, "win-existing");
    mkdirSync(insideDir, { recursive: true });
    chmodSync(insideDir, 0o777);
    const warn = vi.fn();
    expect(
      resolveDefaultProfileDir(
        { BROWX_DEFAULT_PROFILE: insideDir, USERPROFILE: fakeHome },
        { platform: "win32", home: fakeHome, getuid: () => undefined, warn },
      ),
    ).toBe(insideDir);
    expect(warn).not.toHaveBeenCalled();

    const outsideDir = join(tmp, "win-outside-existing");
    mkdirSync(outsideDir);
    expect(
      resolveDefaultProfileDir(
        { BROWX_DEFAULT_PROFILE: outsideDir, USERPROFILE: fakeHome },
        { platform: "win32", home: fakeHome, getuid: () => undefined, warn },
      ),
    ).toBe(outsideDir);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/outside %USERPROFILE% and %LOCALAPPDATA%/),
    );
  });

  it("expands ~\\sub only on win32 and refuses ~\\sub as relative on POSIX", () => {
    const fakeHome = join(tmp, "home");
    mkdirSync(fakeHome);
    const slashTarget = resolveDefaultProfileDir(
      { BROWX_DEFAULT_PROFILE: "~/browx-prof-slash", USERPROFILE: fakeHome },
      { platform: "win32", home: fakeHome, getuid: () => undefined },
    );
    expect(slashTarget).toBe(join(fakeHome, "browx-prof-slash"));
    expect(statSync(slashTarget!).isDirectory()).toBe(true);

    const backslashTarget = resolveDefaultProfileDir(
      { BROWX_DEFAULT_PROFILE: "~\\browx-prof-bs", USERPROFILE: fakeHome },
      { platform: "win32", home: fakeHome, getuid: () => undefined },
    );
    expect(backslashTarget).toBe(resolve(`${fakeHome}\\browx-prof-bs`));
    expect(statSync(backslashTarget!).isDirectory()).toBe(true);

    expect(() =>
      resolveDefaultProfileDir(
        { BROWX_DEFAULT_PROFILE: "~\\browx-prof-posix" },
        { platform: "linux", home: fakeHome },
      ),
    ).toThrow(/must be an absolute path/);
    expect(() =>
      resolveDefaultProfileDir(
        { BROWX_DEFAULT_PROFILE: "~\\browx-prof-darwin" },
        { platform: "darwin", home: fakeHome },
      ),
    ).toThrow(/must be an absolute path/);
  });

  it("handles ASCII case-insensitive workspace containment on win32 and stays exact on darwin", () => {
    const root = join(tmp, "WinWs");
    mkdirSync(root);
    expect(resolveWorkspacePath(root, "sub/file.txt", "t", "win32")).toBe(
      join(root, "sub", "file.txt"),
    );
    expect(() => resolveWorkspacePath(root, "../escape.txt", "t", "win32")).toThrow(
      /must resolve inside \$BROWX_WORKSPACE/,
    );
    expect(() =>
      resolveWorkspacePath("/tmp/ws-root", "/tmp/WS-ROOT/sub/file.txt", "t", "darwin"),
    ).toThrow(/must resolve inside \$BROWX_WORKSPACE/);
  });

  it("rejects NTFS ADS, trailing dots/spaces, reserved device names, and win32 8.3 short names across all segments", () => {
    const root = join(tmp, "ws-ntfs");
    mkdirSync(root);
    const unsafePaths = [
      "item.json::$DATA",
      "notes.txt::$DATA",
      "data.bin::$DATA",
      "sub/item.json::$DATA",
      "dir:stream/file.txt",
      "item.json.",
      "item.json..",
      "item.json ",
      "item.json .",
      "folder./file.txt",
      "folder /file.txt",
      "CON",
      "con.txt",
      "CONIN$",
      "conin$.txt",
      "CONOUT$",
      "sub/conout$.log",
      "PRN",
      "AUX.json",
      "NUL",
      "COM1",
      "LPT9.log",
      "sub/NUL.txt",
    ];
    for (const p of unsafePaths) {
      expect(() => resolveWorkspacePath(root, p, "t", "win32"), `resolve ${p}`).toThrow(
        /refusing unsafe workspace path/,
      );
      expect(() => resolveWorkspaceWritePath(root, p, "t", "win32"), `write ${p}`).toThrow(
        /refusing unsafe workspace path/,
      );
      expect(() => resolveWorkspaceReadPath(root, p, "t", "win32"), `read ${p}`).toThrow(
        /refusing unsafe workspace path/,
      );
      expect(
        () => assertWritableWorkspacePath(root, join(root, p), "t", {}, "win32"),
        `assertW ${p}`,
      ).toThrow(/refusing unsafe workspace path/);
      expect(
        () => assertReadableWorkspacePath(root, join(root, p), "t", {}, "win32"),
        `assertR ${p}`,
      ).toThrow(/refusing unsafe workspace path/);
    }
    // POSIX preserves legacy names such as con / aux / nul.
    for (const legacy of ["con", "aux", "nul"]) {
      expect(resolveWorkspacePath(root, legacy, "t", "linux")).toBe(join(root, legacy));
      expect(resolveWorkspacePath(root, legacy, "t", "darwin")).toBe(join(root, legacy));
    }
    // 8.3 short names rejected on win32, without rejecting 8.3 names in the workspaceRoot ancestor.
    expect(() => resolveWorkspacePath(root, "SAMPLE~1.TXT", "t", "win32")).toThrow(
      /8\.3 short-name/,
    );
    const shortRoot = join(tmp, "RUNNER~1", "ws");
    mkdirSync(shortRoot, { recursive: true });
    expect(resolveWorkspacePath(shortRoot, "ok/file.txt", "t", "win32")).toBe(
      join(shortRoot, "ok", "file.txt"),
    );
  });
});

describe("protected workspace paths", () => {
  it("refuses the config store, plugin files and profile trees for writes", () => {
    const root = join(tmp, "ws");
    mkdirSync(root);
    for (const p of [
      "config.json",
      "Config.JSON",
      "a/../config.json",
      "plugins.json",
      "plugins-lock.json",
      "plugins/node_modules/x/index.js",
      "profile",
      "profile/Default/Cookies",
      "profiles/a/Cookies",
      "profile-snapshots/s1/Cookies",
      "Profile-Snapshots/s1",
      "chrome-profile/Default/Cookies",
      ".browx-snapshot-key",
      "daemon-settings.json",
      "Daemon-Settings.JSON",
      "daemon-effective.json",
      "Daemon-Effective.JSON",
      "desktop-app-usage.json",
      "Desktop-App-Usage.JSON",
      "extensions/helper/background.js",
      "Extensions/helper/manifest.json",
    ])
      expect(() => resolveWorkspaceWritePath(root, p, "t"), p).toThrow(/refusing to write/);
    expect(resolveWorkspaceWritePath(root, "dumps/config.json", "t")).toBe(
      join(root, "dumps", "config.json"),
    );
    expect(resolveWorkspaceWritePath(root, "profile-notes.txt", "t")).toBe(
      join(root, "profile-notes.txt"),
    );
    expect(resolveWorkspaceWritePath(root, "extensions-notes/a.txt", "t")).toBe(
      join(root, "extensions-notes", "a.txt"),
    );
  });

  it("refuses the backup and temp copies the safe writers create beside a protected file", () => {
    const root = join(tmp, "ws-copies");
    mkdirSync(root);
    for (const p of [
      "config.json.browxai-bak-20261204-101500",
      "config.json.browxai-bak-20261204-101500-2",
      ".config.json.browxai-tmp-0a1b2c3d",
      "daemon-settings.json.browxai-bak-20261204-101500",
      ".daemon-settings.json.browxai-tmp-ffffffff",
      "daemon-effective.json.browxai-bak-20261204-101500",
      ".daemon-effective.json.browxai-tmp-ffffffff",
      "Daemon-Effective.JSON.BROWXAI-BAK-x",
      ".DAEMON-EFFECTIVE.JSON.browxai-tmp-",
      ".desktop-app-usage.json.browxai-tmp-01234567",
      "Daemon-Settings.json.BROWXAI-BAK-x",
      ".DAEMON-SETTINGS.JSON.browxai-tmp-",
      "plugins.json.browxai-tmp-1",
      ".browx-snapshot-key.browxai-bak-1",
      "..browx-snapshot-key.browxai-tmp-1",
    ]) {
      expect(() => resolveWorkspaceWritePath(root, p, "t"), p).toThrow(
        /refusing to write .*a backup or temp copy of the workspace/,
      );
      expect(() => assertReadableWorkspacePath(root, join(root, p), "t"), p).toThrow(
        /refusing to read/,
      );
    }
    // Names that only look alike, and copies outside the workspace root.
    for (const p of [
      "config.json.bak",
      "config.json.browxai-backup",
      "my-config.json.browxai-bak-1",
      "config.jsonbrowxai-bak-1",
      "exports/config.json.browxai-bak-20261204-101500",
      "exports/.daemon-settings.json.browxai-tmp-0a1b2c3d",
    ])
      expect(resolveWorkspaceWritePath(root, p, "t"), p).toBe(join(root, p));
  });

  it("names the protected file a copy belongs to", () => {
    expect(protectedFileCopy("config.json.browxai-bak-20261204-101500")).toBe("config.json");
    expect(protectedFileCopy(".daemon-settings.json.browxai-tmp-00")).toBe("daemon-settings.json");
    expect(protectedFileCopy(".daemon-effective.json.browxai-tmp-00")).toBe(
      "daemon-effective.json",
    );
    expect(protectedFileCopy(".desktop-app-usage.json.browxai-tmp-00")).toBe(
      "desktop-app-usage.json",
    );
    expect(protectedFileCopy("config.json")).toBeNull();
    expect(protectedFileCopy("notes.txt")).toBeNull();
  });

  it("follows a symlink inside the workspace before deciding", () => {
    const root = join(tmp, "ws2");
    mkdirSync(root);
    symlinkSync(root, join(root, "alias"));
    expect(() => resolveWorkspaceWritePath(root, "alias/config.json", "t")).toThrow(
      /refusing to write/,
    );
  });

  it("refuses the BROWX_DEFAULT_PROFILE tree and its restore staging siblings under the workspace root", () => {
    const root = join(tmp, "ws3");
    mkdirSync(root);
    const env = { BROWX_DEFAULT_PROFILE: join(root, "my-profile") };
    expect(() =>
      assertWritableWorkspacePath(root, join(root, "my-profile", "Cookies"), "t", env),
    ).toThrow(/BROWX_DEFAULT_PROFILE/);
    expect(() =>
      assertWritableWorkspacePath(
        root,
        join(root, ".my-profile.restore-1-abc", "Cookies"),
        "t",
        env,
      ),
    ).toThrow(/profile_restore staging directory/);
    expect(() =>
      assertReadableWorkspacePath(root, join(root, ".my-profile.old-1-abc", "Cookies"), "t", env),
    ).toThrow(/profile_restore staging directory/);
  });

  it("refuses nested BROWX_DEFAULT_PROFILE restore staging siblings inside the workspace", () => {
    const root = join(tmp, "ws3-nested");
    const sub = join(root, "sub");
    mkdirSync(sub, { recursive: true });
    const env = { BROWX_DEFAULT_PROFILE: join(sub, "my-profile") };
    for (const staging of [".my-profile.restore-1-abc", ".my-profile.old-1-abc"]) {
      const target = join(sub, staging, "Cookies");
      expect(() => assertWritableWorkspacePath(root, target, "t", env), staging).toThrow(
        /profile_restore staging directory/,
      );
      expect(() => assertReadableWorkspacePath(root, target, "t", env), staging).toThrow(
        /profile_restore staging directory/,
      );
    }
    expect(() =>
      assertWritableWorkspacePath(
        root,
        join(root, ".my-profile.restore-1-abc", "Cookies"),
        "t",
        env,
      ),
    ).not.toThrow();
    expect(() =>
      assertReadableWorkspacePath(
        root,
        join(root, "sub-other", ".my-profile.restore-1-abc", "Cookies"),
        "t",
        env,
      ),
    ).not.toThrow();
  });

  it("refuses a symlink whose target uses unsafe win32 workspace segments", () => {
    const root = join(tmp, "ws-win-link");
    mkdirSync(root);
    symlinkSync(join(root, "config.json."), join(root, "safe-link"));
    expect(() =>
      assertWritableWorkspacePath(root, join(root, "safe-link"), "t", {}, "win32"),
    ).toThrow(/refusing unsafe workspace path/);
    expect(() =>
      assertReadableWorkspacePath(root, join(root, "safe-link"), "t", {}, "win32"),
    ).toThrow(/refusing unsafe workspace path/);
  });

  // The folder comes from XDG_CONFIG_HOME on Linux only; macOS and Windows
  // derive it from the real home, which a unit test leaves alone.
  it.runIf(process.platform === "linux")(
    "refuses the setup record folder for reads and writes when a workspace holds it",
    () => {
      const root = join(tmp, "xdg");
      mkdirSync(join(root, "browxai"), { recursive: true });
      const env = { XDG_CONFIG_HOME: root };
      const inside = join(root, "browxai", "record.json");
      expect(() => assertWritableWorkspacePath(root, inside, "t", env)).toThrow(/setup folder/);
      expect(() => assertReadableWorkspacePath(root, inside, "t", env)).toThrow(/setup folder/);
      expect(() =>
        assertWritableWorkspacePath(root, join(root, "browxai-other", "a.png"), "t", env),
      ).not.toThrow();
    },
  );
});

describe("read-protected workspace paths", () => {
  it("refuses operator files and profile trees, allows the rest (including plugins/)", () => {
    const root = join(tmp, "wsr");
    mkdirSync(root);
    for (const p of [
      ".browx-snapshot-key",
      "config.json",
      "daemon-settings.json",
      "plugins.json",
      "profile/Default/Cookies",
      "profiles/a/Cookies",
      "profile-snapshots/s1/Cookies",
      "chrome-profile/Default/Cookies",
    ])
      expect(() => assertReadableWorkspacePath(root, join(root, p), "t"), p).toThrow(
        /refusing to read/,
      );
    expect(() =>
      assertReadableWorkspacePath(root, join(root, "plugins", "x", "index.js"), "t"),
    ).not.toThrow();
    expect(() =>
      assertReadableWorkspacePath(root, join(root, "uploads", "a.png"), "t"),
    ).not.toThrow();
  });
});

describe("saved auth states and session artifacts", () => {
  let root: string;
  beforeEach(() => {
    root = join(tmp, "ws-auth");
    mkdirSync(join(root, ".auth-states"), { recursive: true });
    mkdirSync(join(root, ".artifacts", "s1"), { recursive: true });
    writeFileSync(join(root, ".auth-states", "login.json"), '{"cookies":[],"origins":[]}');
    writeFileSync(join(root, ".artifacts", "s1", "note.txt"), "x");
  });

  it("refuses to read or write a slot under .auth-states/", () => {
    for (const p of [
      ".auth-states/login.json",
      ".auth-states",
      ".Auth-States/login.json",
      "uploads/../.auth-states/login.json",
      "./.auth-states/new.json",
    ]) {
      expect(() => resolveWorkspaceReadPath(root, p, "upload_file"), p).toThrow(
        /refusing to read .*\.auth-states\//,
      );
      expect(() => resolveWorkspaceWritePath(root, p, "pdf_save"), p).toThrow(
        /refusing to write .*\.auth-states\//,
      );
    }
  });

  it("refuses to read or write a file under .artifacts/", () => {
    for (const p of [
      ".artifacts/s1/note.txt",
      ".artifacts/s1/new.pdf",
      "a/../.artifacts/s1/note.txt",
      ".ARTIFACTS/s1",
    ]) {
      expect(() => resolveWorkspaceReadPath(root, p, "upload_file"), p).toThrow(
        /refusing to read .*\.artifacts\//,
      );
      expect(() => resolveWorkspaceWritePath(root, p, "pdf_save"), p).toThrow(
        /refusing to write .*\.artifacts\//,
      );
    }
  });

  it("refuses a symlink inside the workspace that leads into either directory", () => {
    symlinkSync(join(root, ".auth-states"), join(root, "auth-alias"));
    symlinkSync(join(root, ".auth-states", "login.json"), join(root, "login.json"));
    symlinkSync(join(root, ".artifacts", "s1"), join(root, "art-alias"));
    for (const p of ["auth-alias/login.json", "login.json", "art-alias/note.txt"])
      expect(() => resolveWorkspaceReadPath(root, p, "drop_files"), p).toThrow(/refusing to read/);
    for (const p of [
      "auth-alias/login.json",
      "login.json",
      "auth-alias/planted.json",
      "art-alias/note.txt",
    ])
      expect(() => resolveWorkspaceWritePath(root, p, "dom_export"), p).toThrow(
        /refusing to write/,
      );
  });

  it("leaves names that only start the same way alone", () => {
    expect(resolveWorkspaceReadPath(root, ".auth-states-notes/a.txt", "t")).toBe(
      join(root, ".auth-states-notes", "a.txt"),
    );
    expect(resolveWorkspaceReadPath(root, ".artifacts-old/a.txt", "t")).toBe(
      join(root, ".artifacts-old", "a.txt"),
    );
    expect(resolveWorkspaceWritePath(root, ".artifacts-old/a.txt", "t")).toBe(
      join(root, ".artifacts-old", "a.txt"),
    );
  });
});

describe("read paths stay inside the real workspace", () => {
  let root: string;
  let outside: string;
  beforeEach(() => {
    root = join(tmp, "wsl");
    outside = join(tmp, "outside");
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.txt"), "s");
  });

  it("refuses a file reached through a directory symlink that leads out", () => {
    mkdirSync(join(root, "plugins", "node_modules"), { recursive: true });
    symlinkSync(outside, join(root, "plugins", "node_modules", "p"));
    expect(() =>
      resolveWorkspaceReadPath(root, "plugins/node_modules/p/secret.txt", "upload_file"),
    ).toThrow(/outside \$BROWX_WORKSPACE/);
    expect(() =>
      assertReadableWorkspacePath(root, join(root, "plugins/node_modules/p/secret.txt"), "t"),
    ).toThrow(/outside \$BROWX_WORKSPACE/);
  });

  it("refuses a file symlink that leads out, and a dangling one", () => {
    symlinkSync(join(outside, "secret.txt"), join(root, "s.txt"));
    symlinkSync(join(outside, "not-yet.txt"), join(root, "later.txt"));
    expect(() => assertReadableWorkspacePath(root, join(root, "s.txt"), "drop_files")).toThrow(
      /outside \$BROWX_WORKSPACE/,
    );
    expect(() => assertReadableWorkspacePath(root, join(root, "later.txt"), "t")).toThrow(
      /outside \$BROWX_WORKSPACE/,
    );
  });

  it("allows a symlink that stays inside, and a new file under an existing parent", () => {
    mkdirSync(join(root, "uploads"));
    writeFileSync(join(root, "uploads", "a.png"), "x");
    symlinkSync(join(root, "uploads"), join(root, "alias"));
    expect(resolveWorkspaceReadPath(root, "alias/a.png", "t")).toBe(join(root, "alias", "a.png"));
    expect(resolveWorkspaceReadPath(root, "uploads/new/b.png", "t")).toBe(
      join(root, "uploads", "new", "b.png"),
    );
  });

  it("follows a workspace root that is itself a symlink", () => {
    const linkedRoot = join(tmp, "ws-link");
    symlinkSync(root, linkedRoot);
    writeFileSync(join(root, "a.txt"), "x");
    expect(resolveWorkspaceReadPath(linkedRoot, "a.txt", "t")).toBe(join(linkedRoot, "a.txt"));
  });
});

describe("write paths stay inside the real workspace", () => {
  let root: string;
  let outside: string;
  beforeEach(() => {
    root = join(tmp, "wsw");
    outside = join(tmp, "outside-w");
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(join(outside, "existing.txt"), "keep");
  });

  it("refuses a new file under a directory symlink that leads out", () => {
    symlinkSync(outside, join(root, "exports"));
    expect(() => resolveWorkspaceWritePath(root, "exports/out.png", "screenshot")).toThrow(
      /refusing to write.*outside \$BROWX_WORKSPACE/,
    );
    expect(() =>
      assertWritableWorkspacePath(root, join(root, "exports", "a", "b.txt"), "t"),
    ).toThrow(/outside \$BROWX_WORKSPACE/);
    expect(existsSync(join(outside, "out.png"))).toBe(false);
  });

  it("refuses a file symlink that leads out, and a dangling one", () => {
    symlinkSync(join(outside, "existing.txt"), join(root, "s.txt"));
    symlinkSync(join(outside, "later.txt"), join(root, "later.txt"));
    expect(() => assertWritableWorkspacePath(root, join(root, "s.txt"), "pdf_save")).toThrow(
      /outside \$BROWX_WORKSPACE/,
    );
    expect(() => assertWritableWorkspacePath(root, join(root, "later.txt"), "pdf_save")).toThrow(
      /outside \$BROWX_WORKSPACE/,
    );
  });

  it("fails closed on dangling symlink chains exceeding 8 hops and symlink loops", () => {
    // 10-hop dangling chain inside the workspace whose final link points outside.
    symlinkSync(join(outside, "escaped.txt"), join(root, "hop10"));
    for (let i = 9; i >= 1; i--) {
      symlinkSync(join(root, `hop${i + 1}`), join(root, `hop${i}`));
    }
    expect(() => assertWritableWorkspacePath(root, join(root, "hop1"), "pdf_save")).toThrow(
      /outside \$BROWX_WORKSPACE/,
    );
    expect(() => assertReadableWorkspacePath(root, join(root, "hop1"), "upload_file")).toThrow(
      /outside \$BROWX_WORKSPACE/,
    );

    // Self-referential dangling symlink loop.
    symlinkSync(join(root, "loop-b"), join(root, "loop-a"));
    symlinkSync(join(root, "loop-a"), join(root, "loop-b"));
    expect(() => assertWritableWorkspacePath(root, join(root, "loop-a"), "pdf_save")).toThrow(
      /outside \$BROWX_WORKSPACE/,
    );
    expect(() => assertReadableWorkspacePath(root, join(root, "loop-a"), "upload_file")).toThrow(
      /outside \$BROWX_WORKSPACE/,
    );
  });

  it("allows a new file under an existing parent, and a link that stays inside", () => {
    mkdirSync(join(root, "shots"));
    symlinkSync(join(root, "shots"), join(root, "alias"));
    expect(resolveWorkspaceWritePath(root, "shots/new/a.png", "t")).toBe(
      join(root, "shots", "new", "a.png"),
    );
    expect(resolveWorkspaceWritePath(root, "alias/a.png", "t")).toBe(join(root, "alias", "a.png"));
  });

  it("keeps the protected-file rules for a path that stays inside", () => {
    expect(() => assertWritableWorkspacePath(root, join(root, "config.json"), "t")).toThrow(
      /only the operator changes/,
    );
    expect(() => assertWritableWorkspacePath(root, join(root, "chrome.profile"), "t")).toThrow(
      /only the operator changes/,
    );
    expect(() => assertWritableWorkspacePath(root, join(root, "chrome.port"), "t")).toThrow(
      /only the operator changes/,
    );
  });

  it("assertWriteStaysInside checks the real path and nothing else", () => {
    symlinkSync(outside, join(root, ".artifacts"));
    expect(() => assertWriteStaysInside(root, join(root, ".artifacts", "s", "a"), "t")).toThrow(
      /outside \$BROWX_WORKSPACE/,
    );
    // Not a protected path: the plain check lets it through.
    expect(() => assertWriteStaysInside(root, join(root, "profile", "x"), "t")).not.toThrow();
  });
});

describe("at-rest key files", () => {
  it("refuses reads and writes of the configured key files, and nothing else", () => {
    const root = join(tmp, "wsk");
    mkdirSync(join(root, "keys"), { recursive: true });
    const current = join(root, "keys", "at-rest.key");
    const old = join(root, "keys", "old.key");
    writeFileSync(current, "x", { mode: 0o600 });
    writeFileSync(old, "x", { mode: 0o600 });
    const env = { BROWX_AT_REST_KEY_FILE: current, BROWX_AT_REST_OLD_KEY_FILES: old };
    for (const p of [current, old]) {
      expect(() => assertReadableWorkspacePath(root, p, "t", env), p).toThrow(
        /refusing to read .*the at-rest key file/,
      );
      expect(() => assertWritableWorkspacePath(root, p, "t", env), p).toThrow(
        /refusing to write .*the at-rest key file/,
      );
    }
    expect(() =>
      assertReadableWorkspacePath(root, join(root, "keys", "other"), "t", env),
    ).not.toThrow();
    expect(() => assertReadableWorkspacePath(root, current, "t", {})).not.toThrow();
  });

  it("a malformed key setting protects nothing here and does not throw", () => {
    const root = join(tmp, "wsm");
    mkdirSync(root);
    expect(() =>
      assertReadableWorkspacePath(root, join(root, "a.txt"), "t", {
        BROWX_AT_REST_KEY_FILE: "relative/key",
      }),
    ).not.toThrow();
  });
});

describe("at-rest key files: entries parsed one by one", () => {
  it("keeps the current key file protected when an old entry is malformed", () => {
    const root = join(tmp, "wsl");
    mkdirSync(root);
    const current = join(root, "current.key");
    writeFileSync(current, "x", { mode: 0o600 });
    const env = {
      BROWX_AT_REST_KEY_FILE: current,
      BROWX_AT_REST_OLD_KEY_FILES: "relative/old.key",
    };
    expect(() => assertReadableWorkspacePath(root, current, "t", env)).toThrow(
      /the at-rest key file/,
    );
  });
});

describe("profile_restore staging directories", () => {
  it("refuses reads and writes in the default profile's staging siblings", () => {
    const root = join(tmp, "wss");
    mkdirSync(root);
    for (const p of [
      ".profile.restore-1-abc/Default/Cookies",
      ".profile.old-1-abc/Default/Cookies",
      ".profile.restore-9",
    ]) {
      expect(() => assertReadableWorkspacePath(root, join(root, p), "t", {}), p).toThrow(
        /refusing to read .*profile_restore staging directory/,
      );
      expect(() => assertWritableWorkspacePath(root, join(root, p), "t", {}), p).toThrow(
        /refusing to write .*profile_restore staging directory/,
      );
    }
    for (const p of [".profilex.old-1/a", "uploads/.profile.old-1", "profile.old-1"])
      expect(() => assertReadableWorkspacePath(root, join(root, p), "t", {}), p).not.toThrow();
  });
});

describe("isSafeName / assertSafeName Windows reserved names and trailing dot/space", () => {
  it("rejects Windows reserved device names and trailing dots or spaces on win32", () => {
    for (const bad of [
      "con",
      "CON",
      "prn",
      "aux",
      "nul",
      "NUL.txt",
      "com1",
      "COM9.json",
      "lpt1",
      "lpt9.dat",
      "report.",
      "report ",
    ]) {
      expect(isSafeName(bad, "win32"), JSON.stringify(bad)).toBe(false);
      expect(() => assertSafeName("artifact", bad, "win32"), JSON.stringify(bad)).toThrow(
        /invalid name/,
      );
    }
    for (const ok of ["console", "nullify", "com10", "lpt0", "report.v1", "snap_1"]) {
      expect(isSafeName(ok, "win32"), JSON.stringify(ok)).toBe(true);
      expect(() => assertSafeName("artifact", ok, "win32"), JSON.stringify(ok)).not.toThrow();
    }
  });

  it("allows legacy POSIX slot and snapshot names such as con, aux, and nul on non-win32", () => {
    for (const posix of ["darwin", "linux"] as const) {
      for (const legacy of ["con", "aux", "nul", "report."]) {
        expect(isSafeName(legacy, posix), `${posix}:${legacy}`).toBe(true);
        expect(() => assertSafeName("slot", legacy, posix), `${posix}:${legacy}`).not.toThrow();
      }
    }
  });
});
