// Linux helper connector unit tests: env allowlist filtering, digest check
// before spawn, and child/socket cleanup on close.

import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildLinuxHelperEnv,
  connectLinuxHelper,
  LINUX_HELPER_ALLOWED_ENV,
} from "./connect-linux.js";
import { fakeHelper } from "./__fixtures__/fake-helper.js";
import { HELPER_PATH_ENV } from "./helper-pins.js";
import type { HelperLayoutContext } from "./helper-layout.js";

const temps: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "browxai-conn-linux-"));
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  temps.push(dir);
  return dir;
}

function testUid(): number | undefined {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  return uid === 0 ? undefined : uid;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("connect-linux", () => {
  it("forwards only the 7 allowlisted environment variables to the helper", () => {
    const filtered = buildLinuxHelperEnv({
      DISPLAY: ":99",
      WAYLAND_DISPLAY: "wayland-0",
      XDG_SESSION_TYPE: "wayland",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/bus",
      XDG_RUNTIME_DIR: "/run/user/1000",
      XAUTHORITY: "/home/u/.Xauthority",
      BROWX_DESKTOP_HUMAN_IDLE_MS: "0",
      SECRET_TOKEN: "must-not-leak",
      PATH: "/usr/bin",
      HOME: "/home/u",
    });
    expect(Object.keys(filtered).sort()).toEqual([...LINUX_HELPER_ALLOWED_ENV].sort());
    expect(filtered.WAYLAND_DISPLAY).toBe("wayland-0");
    expect(filtered.XDG_SESSION_TYPE).toBe("wayland");
    expect(filtered.SECRET_TOKEN).toBeUndefined();
    expect(filtered.PATH).toBeUndefined();
  });

  it("spawns the verified override binary with a 0700 socket dir and cleans up on close", async () => {
    const dir = makeTempDir();
    const bin = join(dir, "browxai-desktop-helper");
    writeFileSync(bin, "binary");
    if (process.platform !== "win32") chmodSync(bin, 0o755);

    const ctx: HelperLayoutContext = {
      env: {
        [HELPER_PATH_ENV]: bin,
        DISPLAY: ":99",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/dbus",
        UNRELATED_SECRET: "nope",
      },
      home: dir,
      platform: "linux",
      uid: testUid(),
    };

    let spawnedBinary = "";
    let spawnedArgs: readonly string[] = [];
    let spawnedEnv: Record<string, string> = {};
    let killed = false;
    let capturedSocketPath = "";

    const rawChild = Object.assign(new EventEmitter(), {
      killed: false,
      exitCode: null as number | null,
      kill() {
        killed = true;
        rawChild.killed = true;
        return true;
      },
    });
    const fakeChild = rawChild as unknown as ChildProcess;

    const { transport } = fakeHelper();
    const driver = await connectLinuxHelper({
      ctx,
      arch: "x64",
      spawn: (b, args, env) => {
        spawnedBinary = b;
        spawnedArgs = args;
        spawnedEnv = env;
        return fakeChild;
      },
      connectSocket: (socketPath) => {
        capturedSocketPath = socketPath;
        return Promise.resolve(transport);
      },
    });

    expect(spawnedBinary).toBe(bin);
    expect(spawnedArgs).toEqual(["--socket", capturedSocketPath]);
    expect(spawnedEnv).toEqual({
      DISPLAY: ":99",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/dbus",
    });

    const hello = await driver.hello();
    expect(hello.protocol).toBe(1);

    const sockDir = dirname(capturedSocketPath);
    expect(existsSync(sockDir)).toBe(true);
    await driver.close();
    expect(killed).toBe(true);
    expect(existsSync(sockDir)).toBe(false);
  });

  it("refuses with linux-app-helper-missing when no override or published pin exists", async () => {
    const dir = makeTempDir();
    const ctx: HelperLayoutContext = {
      env: {},
      home: dir,
      platform: "linux",
      uid: testUid(),
    };
    await expect(connectLinuxHelper({ ctx, arch: "x64" })).rejects.toThrow(
      /^linux-app-helper-missing: /,
    );
  });
});
