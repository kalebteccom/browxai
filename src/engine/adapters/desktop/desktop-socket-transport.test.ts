// Tests for `desktop-socket-transport.ts`, `connect-macos.ts` and `desktop-connect.ts`.
// Unix socket tests skip on win32.

import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopHelperClient } from "./desktop-client.js";
import { connectMacosHelper, macosHelperSocketPath } from "./connect-macos.js";
import { connectorFor } from "./desktop-connect.js";
import { missingHelper } from "./desktop-launch.js";
import { DESKTOP_PROTOCOL_VERSION, encodeFrame, LineDecoder } from "./desktop-protocol.js";
import { checkPosixSocketSafety, connectDesktopSocket } from "./desktop-socket-transport.js";

const tempDirs: string[] = [];
const servers: Server[] = [];

function makeTempDir(mode = 0o700): string {
  const dir = mkdtempSync(join(tmpdir(), "browxai-desk-sock-"));
  if (process.platform !== "win32") chmodSync(dir, mode);
  tempDirs.push(dir);
  return dir;
}

function listenHelper(socketPath: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer((conn) => {
      const decoder = new LineDecoder();
      conn.setEncoding("utf8");
      conn.on("data", (chunk: string) => {
        for (const line of decoder.push(chunk)) {
          const req = JSON.parse(line) as { id: number; method: string };
          if (req.method === "hello") {
            conn.write(
              encodeFrame({
                jsonrpc: "2.0",
                id: req.id,
                result: {
                  protocol: DESKTOP_PROTOCOL_VERSION,
                  helperVersion: "0.1.0-test",
                  platform: "macos",
                  osVersion: "14.5.0",
                  permissions: { accessibility: true, screenRecording: true },
                  stopped: false,
                },
              }),
            );
          } else if (req.method === "requestPermissions") {
            conn.write(
              encodeFrame({
                jsonrpc: "2.0",
                id: req.id,
                result: { accessibility: true, screenRecording: false },
              }),
            );
          } else {
            conn.write(encodeFrame({ jsonrpc: "2.0", id: req.id, result: null }));
          }
        }
      });
    });
    server.once("error", reject);
    server.listen(socketPath, () => {
      if (process.platform !== "win32") chmodSync(socketPath, 0o600);
      servers.push(server);
      resolve(server);
    });
  });
}

afterEach(async () => {
  while (servers.length) {
    const s = servers.pop()!;
    await new Promise<void>((r) => s.close(() => r()));
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("desktop-connect and connect-macos", () => {
  it("connectorFor routes linux-app and windows-app to platform connectors", async () => {
    expect(connectorFor("linux-app")).not.toBe(missingHelper);
    expect(connectorFor("windows-app")).not.toBe(missingHelper);
    await expect(connectorFor("linux-app")("linux-app")).rejects.toThrow(
      /^linux-app-(?:helper-missing|no-x11|wayland-unsupported|os-unsupported): /,
    );
    await expect(connectorFor("windows-app")("windows-app")).rejects.toThrow(
      /^windows-app-helper-missing: /,
    );
  });

  it("macosHelperSocketPath honours env override and defaults under Library/Application Support", () => {
    expect(
      macosHelperSocketPath({ BROWX_DESKTOP_HELPER_SOCKET: "/tmp/custom.sock" }, "/Users/a"),
    ).toBe("/tmp/custom.sock");
    expect(macosHelperSocketPath({}, "/Users/a")).toBe(
      join("/Users/a", "Library", "Application Support", "Browxai", "run", "desktop-helper.sock"),
    );
  });

  it("connectMacosHelper refuses with macos-app-helper-missing when socket is absent", async () => {
    const dir = makeTempDir();
    await expect(connectMacosHelper({ socketPath: join(dir, "absent.sock") })).rejects.toThrow(
      /^macos-app-helper-missing: /,
    );
  });
});

describe.skipIf(process.platform === "win32")("desktop-socket-transport (POSIX)", () => {
  it("connects to a 0600 socket in a 0700 directory and exchanges JSON-RPC frames", async () => {
    const dir = makeTempDir(0o700);
    const sock = join(dir, "helper.sock");
    await listenHelper(sock);

    const transport = await connectDesktopSocket(sock);
    const client = new DesktopHelperClient(transport);
    try {
      const hello = await client.hello();
      expect(hello.helperVersion).toBe("0.1.0-test");
      expect(await client.requestPermissions()).toEqual({
        accessibility: true,
        screenRecording: false,
      });
    } finally {
      await client.close();
    }
  });

  it("refuses symlink, non-socket, wrong-uid, and group-writable sockets", async () => {
    const dir = makeTempDir(0o700);
    const realSock = join(dir, "real.sock");
    await listenHelper(realSock);

    const link = join(dir, "link.sock");
    symlinkSync(realSock, link);
    expect(() => checkPosixSocketSafety(link)).toThrow(/^desktop-helper-socket-unsafe: .*symlink/);

    const plain = join(dir, "plain.txt");
    writeFileSync(plain, "hi");
    expect(() => checkPosixSocketSafety(plain)).toThrow(
      /^desktop-helper-socket-unsafe: .*not a Unix domain socket/,
    );

    expect(() => checkPosixSocketSafety(realSock, { uid: (process.getuid?.() ?? 0) + 1 })).toThrow(
      /^desktop-helper-socket-unsafe: .*owned by uid/,
    );

    chmodSync(realSock, 0o660);
    expect(() => checkPosixSocketSafety(realSock)).toThrow(
      /^desktop-helper-socket-unsafe: .*group or world writable/,
    );

    chmodSync(realSock, 0o600);
    chmodSync(dir, 0o770);
    expect(() => checkPosixSocketSafety(realSock)).toThrow(
      /^desktop-helper-socket-unsafe: .*socket parent.*group or world writable/,
    );
  });

  it("destroys the underlying socket even if a close listener throws", async () => {
    const dir = makeTempDir(0o700);
    const sock = join(dir, "throw.sock");
    let serverClosed: () => void = () => undefined;
    const closedPromise = new Promise<void>((resolve) => {
      serverClosed = resolve;
    });
    const server = createServer((conn) => {
      conn.on("close", () => serverClosed());
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(sock, () => {
        chmodSync(sock, 0o600);
        servers.push(server);
        resolve();
      });
    });

    const transport = await connectDesktopSocket(sock);
    transport.onClose(() => {
      throw new Error("close listener exploded");
    });
    expect(() => transport.close()).toThrow("close listener exploded");
    await closedPromise;
  });

  it("ignores send() after the socket closes without throwing", async () => {
    const dir = makeTempDir(0o700);
    const sock = join(dir, "half.sock");
    await listenHelper(sock);
    const transport = await connectDesktopSocket(sock);
    transport.close();
    expect(() => transport.send('{"jsonrpc":"2.0"}\n')).not.toThrow();
  });
});
