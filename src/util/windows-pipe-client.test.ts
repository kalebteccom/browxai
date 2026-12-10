import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  connectVerifiedWindowsPipe,
  readVerifiedWindowsPipeEndpoint,
  readVerifiedWindowsPipeEndpointSync,
  resolveInstalledWindowsPipeHelper,
  verifyHelperPinSync,
  WINDOWS_PIPE_CLIENT_UNAVAILABLE,
  WINDOWS_PIPE_VERIFIED_MARKER,
} from "./windows-pipe-client.js";
import { formatHardenedWindowsPipeName } from "./windows-pipe.js";
import { serializePipeEndpointJson } from "./windows-pipe-endpoint.js";

const SAMPLE_SID = "S-1-5-21-3623811015-3361044348-30300820-1013";
const DAEMON_PIPE = formatHardenedWindowsPipeName(
  "daemon",
  SAMPLE_SID,
  "0123456789abcdef0123456789abcdef",
);

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function fakePipeChild(): {
  child: ChildProcess;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  killed: () => boolean;
} {
  const ee = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let wasKilled = false;
  const child = Object.assign(ee, {
    stdin,
    stdout,
    stderr,
    killed: false,
    exitCode: null as number | null,
    kill() {
      wasKilled = true;
      (this as { killed: boolean }).killed = true;
      return true;
    },
  }) as unknown as ChildProcess;
  return { child, stdin, stdout, stderr, killed: () => wasKilled };
}

describe("connectVerifiedWindowsPipe", () => {
  it("fails closed when no digest-pinned helper exists and ignores BROWX_DESKTOP_HELPER_PATH", async () => {
    let spawned = false;
    await expect(
      connectVerifiedWindowsPipe(DAEMON_PIPE, {
        env: { BROWX_DESKTOP_HELPER_PATH: "C:\\attacker\\fake-helper.exe" },
        spawn: () => {
          spawned = true;
          return fakePipeChild().child;
        },
      }),
    ).rejects.toThrow(WINDOWS_PIPE_CLIENT_UNAVAILABLE);
    expect(spawned).toBe(false);
  });

  it("pins installed helper by SHA-256 and byte length, rejects symlinks and unpinned releases, and ignores LOCALAPPDATA", () => {
    const dir = mkdtempSync(join(tmpdir(), "browxai-pipe-pin-"));
    tempDirs.push(dir);
    const binDir = join(dir, ".browxai-helpers", "bin");
    mkdirSync(binDir, { recursive: true });
    const binPath = join(binDir, "browxai-desktop-helper.exe");
    const payload = Buffer.from("verified-windows-pipe-helper-binary");
    writeFileSync(binPath, payload);
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const pin = { sha256, bytes: payload.byteLength };

    expect(verifyHelperPinSync(binPath, pin)).toBe(true);
    expect(
      verifyHelperPinSync(binPath, { sha256: "0".repeat(64), bytes: payload.byteLength }),
    ).toBe(false);
    expect(verifyHelperPinSync(binPath, { sha256, bytes: payload.byteLength + 1 })).toBe(false);

    // Symlink at helper path must fail closed (on POSIX; skip symlink creation if platform denies).
    if (process.platform !== "win32") {
      const linkPath = join(dir, "link-helper.exe");
      symlinkSync(binPath, linkPath);
      expect(verifyHelperPinSync(linkPath, pin)).toBe(false);
    }

    // Null pin fails closed even if binary exists at fixed location.
    expect(
      resolveInstalledWindowsPipeHelper({
        home: dir,
        packageRoot: join(dir, "pkg"),
        expectedPin: null,
      }),
    ).toBeUndefined();

    // Matching pin resolves cleanly from fixed OS home path without reading LOCALAPPDATA.
    expect(
      resolveInstalledWindowsPipeHelper({
        home: dir,
        packageRoot: join(dir, "pkg"),
        expectedPin: pin,
      }),
    ).toBe(binPath);
  });

  it("refuses malformed, remote, or traversal pipe paths before spawning anything", async () => {
    let spawned = false;
    await expect(
      connectVerifiedWindowsPipe("\\\\server\\pipe\\browxai", {
        helperBinary: "C:\\helper.exe",
        spawn: () => {
          spawned = true;
          return fakePipeChild().child;
        },
      }),
    ).rejects.toThrow(/refusing to connect/);
    expect(spawned).toBe(false);
  });

  it("scrubs child env, forwards PID and start-time pins, waits for verified marker, and relays data", async () => {
    const fake = fakePipeChild();
    let capturedArgs: readonly string[] = [];
    let capturedEnv: Record<string, string> = {};

    const promise = connectVerifiedWindowsPipe(DAEMON_PIPE, {
      helperBinary: "C:\\Program Files\\Browxai\\browxai-desktop-helper.exe",
      expectedServerPid: 4242,
      expectedServerStartTime: "133800000000000000",
      env: {
        SYSTEMROOT: "C:\\Windows",
        NODE_OPTIONS: "--require evil.js",
        BROWX_OPERATOR_TOKEN: "secret-token",
        AWS_SECRET_ACCESS_KEY: "secret-aws",
      },
      spawn: (_bin, args, env) => {
        capturedArgs = args;
        capturedEnv = env;
        queueMicrotask(() => {
          fake.stderr.write(`${WINDOWS_PIPE_VERIFIED_MARKER}\n`);
        });
        return fake.child;
      },
    });

    const stream = await promise;
    expect(capturedArgs).toEqual([
      "pipe-connect",
      "--pipe",
      DAEMON_PIPE,
      "--expected-pid",
      "4242",
      "--expected-start-time",
      "133800000000000000",
    ]);
    expect(capturedEnv).toEqual({ SYSTEMROOT: "C:\\Windows" });

    const written = new Promise<string>((resolve) => {
      fake.stdin.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8")));
    });
    stream.write('{"jsonrpc":"2.0"}\n');
    expect(await written).toBe('{"jsonrpc":"2.0"}\n');

    const received = new Promise<string>((resolve) => {
      stream.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8")));
    });
    fake.stdout.write('{"ok":true}\n');
    expect(await received).toBe('{"ok":true}\n');

    stream.destroy();
    expect(fake.killed()).toBe(true);
  });

  it("emits end and close promptly on VerifiedHelperPipeStream when helper exits after server close", async () => {
    const fake = fakePipeChild();
    const stream = await connectVerifiedWindowsPipe(DAEMON_PIPE, {
      helperBinary: "C:\\helper.exe",
      spawn: () => {
        queueMicrotask(() => {
          fake.stderr.write(`${WINDOWS_PIPE_VERIFIED_MARKER}\n`);
        });
        return fake.child;
      },
    });

    const closed = new Promise<boolean>((resolve) => {
      let sawEnd = false;
      stream.on("end", () => {
        sawEnd = true;
      });
      stream.on("close", () => resolve(sawEnd));
      stream.resume();
    });

    // Simulate server closing: helper closes stdout and exits cleanly.
    fake.stdout.end();
    fake.child.emit("exit", 0, null);
    fake.child.emit("close", 0, null);

    expect(await closed).toBe(true);
    expect(stream.destroyed).toBe(true);
  });

  it("reads and validates pipe-endpoint.json via pipe-read-endpoint with scrubbed env", async () => {
    const expectedJson = serializePipeEndpointJson({
      version: 1,
      pipe: DAEMON_PIPE,
      pid: 5150,
      processStartTime: "133800000000000000",
      startedAt: "2026-12-10T09:00:00Z",
    });
    let seenArgs: readonly string[] = [];
    let seenEnv: Record<string, string> = {};

    const syncRec = readVerifiedWindowsPipeEndpointSync({
      helperBinary: "C:\\helper.exe",
      endpointPath: "C:\\Users\\alice\\AppData\\Local\\Browxai\\run\\pipe-endpoint.json",
      env: { SYSTEMROOT: "C:\\Windows", NODE_OPTIONS: "--require evil.js" },
      execSync: (_bin, args, env) => {
        seenArgs = args;
        seenEnv = env;
        return `${expectedJson}\n`;
      },
    });
    expect(syncRec).toEqual({
      version: 1,
      pipe: DAEMON_PIPE,
      pid: 5150,
      processStartTime: "133800000000000000",
      startedAt: "2026-12-10T09:00:00Z",
    });
    expect(seenArgs).toEqual([
      "pipe-read-endpoint",
      "--path",
      "C:\\Users\\alice\\AppData\\Local\\Browxai\\run\\pipe-endpoint.json",
    ]);
    expect(seenEnv).toEqual({ SYSTEMROOT: "C:\\Windows" });

    const asyncRec = await readVerifiedWindowsPipeEndpoint({
      helperBinary: "C:\\helper.exe",
      endpointPath: "C:\\Users\\alice\\AppData\\Local\\Browxai\\run\\pipe-endpoint.json",
      execAsync: async () => expectedJson,
    });
    expect(asyncRec?.pid).toBe(5150);

    expect(
      readVerifiedWindowsPipeEndpointSync({
        helperBinary: "C:\\helper.exe",
        execSync: () => {
          throw new Error("stale-endpoint");
        },
      }),
    ).toBeUndefined();
  });

  it("fails closed when server SID/PID verification exits non-zero", async () => {
    const fake = fakePipeChild();
    await expect(
      connectVerifiedWindowsPipe(DAEMON_PIPE, {
        helperBinary: "C:\\helper.exe",
        spawn: () => {
          queueMicrotask(() => {
            fake.stderr.write("windows-app-client-sid-mismatch\n");
            fake.child.emit("exit", 1, null);
          });
          return fake.child;
        },
      }),
    ).rejects.toThrow(/Windows pipe server verification failed/);
  });
});
