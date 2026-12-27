import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildWindowsHelperEnv,
  connectWindowsHelper,
  resolveVerifiedWindowsHelper,
  validateWindowsPipePath,
  WINDOWS_HELPER_ALLOWED_ENV,
  windowsHelperPipePath,
  windowsPipeNameForUser,
  windowsPipeNameWithNonce,
} from "./connect-windows.js";
import { connectorFor } from "./desktop-connect.js";
import { DESKTOP_CODES, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";
import { missingHelper } from "./desktop-launch.js";
import { defaultDesktop, fakeHelper } from "./__fixtures__/fake-helper.js";
import { helperPaths } from "./helper-layout.js";
import type { WindowsAclDeps } from "./helper-windows-acl.js";

const TEST_WIN_SID = "S-1-5-21-1111111111-2222222222-3333333333-1001";
const safeWindowsAcl: WindowsAclDeps = {
  currentUserSid: TEST_WIN_SID,
  execTool: (_file, args) =>
    `${args[0]!} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\r\n    BUILTIN\\Administrators:(OI)(CI)(F)\r\n    ${TEST_WIN_SID}:(F)\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`,
};

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "browxai-win-connect-"));
  tempDirs.push(dir);
  return dir;
}

describe("connect-windows", () => {
  it("derives safe Windows named pipe paths and validates traversal and control chars", () => {
    expect(windowsPipeNameForUser("Alice.Dev")).toBe("\\\\.\\pipe\\browxai-desktop-alice.dev");
    expect(windowsPipeNameForUser("CORP\\Bob")).toBe("\\\\.\\pipe\\browxai-desktop-corp_bob");
    expect(() => windowsPipeNameForUser("")).toThrow(/^windows-app-pipe-error: /);
    expect(() => windowsPipeNameForUser("...")).toThrow(/^windows-app-pipe-error: /);

    expect(windowsPipeNameWithNonce("a1b2c3d4e5f6")).toBe(
      "\\\\.\\pipe\\browxai-desktop-a1b2c3d4e5f6",
    );
    expect(() => windowsPipeNameWithNonce("short")).toThrow(/^windows-app-pipe-error: /);
    expect(() => windowsPipeNameWithNonce("bad/nonce123")).toThrow(/^windows-app-pipe-error: /);

    expect(() => validateWindowsPipePath("\\\\server\\pipe\\browxai-desktop-x")).toThrow(
      /^windows-app-pipe-error: /,
    );
    expect(() => validateWindowsPipePath("\\\\.\\pipe\\a\\b")).toThrow(/^windows-app-pipe-error: /);
    expect(() => validateWindowsPipePath("\\\\.\\pipe\\..")).toThrow(/^windows-app-pipe-error: /);
    expect(() => validateWindowsPipePath("\\\\.\\pipe\\browxai\x00evil")).toThrow(
      /^windows-app-pipe-error: /,
    );
  });

  it("honours BROWX_DESKTOP_HELPER_PIPE override and falls back to USERNAME", () => {
    expect(windowsHelperPipePath({ BROWX_DESKTOP_HELPER_PIPE: "\\\\.\\pipe\\browxai-test" })).toBe(
      "\\\\.\\pipe\\browxai-test",
    );
    expect(windowsHelperPipePath({ USERNAME: "Tester" })).toBe(
      "\\\\.\\pipe\\browxai-desktop-tester",
    );
  });

  it("forwards only allowlisted environment variables to a spawned helper", () => {
    const childEnv = buildWindowsHelperEnv({
      SYSTEMROOT: "C:\\Windows",
      USERNAME: "Alice",
      BROWX_DESKTOP_HUMAN_IDLE_MS: "2000",
      AWS_SECRET_ACCESS_KEY: "should-never-forward",
      OPENAI_API_KEY: "secret",
    });
    expect(childEnv).toEqual({
      SYSTEMROOT: "C:\\Windows",
      USERNAME: "Alice",
      BROWX_DESKTOP_HUMAN_IDLE_MS: "2000",
    });
    expect(
      Object.keys(childEnv).every((k) => WINDOWS_HELPER_ALLOWED_ENV.includes(k as never)),
    ).toBe(true);
  });

  it("ignores unpinned BROWX_DESKTOP_HELPER_PATH and requires pinned SHA-256 digest", async () => {
    const dir = makeTempDir();
    const bin = join(dir, "browxai-desktop-helper.exe");
    writeFileSync(bin, "fake-windows-helper-binary");

    // 1. Unpinned BROWX_DESKTOP_HELPER_PATH env override is ignored and fails closed.
    await expect(
      resolveVerifiedWindowsHelper({
        ctx: {
          env: { BROWX_DESKTOP_HELPER_PATH: bin },
          home: dir,
          platform: "win32",
          uid: undefined,
        },
        arch: "x64",
        pins: { "linux-x64": null, "linux-arm64": null, "win32-x64": null },
      }),
    ).rejects.toThrow(/^windows-app-helper-missing: /);

    // 2. Empty pin refuses cleanly with windows-app-helper-missing.
    await expect(
      resolveVerifiedWindowsHelper({
        ctx: { env: {}, home: dir, platform: "win32", uid: undefined },
        arch: "x64",
        pins: { "linux-x64": null, "linux-arm64": null, "win32-x64": null },
      }),
    ).rejects.toThrow(/^windows-app-helper-missing: /);

    // 3. Pinned binary checks SHA-256 digest and refuses on mismatch.
    const helperDir = join(dir, ".browxai-helpers");
    const paths = helperPaths(helperDir, "win32");
    mkdirSync(paths.bin, { recursive: true });
    const payload = Buffer.from("verified-windows-helper");
    writeFileSync(paths.binary, payload);
    const sha256 = createHash("sha256").update(payload).digest("hex");

    const verified = await resolveVerifiedWindowsHelper({
      ctx: {
        env: { BROWX_DESKTOP_HELPER_DIR: helperDir },
        home: dir,
        platform: "win32",
        uid: undefined,
        windowsAcl: safeWindowsAcl,
      },
      arch: "x64",
      pins: {
        "linux-x64": null,
        "linux-arm64": null,
        "win32-x64": {
          version: "0.1.0",
          url: "https://github.com/kalebteccom/browxai/releases/download/v0.1.0/helper.exe",
          sha256,
          bytes: payload.length,
        },
      },
    });
    expect(verified).toBe(paths.binary);

    // 4. Unsafe NTFS ACL on the helper directory or binary refuses before spawn.
    await expect(
      resolveVerifiedWindowsHelper({
        ctx: {
          env: { BROWX_DESKTOP_HELPER_DIR: helperDir },
          home: dir,
          platform: "win32",
          uid: undefined,
          windowsAcl: {
            currentUserSid: TEST_WIN_SID,
            execTool: (_file, args) =>
              `${args[0]!} ${TEST_WIN_SID}:(F)\r\n    Everyone:(M)\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`,
          },
        },
        arch: "x64",
        pins: {
          "linux-x64": null,
          "linux-arm64": null,
          "win32-x64": {
            version: "0.1.0",
            url: "https://github.com/kalebteccom/browxai/releases/download/v0.1.0/helper.exe",
            sha256,
            bytes: payload.length,
          },
        },
      }),
    ).rejects.toThrow(/^desktop-helper-unsafe-path: .*windows-acl-unsafe-principal/);

    await expect(
      resolveVerifiedWindowsHelper({
        ctx: {
          env: { BROWX_DESKTOP_HELPER_DIR: helperDir },
          home: dir,
          platform: "win32",
          uid: undefined,
          windowsAcl: safeWindowsAcl,
        },
        arch: "x64",
        pins: {
          "linux-x64": null,
          "linux-arm64": null,
          "win32-x64": {
            version: "0.1.0",
            url: "https://github.com/kalebteccom/browxai/releases/download/v0.1.0/helper.exe",
            sha256: "0".repeat(64),
            bytes: payload.length,
          },
        },
      }),
    ).rejects.toThrow(/^desktop-helper-digest-mismatch: /);
  });

  it("spawns digest-pinned Windows helper on a per-session nonce pipe and kills child on close", async () => {
    const dir = makeTempDir();
    const helperDir = join(dir, ".browxai-helpers");
    const paths = helperPaths(helperDir, "win32");
    mkdirSync(paths.bin, { recursive: true });
    const payload = Buffer.from("pinned-windows-helper-stub");
    writeFileSync(paths.binary, payload);
    const sha256 = createHash("sha256").update(payload).digest("hex");

    const desk = defaultDesktop();
    desk.hello.platform = "windows";
    desk.hello.osVersion = "10.0.22631";
    const { transport } = fakeHelper(desk);

    let spawnedBinary = "";
    let spawnedArgs: readonly string[] = [];
    let spawnedEnv: Record<string, string> = {};
    let killed = false;
    const fakeChild = Object.assign(new EventEmitter(), {
      killed: false,
      exitCode: null,
      kill: () => {
        killed = true;
        return true;
      },
    }) as unknown as ChildProcess;

    const seenPipes: string[] = [];
    const driver = await connectWindowsHelper({
      ctx: {
        env: {
          BROWX_DESKTOP_HELPER_DIR: helperDir,
          USERNAME: "Alice",
          SECRET_VAR: "do-not-pass",
        },
        home: dir,
        platform: "win32",
        uid: undefined,
        windowsAcl: safeWindowsAcl,
      },
      arch: "x64",
      pins: {
        "linux-x64": null,
        "linux-arm64": null,
        "win32-x64": {
          version: "0.1.0",
          url: "https://github.com/kalebteccom/browxai/releases/download/v0.1.0/helper.exe",
          sha256,
          bytes: payload.length,
        },
      },
      nonce: "deadbeef1234",
      spawn: (binary, args, env) => {
        spawnedBinary = binary;
        spawnedArgs = args;
        spawnedEnv = env;
        // Must spawn a private staged copy (not the mutable source path) with verified bytes.
        expect(binary).not.toBe(paths.binary);
        expect(readFileSync(binary)).toEqual(payload);
        return fakeChild;
      },
      connectPipe: async (pipePath) => {
        seenPipes.push(pipePath);
        return transport;
      },
    });
    try {
      expect(spawnedBinary).not.toBe(paths.binary);
      expect(spawnedArgs).toEqual(["--socket", "\\\\.\\pipe\\browxai-desktop-deadbeef1234"]);
      expect(spawnedEnv).toEqual({ USERNAME: "Alice" });
      expect(seenPipes).toEqual(["\\\\.\\pipe\\browxai-desktop-deadbeef1234"]);
      const hello = await driver.hello();
      expect(hello.platform).toBe("windows");
    } finally {
      await driver.close();
    }
    expect(killed).toBe(true);
    expect(existsSync(spawnedBinary)).toBe(false);
  });

  it("connects over an injected standing pipe and exchanges hello and refusal codes", async () => {
    const desk = defaultDesktop();
    desk.hello.platform = "windows";
    desk.hello.osVersion = "10.0.22631";
    const { helper, transport } = fakeHelper(desk);
    helper.refuse("captureWindow", DESKTOP_EXTRA_CODES.windowsCaptureFailed, "window minimized");
    helper.refuse("windows", DESKTOP_CODES.windowsElevatedTarget, "target runs elevated");

    const seenPipes: string[] = [];
    const driver = await connectWindowsHelper({
      pipePath: "\\\\.\\pipe\\browxai-desktop-tester",
      connectPipe: async (pipePath) => {
        seenPipes.push(pipePath);
        return transport;
      },
    });
    try {
      expect(seenPipes).toEqual(["\\\\.\\pipe\\browxai-desktop-tester"]);
      const hello = await driver.hello();
      expect(hello.platform).toBe("windows");
      expect(hello.osVersion).toBe("10.0.22631");
      await expect(driver.captureWindow("9001")).rejects.toThrow(/^windows-app-capture-failed: /);
      await expect(driver.windows(100)).rejects.toThrow(/^windows-app-elevated-target: /);
    } finally {
      await driver.close();
    }
  });

  it("refuses with windows-app-helper-missing when the pipe cannot be reached", async () => {
    await expect(
      connectWindowsHelper({
        pipePath: "\\\\.\\pipe\\browxai-desktop-missing",
        connectPipe: async () => {
          const err = new Error("ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        },
      }),
    ).rejects.toThrow(/^windows-app-helper-missing: /);
  });

  it("wires connectorFor('windows-app') to connectWindowsHelper instead of missingHelper", () => {
    expect(connectorFor("windows-app")).not.toBe(missingHelper);
  });
});
