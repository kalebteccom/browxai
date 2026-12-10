import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  connectVerifiedWindowsPipe,
  WINDOWS_PIPE_CLIENT_UNAVAILABLE,
  WINDOWS_PIPE_VERIFIED_MARKER,
} from "./windows-pipe-client.js";
import { formatHardenedWindowsPipeName } from "./windows-pipe.js";

const SAMPLE_SID = "S-1-5-21-3623811015-3361044348-30300820-1013";
const DAEMON_PIPE = formatHardenedWindowsPipeName(
  "daemon",
  SAMPLE_SID,
  "0123456789abcdef0123456789abcdef",
);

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
  it("fails closed when no native pipe verifier binary is configured", async () => {
    await expect(connectVerifiedWindowsPipe(DAEMON_PIPE, { env: {} })).rejects.toThrow(
      WINDOWS_PIPE_CLIENT_UNAVAILABLE,
    );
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

  it("scrubs child env, enforces verified marker before returning stream, and relays data", async () => {
    const fake = fakePipeChild();
    let capturedArgs: readonly string[] = [];
    let capturedEnv: Record<string, string> = {};

    const promise = connectVerifiedWindowsPipe(DAEMON_PIPE, {
      helperBinary: "C:\\Program Files\\Browxai\\browxai-desktop-helper.exe",
      expectedServerPid: 4242,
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
    expect(capturedArgs).toEqual(["pipe-connect", "--pipe", DAEMON_PIPE, "--expected-pid", "4242"]);
    expect(capturedEnv).toEqual({ SYSTEMROOT: "C:\\Windows" });
    expect(capturedEnv.NODE_OPTIONS).toBeUndefined();
    expect(capturedEnv.BROWX_OPERATOR_TOKEN).toBeUndefined();
    expect(capturedEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();

    // Verify bidirectional relay through verified Duplex stream.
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
