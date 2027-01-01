import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pinFor } from "./helper-pins-data.js";
import {
  connectVerifiedWindowsPipe,
  isValidWindowsPipeHelperPin,
  PIPE_CLOSE_GRACE_MS,
  PACKAGED_WINDOWS_HELPER_REL_PATH,
  readVerifiedWindowsPipeEndpoint,
  readVerifiedWindowsPipeEndpointSync,
  resolveInstalledWindowsPipeHelper,
  stageVerifiedHelperBinarySync,
  verifyHelperPinSync,
  WINDOWS_PIPE_CLIENT_UNAVAILABLE,
  WINDOWS_PIPE_HELPER_PIN,
  WINDOWS_PIPE_VERIFIED_MARKER,
  type WindowsPipeHelperPin,
} from "./windows-pipe-client.js";
import { STAGED_DESKTOP_HELPER_REL_PATH } from "../../scripts/windows/verify-msix-payload.mjs";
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
  vi.useRealTimers();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function createPinnedHelperFixture(): {
  dir: string;
  binPath: string;
  payload: Buffer;
  pin: WindowsPipeHelperPin;
} {
  const dir = mkdtempSync(join(tmpdir(), "browxai-pipe-pin-"));
  tempDirs.push(dir);
  const binDir = join(dir, ".browxai-helpers", "bin");
  mkdirSync(binDir, { recursive: true });
  const binPath = join(binDir, "browxai-desktop-helper.exe");
  const payload = Buffer.from("verified-windows-pipe-helper-binary");
  writeFileSync(binPath, payload);
  const sha256 = createHash("sha256").update(payload).digest("hex");
  return { dir, binPath, payload, pin: { sha256, bytes: payload.byteLength } };
}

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
  it("derives WINDOWS_PIPE_HELPER_PIN from the single canonical pinFor('win32', 'x64') table and validates pin format", () => {
    // Release step (RFC 0027): build browxai-desktop-helper.exe on Windows CI,
    // attest SLSA provenance, and paste its SHA-256 + byte length into
    // `HELPER_PINS["win32-x64"]` in `src/util/helper-pins-data.ts`.
    expect(WINDOWS_PIPE_HELPER_PIN).toBe(pinFor("win32", "x64"));
    if (WINDOWS_PIPE_HELPER_PIN !== null) {
      expect(isValidWindowsPipeHelperPin(WINDOWS_PIPE_HELPER_PIN)).toBe(true);
    }
    expect(isValidWindowsPipeHelperPin({ sha256: "not-hex", bytes: 10 })).toBe(false);
    expect(isValidWindowsPipeHelperPin({ sha256: "a".repeat(64), bytes: 0 })).toBe(false);
    expect(isValidWindowsPipeHelperPin({ sha256: "a".repeat(64), bytes: -1 })).toBe(false);
    expect(isValidWindowsPipeHelperPin({ sha256: "a".repeat(64), bytes: 128 })).toBe(true);
  });

  it("fails closed when expectedPin is missing even if helperBinary is explicitly provided, and ignores BROWX_DESKTOP_HELPER_PATH", async () => {
    const { binPath } = createPinnedHelperFixture();
    let spawned = false;
    await expect(
      connectVerifiedWindowsPipe(DAEMON_PIPE, {
        helperBinary: binPath,
        expectedPin: null,
        env: { BROWX_DESKTOP_HELPER_PATH: binPath },
        spawn: () => {
          spawned = true;
          return fakePipeChild().child;
        },
      }),
    ).rejects.toThrow(WINDOWS_PIPE_CLIENT_UNAVAILABLE);
    expect(spawned).toBe(false);
  });

  it("fails closed on digest mismatch before spawning anything", async () => {
    const { binPath, pin } = createPinnedHelperFixture();
    let spawned = false;
    await expect(
      connectVerifiedWindowsPipe(DAEMON_PIPE, {
        helperBinary: binPath,
        expectedPin: { sha256: "0".repeat(64), bytes: pin.bytes },
        spawn: () => {
          spawned = true;
          return fakePipeChild().child;
        },
      }),
    ).rejects.toThrow(WINDOWS_PIPE_CLIENT_UNAVAILABLE);
    expect(spawned).toBe(false);
  });

  it("pins installed helper by SHA-256 and byte length, rejects symlinks and unpinned releases, and ignores LOCALAPPDATA", () => {
    const { dir, binPath, payload, pin } = createPinnedHelperFixture();

    expect(verifyHelperPinSync(binPath, pin)).toBe(true);
    expect(
      verifyHelperPinSync(binPath, { sha256: "0".repeat(64), bytes: payload.byteLength }),
    ).toBe(false);
    expect(
      verifyHelperPinSync(binPath, { sha256: pin.sha256, bytes: payload.byteLength + 1 }),
    ).toBe(false);

    if (process.platform !== "win32") {
      const linkPath = join(dir, "link-helper.exe");
      symlinkSync(binPath, linkPath);
      expect(verifyHelperPinSync(linkPath, pin)).toBe(false);
    }

    expect(
      resolveInstalledWindowsPipeHelper({
        home: dir,
        packageRoot: join(dir, "pkg"),
        expectedPin: null,
      }),
    ).toBeUndefined();

    expect(
      resolveInstalledWindowsPipeHelper({
        home: dir,
        packageRoot: join(dir, "pkg"),
        expectedPin: pin,
      }),
    ).toBe(binPath);

    const staged = stageVerifiedHelperBinarySync(binPath, pin);
    expect(staged).toBeDefined();
    expect(staged!.path).not.toBe(binPath);
    expect(readFileSync(staged!.path)).toEqual(payload);
    expect(verifyHelperPinSync(staged!.path, pin)).toBe(true);
    staged!.cleanup();
    expect(existsSync(staged!.path)).toBe(false);
  });

  it("resolves the MSIX staged helper path matching verify-msix-payload from both package root and Resources/app", () => {
    expect(PACKAGED_WINDOWS_HELPER_REL_PATH).toBe(STAGED_DESKTOP_HELPER_REL_PATH);
    expect(PACKAGED_WINDOWS_HELPER_REL_PATH).toBe("Resources/helpers/browxai-desktop-helper.exe");

    const msixRoot = mkdtempSync(join(tmpdir(), "browxai-msix-helper-"));
    tempDirs.push(msixRoot);
    const emptyHome = mkdtempSync(join(tmpdir(), "browxai-empty-home-"));
    tempDirs.push(emptyHome);

    const stagedHelper = join(msixRoot, ...PACKAGED_WINDOWS_HELPER_REL_PATH.split("/"));
    mkdirSync(join(msixRoot, "Resources", "helpers"), { recursive: true });
    mkdirSync(join(msixRoot, "Resources", "app"), { recursive: true });
    const payload = Buffer.from("msix-bundled-desktop-helper-binary");
    writeFileSync(stagedHelper, payload);
    const pin: WindowsPipeHelperPin = {
      sha256: createHash("sha256").update(payload).digest("hex"),
      bytes: payload.byteLength,
    };

    // Direct MSIX package root lookup
    expect(
      resolveInstalledWindowsPipeHelper({
        home: emptyHome,
        packageRoot: msixRoot,
        expectedPin: pin,
      }),
    ).toBe(stagedHelper);

    // Bundled Node CLI lookup (pkgRoot = <msixRoot>/Resources/app)
    expect(
      resolveInstalledWindowsPipeHelper({
        home: emptyHome,
        packageRoot: join(msixRoot, "Resources", "app"),
        expectedPin: pin,
      }),
    ).toBe(stagedHelper);
  });

  it("refuses malformed, remote, or traversal pipe paths before spawning anything", async () => {
    const { binPath, pin } = createPinnedHelperFixture();
    let spawned = false;
    await expect(
      connectVerifiedWindowsPipe("\\\\server\\pipe\\browxai", {
        helperBinary: binPath,
        expectedPin: pin,
        spawn: () => {
          spawned = true;
          return fakePipeChild().child;
        },
      }),
    ).rejects.toThrow(/refusing to connect/);
    expect(spawned).toBe(false);
  });

  it("stages verified helper copy, scrubs child env, forwards PID and start-time pins, and relays data", async () => {
    const { binPath, payload, pin } = createPinnedHelperFixture();
    const fake = fakePipeChild();
    let spawnedBinary = "";
    let capturedArgs: readonly string[] = [];
    let capturedEnv: Record<string, string> = {};

    const promise = connectVerifiedWindowsPipe(DAEMON_PIPE, {
      helperBinary: binPath,
      expectedPin: pin,
      expectedServerPid: 4242,
      expectedServerStartTime: "133800000000000000",
      env: {
        SYSTEMROOT: "C:\\Windows",
        NODE_OPTIONS: "--require evil.js",
        BROWX_OPERATOR_TOKEN: "secret-token",
        AWS_SECRET_ACCESS_KEY: "secret-aws",
      },
      spawn: (bin, args, env) => {
        spawnedBinary = bin;
        capturedArgs = args;
        capturedEnv = env;
        // Staged copy must exist at a different private path with identical verified bytes.
        expect(bin).not.toBe(binPath);
        expect(readFileSync(bin)).toEqual(payload);
        queueMicrotask(() => {
          fake.stderr.write(`${WINDOWS_PIPE_VERIFIED_MARKER}\n`);
        });
        return fake.child;
      },
    });

    const stream = await promise;
    expect(spawnedBinary).not.toBe(binPath);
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
    expect(existsSync(spawnedBinary)).toBe(false);
  });

  it("emits end and close promptly on VerifiedHelperPipeStream when helper exits after server close", async () => {
    const { binPath, pin } = createPinnedHelperFixture();
    const fake = fakePipeChild();
    const stream = await connectVerifiedWindowsPipe(DAEMON_PIPE, {
      helperBinary: binPath,
      expectedPin: pin,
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

    fake.stdout.end();
    fake.child.emit("exit", 0, null);
    fake.child.emit("close", 0, null);

    expect(await closed).toBe(true);
    expect(stream.destroyed).toBe(true);
  });

  /** A verified stream over `fake`. */
  const connectTo = (fake: ReturnType<typeof fakePipeChild>) => {
    const { binPath, pin } = createPinnedHelperFixture();
    return connectVerifiedWindowsPipe(DAEMON_PIPE, {
      helperBinary: binPath,
      expectedPin: pin,
      spawn: () => {
        queueMicrotask(() => fake.stderr.write(`${WINDOWS_PIPE_VERIFIED_MARKER}\n`));
        return fake.child;
      },
    });
  };

  it("delivers output that arrives after the helper exited", async () => {
    const fake = fakePipeChild();
    const stream = await connectTo(fake);
    const received: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => received.push(chunk));
    const ended = new Promise<void>((resolve) => stream.once("end", resolve));
    fake.child.emit("exit", 0, null);
    fake.stdout.end("last line\n");
    await ended;
    expect(Buffer.concat(received).toString("utf8")).toBe("last line\n");
    fake.child.emit("close", 0, null);
  });

  it("stops the helper a grace period after this side ended, once its writes are out", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fake = fakePipeChild();
    const stream = await connectTo(fake);
    await new Promise<void>((resolve) => stream.end("bye\n", () => resolve()));
    expect(String(fake.stdin.read())).toBe("bye\n");
    vi.advanceTimersByTime(PIPE_CLOSE_GRACE_MS - 1);
    expect(fake.killed()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(stream.destroyed).toBe(true);
    expect(fake.killed()).toBe(true);
  });

  it("reads and validates pipe-endpoint.json via staged pipe-read-endpoint with scrubbed env", async () => {
    const { binPath, pin } = createPinnedHelperFixture();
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
      helperBinary: binPath,
      expectedPin: pin,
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
      helperBinary: binPath,
      expectedPin: pin,
      endpointPath: "C:\\Users\\alice\\AppData\\Local\\Browxai\\run\\pipe-endpoint.json",
      execAsync: async () => expectedJson,
    });
    expect(asyncRec?.pid).toBe(5150);

    expect(
      readVerifiedWindowsPipeEndpointSync({
        helperBinary: binPath,
        expectedPin: pin,
        execSync: () => {
          throw new Error("stale-endpoint");
        },
      }),
    ).toBeUndefined();
  });

  it("fails closed when server SID/PID verification exits non-zero", async () => {
    const { binPath, pin } = createPinnedHelperFixture();
    const fake = fakePipeChild();
    await expect(
      connectVerifiedWindowsPipe(DAEMON_PIPE, {
        helperBinary: binPath,
        expectedPin: pin,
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

  it("rejects invalid expectedServerPid values outside 1..0xffffffff", async () => {
    const { binPath, pin } = createPinnedHelperFixture();
    for (const badPid of [0, -1, 1.5, 0x1_0000_0000, Number.NaN]) {
      await expect(
        connectVerifiedWindowsPipe(DAEMON_PIPE, {
          helperBinary: binPath,
          expectedPin: pin,
          expectedServerPid: badPid,
          spawn: () => fakePipeChild().child,
        }),
      ).rejects.toThrow(/expectedServerPid/);
    }
  });

  it("drains stderr after verification and forwards synchronous stdin.write errors to callback", async () => {
    const { binPath, pin } = createPinnedHelperFixture();
    const fake = fakePipeChild();
    const stream = await connectVerifiedWindowsPipe(DAEMON_PIPE, {
      helperBinary: binPath,
      expectedPin: pin,
      timeoutMs: Number.NaN,
      spawn: () => {
        queueMicrotask(() => {
          fake.stderr.write(`${WINDOWS_PIPE_VERIFIED_MARKER}\n`);
        });
        return fake.child;
      },
    });
    expect(fake.stderr.readableFlowing).toBe(true);
    stream.on("error", () => undefined);
    fake.stdin.write = (() => {
      throw new Error("sync write boom");
    }) as typeof fake.stdin.write;
    const writeErr = await new Promise<Error | null>((resolveErr) => {
      stream.write("hello", (err) => resolveErr(err ?? null));
    });
    expect(writeErr?.message).toContain("sync write boom");
    stream.destroy();
  });
});
