import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatHardenedWindowsPipeName } from "../util/windows-pipe.js";
import { WINDOWS_PIPE_VERIFIED_MARKER } from "../util/windows-pipe-client.js";
import {
  assertOwnSocket,
  connectOwnSocket,
  isPipePath,
  SocketGuardError,
  type SocketGuardDeps,
} from "./socket-guard.js";

/** A stat result with only what the guard reads. */
function fakeStat(over: {
  socket?: boolean;
  symlink?: boolean;
  uid?: number;
  mode?: number;
}): Stats {
  return {
    isSocket: () => over.socket ?? true,
    isSymbolicLink: () => over.symlink ?? false,
    uid: over.uid ?? 501,
    mode: over.mode ?? 0o140600,
  } as unknown as Stats;
}

const deps = (stat: Stats, over: Partial<SocketGuardDeps> = {}): SocketGuardDeps => ({
  lstat: () => stat,
  uid: () => 501,
  platform: "linux",
  ...over,
});

describe("assertOwnSocket", () => {
  it("refuses empty or NUL-containing paths before touching the filesystem", () => {
    const never = (): Stats => {
      throw new Error("lstat must not be called");
    };
    for (const bad of ["", "/tmp/bad\0.sock"]) {
      expect(() => assertOwnSocket(bad, deps(fakeStat({}), { lstat: never }))).toThrow(
        SocketGuardError,
      );
    }
  });

  it("passes a socket owned by this user at mode 600", () => {
    expect(() => assertOwnSocket("/run/b.sock", deps(fakeStat({})))).not.toThrow();
  });

  it.each([
    ["a symbolic link", fakeStat({ symlink: true, socket: false }), "is a symbolic link"],
    ["a regular file", fakeStat({ socket: false }), "is not a socket"],
    ["another user's socket", fakeStat({ uid: 0 }), "owned by another user (uid 0)"],
    ["a group-writable socket", fakeStat({ mode: 0o140660 }), "has mode 660"],
    ["a world-readable socket", fakeStat({ mode: 0o140604 }), "has mode 604"],
    ["a socket at the default mode", fakeStat({ mode: 0o140755 }), "has mode 755"],
  ])("refuses %s and says why", (_what, stat, reason) => {
    const check = () => assertOwnSocket("/run/b.sock", deps(stat));
    expect(check).toThrow(SocketGuardError);
    expect(check).toThrow(reason);
    expect(check).toThrow("refusing to connect: /run/b.sock");
  });

  it("throws the lstat error as is when nothing is at the path", () => {
    const missing = Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
    const check = () =>
      assertOwnSocket(
        "/run/none.sock",
        deps(fakeStat({}), {
          lstat: () => {
            throw missing;
          },
        }),
      );
    expect(check).toThrow(missing);
    expect(check).not.toThrow(SocketGuardError);
  });

  it("does not check a pipe path, any path on Windows, or a platform with no user id", () => {
    const never = (): Stats => {
      throw new Error("lstat must not be called");
    };
    const bad = fakeStat({ socket: false });
    expect(() =>
      assertOwnSocket("\\\\.\\pipe\\browxai", deps(bad, { lstat: never })),
    ).not.toThrow();
    expect(() =>
      assertOwnSocket("C:\\b.sock", deps(bad, { lstat: never, platform: "win32" })),
    ).not.toThrow();
    expect(() =>
      assertOwnSocket("/run/b.sock", deps(bad, { lstat: never, uid: () => undefined })),
    ).not.toThrow();
  });

  it("recognises Windows pipe names and rejects malformed/traversal pipes", () => {
    expect(isPipePath("\\\\.\\pipe\\browxai")).toBe(true);
    expect(isPipePath("//./pipe/browxai")).toBe(true);
    expect(isPipePath("/tmp/browxai.sock")).toBe(false);

    for (const bad of [
      "\\\\.\\pipe\\",
      "\\\\.\\pipe\\a\\b",
      "\\\\.\\pipe\\..",
      "\\\\.\\pipe\\bad\x00pipe",
    ]) {
      expect(() => assertOwnSocket(bad, deps(fakeStat({})))).toThrow(SocketGuardError);
    }
  });

  it("refuses connectOwnSocket on a Windows pipe when no verified native pipe client is present", async () => {
    await expect(
      connectOwnSocket(
        "\\\\.\\pipe\\browxai-daemon-0123456789abcdef-0123456789abcdef0123456789abcdef",
        {
          windowsPipe: { env: {} },
        },
      ),
    ).rejects.toThrow(SocketGuardError);
  });
});

describe.skipIf(process.platform === "win32")("connectOwnSocket against real files", () => {
  let dir: string;
  let path: string;
  let server: Server;
  let accepted: number;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "browx-guard-"));
    path = join(dir, "d.sock");
    accepted = 0;
    server = createServer((socket) => {
      accepted++;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    chmodSync(path, 0o600);
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it("connects to a socket this user owns at mode 600 and removes the connect error listener", async () => {
    const socket = await connectOwnSocket(path);
    expect(socket.destroyed).toBe(false);
    expect(socket.listenerCount("error")).toBe(0);
    socket.destroy();
    await vi.waitFor(
      () => {
        expect(accepted).toBe(1);
      },
      { timeout: 2_000, interval: 5 },
    );
  });

  it("refuses a socket that group or others can reach, and opens no connection", async () => {
    chmodSync(path, 0o666);
    await expect(connectOwnSocket(path)).rejects.toThrow(SocketGuardError);
    await expect(connectOwnSocket(path)).rejects.toThrow("has mode 666");
    // Negative window: confirm the server accepts no connection within 20 ms after mode refusal.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(accepted).toBe(0);
  });

  it("refuses a symbolic link to the socket", async () => {
    const link = join(dir, "link.sock");
    symlinkSync(path, link);
    await expect(connectOwnSocket(link)).rejects.toThrow("is a symbolic link");
    // Negative window: confirm the server accepts no connection within 20 ms after symlink refusal.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(accepted).toBe(0);
  });

  it("refuses a regular file", async () => {
    const file = join(dir, "plain");
    writeFileSync(file, "");
    await expect(connectOwnSocket(file)).rejects.toThrow("is not a socket");
  });

  it("rejects with ENOENT when nothing is at the path", async () => {
    await expect(connectOwnSocket(join(dir, "none.sock"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});

describe("connectOwnSocket Windows named-pipe endpoint pinning", () => {
  const sampleSid = "S-1-5-21-3623811015-3361044348-30300820-1013";
  const endpointPipe = formatHardenedWindowsPipeName(
    "daemon",
    sampleSid,
    "0123456789abcdef0123456789abcdef",
  );
  const otherPipe = formatHardenedWindowsPipeName(
    "daemon",
    sampleSid,
    "fedcba9876543210fedcba9876543210",
  );

  it("matches Windows endpoint pipe case-insensitively and auto-pins PID and processStartTime", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "browxai-sg-pin-"));
    try {
      const binDir = join(tmp, ".browxai-helpers", "bin");
      mkdirSync(binDir, { recursive: true });
      const binPath = join(binDir, "browxai-desktop-helper.exe");
      const payload = Buffer.from("pinned-helper");
      writeFileSync(binPath, payload);
      const pin = {
        sha256: createHash("sha256").update(payload).digest("hex"),
        bytes: payload.byteLength,
      };

      let capturedArgs: readonly string[] = [];
      const ee = new EventEmitter();
      const stderr = new PassThrough();
      const child = Object.assign(ee, {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr,
        killed: false,
        exitCode: null as number | null,
        kill: () => true,
      }) as unknown as ChildProcess;

      const upperCasePipe = `\\\\.\\pipe\\${endpointPipe.slice("\\\\.\\pipe\\".length).toUpperCase()}`;
      const stream = await connectOwnSocket(upperCasePipe, {
        platform: "win32",
        readEndpoint: () => ({
          version: 1,
          pipe: endpointPipe,
          pid: 6060,
          processStartTime: "133800000000000000",
          startedAt: "2026-12-10T10:00:00Z",
        }),
        windowsPipe: {
          helperBinary: binPath,
          expectedPin: pin,
          spawn: (_bin, args) => {
            capturedArgs = args;
            queueMicrotask(() => {
              stderr.write(`${WINDOWS_PIPE_VERIFIED_MARKER}\n`);
            });
            return child;
          },
        },
      });
      expect(capturedArgs).toEqual([
        "pipe-connect",
        "--pipe",
        upperCasePipe,
        "--expected-pid",
        "6060",
        "--expected-start-time",
        "133800000000000000",
      ]);
      stream.destroy();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed when an active endpoint record names a different Windows pipe", async () => {
    let spawned = false;
    await expect(
      connectOwnSocket(otherPipe, {
        platform: "win32",
        readEndpoint: () => ({
          version: 1,
          pipe: endpointPipe,
          pid: 6060,
          processStartTime: "133800000000000000",
          startedAt: "2026-12-10T10:00:00Z",
        }),
        windowsPipe: {
          spawn: () => {
            spawned = true;
            throw new Error("should never spawn");
          },
        },
      }),
    ).rejects.toThrow(SocketGuardError);
    expect(spawned).toBe(false);
  });

  it("fails closed with SocketGuardError when readEndpoint throws unexpectedly", async () => {
    await expect(
      connectOwnSocket(endpointPipe, {
        platform: "win32",
        readEndpoint: () => {
          throw new Error("endpoint helper crashed");
        },
      }),
    ).rejects.toThrow(SocketGuardError);
  });
});
