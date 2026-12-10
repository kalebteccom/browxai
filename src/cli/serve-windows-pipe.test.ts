import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import { PassThrough, type Duplex } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { formatHardenedWindowsPipeName } from "../util/windows-pipe.js";
import { runServe, startServeForTests } from "./serve.js";
import {
  assertWindowsPipeListenerWired,
  listenPrivate,
  SocketPathError,
  WINDOWS_UNHARDENED_PIPE_REFUSAL,
  type HardenedWindowsPipeListener,
} from "./serve-socket.js";
import { spawnWindowsHardenedDaemon, WindowsNativePipeListener } from "./serve-windows-pipe.js";

const SAMPLE_SID = "S-1-5-21-3623811015-3361044348-30300820-1013";
const DAEMON_PIPE = formatHardenedWindowsPipeName(
  "daemon",
  SAMPLE_SID,
  "0123456789abcdef0123456789abcdef",
);

function fakeListenerChild(): {
  child: ChildProcess;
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
  return { child, stdout, stderr, killed: () => wasKilled };
}

describe("Windows daemon fail-closed refusal (RFC 0028 section 5.2)", () => {
  it("refuses listenPrivate on Windows named pipes without an active hardened listener", async () => {
    const server = createServer();
    await expect(listenPrivate(server, DAEMON_PIPE)).rejects.toThrow(SocketPathError);
    await expect(listenPrivate(server, DAEMON_PIPE)).rejects.toThrow(
      WINDOWS_UNHARDENED_PIPE_REFUSAL,
    );
    await expect(listenPrivate(server, "/tmp/x.sock", { platform: "win32" })).rejects.toThrow(
      WINDOWS_UNHARDENED_PIPE_REFUSAL,
    );

    // Inactive hardened listener still fails closed.
    const inactive: HardenedWindowsPipeListener = {
      start: async () => undefined,
      isActive: () => false,
      close: async () => undefined,
    };
    await expect(
      listenPrivate(server, DAEMON_PIPE, { hardenedWindowsListener: inactive }),
    ).rejects.toThrow(WINDOWS_UNHARDENED_PIPE_REFUSAL);
  });

  it("refuses assertWindowsPipeListenerWired and startServeForTests fail-closed", async () => {
    expect(() => assertWindowsPipeListenerWired(DAEMON_PIPE)).toThrow(
      WINDOWS_UNHARDENED_PIPE_REFUSAL,
    );
    await expect(startServeForTests({ socketPath: DAEMON_PIPE })).rejects.toThrow(
      WINDOWS_UNHARDENED_PIPE_REFUSAL,
    );
  });

  it("exits with code 2 and exact value-free stderr refusal from runServe on a Windows pipe", async () => {
    let stderr = "";
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
    try {
      const code = await runServe(["--socket", DAEMON_PIPE]);
      expect(code).toBe(2);
      expect(stderr).toBe(`${WINDOWS_UNHARDENED_PIPE_REFUSAL}\n`);
      expect(stderr).not.toContain(DAEMON_PIPE);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("WindowsNativePipeListener", () => {
  it("refuses predictable or non-daemon pipe names fail-closed", async () => {
    const listener = new WindowsNativePipeListener({
      helperBinary: "C:\\helper.exe",
      spawn: () => fakeListenerChild().child,
    });
    await expect(listener.start("\\\\.\\pipe\\browxai", () => undefined)).rejects.toThrow(
      WINDOWS_UNHARDENED_PIPE_REFUSAL,
    );
    expect(listener.isActive()).toBe(false);
  });

  it("scrubs child env, activates on listening event, and dispatches accepted verified clients", async () => {
    const fake = fakeListenerChild();
    const internalPipe = formatHardenedWindowsPipeName(
      "daemon",
      SAMPLE_SID,
      "fedcba9876543210fedcba9876543210",
    );
    let capturedArgs: readonly string[] = [];
    let capturedEnv: Record<string, string> = {};
    const accepted: Duplex[] = [];

    const listener = new WindowsNativePipeListener({
      helperBinary: "C:\\Program Files\\Browxai\\browxai-desktop-helper.exe",
      endpointFilePath: "C:\\Users\\alice\\AppData\\Local\\Browxai\\run\\pipe-endpoint.json",
      daemonPid: 7777,
      env: {
        SYSTEMROOT: "C:\\Windows",
        NODE_OPTIONS: "--require evil.js",
        BROWX_OPERATOR_TOKEN: "secret-token",
      },
      spawn: (_bin, args, env) => {
        capturedArgs = args;
        capturedEnv = env;
        queueMicrotask(() => {
          fake.stdout.write(
            `${JSON.stringify({
              event: "listening",
              pipe: DAEMON_PIPE,
              listenerPid: 9191,
              processStartTime: "133800000000000000",
            })}\n`,
          );
        });
        return fake.child;
      },
      openRelayPipe: (p) => {
        expect(p).toBe(internalPipe);
        return new PassThrough();
      },
    });

    await listener.start(DAEMON_PIPE, (stream) => accepted.push(stream));
    expect(listener.isActive()).toBe(true);
    expect(listener.listenerIdentity()).toEqual({
      pid: 9191,
      processStartTime: "133800000000000000",
    });
    expect(capturedEnv).toEqual({ SYSTEMROOT: "C:\\Windows" });
    expect(capturedEnv.NODE_OPTIONS).toBeUndefined();
    expect(capturedEnv.BROWX_OPERATOR_TOKEN).toBeUndefined();
    expect(capturedArgs).toContain("pipe-listen");
    expect(capturedArgs).toContain("--daemon-pid");
    expect(capturedArgs).toContain("7777");
    expect(capturedArgs).toContain("--endpoint-file");

    fake.stdout.write(
      `${JSON.stringify({ event: "accept", pipe: internalPipe, clientPid: 8888 })}\n`,
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(accepted).toHaveLength(1);

    await listener.close();
    expect(listener.isActive()).toBe(false);
    expect(fake.killed()).toBe(true);
  });

  it("invokes onUnexpectedExit fail-closed when the listener helper dies after startup", async () => {
    const fake = fakeListenerChild();
    const exits: Array<number | null> = [];
    const listener = new WindowsNativePipeListener({
      helperBinary: "C:\\helper.exe",
      onUnexpectedExit: (code) => exits.push(code),
      spawn: () => {
        queueMicrotask(() => {
          fake.stdout.write(
            `${JSON.stringify({
              event: "listening",
              pipe: DAEMON_PIPE,
              listenerPid: 9292,
              processStartTime: "133800000000000000",
            })}\n`,
          );
        });
        return fake.child;
      },
    });

    await listener.start(DAEMON_PIPE, () => undefined);
    expect(listener.isActive()).toBe(true);
    fake.child.emit("exit", 17, null);
    expect(listener.isActive()).toBe(false);
    expect(exits).toEqual([17]);
  });

  it("spawns the Windows daemon through buildWindowsDaemonHandoffEnv", () => {
    let seenCmd = "";
    let seenArgs: readonly string[] = [];
    let seenEnv: Record<string, string> = {};
    spawnWindowsHardenedDaemon(
      "C:\\Program Files\\Browxai\\browxai.exe",
      {
        inheritedEnv: {
          SYSTEMROOT: "C:\\Windows",
          NODE_OPTIONS: "--require evil.js",
          BROWX_ALLOWED_ORIGINS: "https://safe.example.com",
          BROWX_DISABLE_WEB_SECURITY: "1",
        },
        daemonPipe: DAEMON_PIPE,
        sealedFileValid: false,
      },
      (cmd, args, env) => {
        seenCmd = cmd;
        seenArgs = args;
        seenEnv = env;
        return fakeListenerChild().child;
      },
    );
    expect(seenCmd).toBe("C:\\Program Files\\Browxai\\browxai.exe");
    expect(seenArgs).toEqual(["serve", "--socket", DAEMON_PIPE]);
    expect(seenEnv.NODE_OPTIONS).toBeUndefined();
    expect(seenEnv.BROWX_DISABLE_WEB_SECURITY).toBeUndefined();
    expect(seenEnv.BROWX_ALLOWED_ORIGINS).toBe("https://safe.example.com");
    expect(seenEnv.BROWX_SOCKET).toBe(DAEMON_PIPE);
  });
});
