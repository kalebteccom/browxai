// `browxai serve` stops with a client that never reads and never hangs up: the
// sessions are torn down all the same, which is where a HAR recording is scrubbed.
//
// A second daemon on the same path does not take the socket from the first.
//
// Skipped on Windows: the test relies on POSIX socket file semantics.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startServeForTests } from "../../src/cli/serve.js";
import { SessionRegistry } from "../../src/session/registry.js";

const skipIfWindows = process.platform === "win32" ? describe.skip : describe;

let workspace: string;
let socket: Socket | undefined;
let handle: Awaited<ReturnType<typeof startServeForTests>> | undefined;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("BROWX_")) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  }
  workspace = mkdtempSync(join(tmpdir(), "browx-stop-"));
  process.env.BROWX_WORKSPACE = workspace;
});

afterEach(async () => {
  socket?.destroy();
  socket = undefined;
  await handle?.shutdown().catch(() => undefined);
  handle = undefined;
  vi.restoreAllMocks();
  delete process.env.BROWX_WORKSPACE;
  for (const [k, v] of Object.entries(savedEnv)) if (v !== undefined) process.env[k] = v;
  rmSync(workspace, { recursive: true, force: true });
}, 30_000);

const frame = (msg: Record<string, unknown>): string =>
  JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n";

/** Enough full listings (hundreds of kilobytes each) to fill the kernel's socket
 *  buffers, so the daemon's side still has output queued when it stops. The daemon
 *  builds them on this test's own event loop, and no socket is read until it is done,
 *  so many more would use up the wait below on a busy machine. */
const LISTINGS = 4;

skipIfWindows("browxai serve shutdown", () => {
  it("tears the sessions down with a client that never reads and never ends", async () => {
    const closeAll = vi.spyOn(SessionRegistry.prototype, "closeAll");
    const socketPath = join(workspace, "browxai.sock");
    handle = await startServeForTests({ socketPath });
    let daemonSide: Socket | undefined;
    handle.server.once("connection", (s: Socket) => {
      daemonSide = s;
    });
    // No `data` listener, so nothing is read. `allowHalfOpen`, so it never hangs up.
    socket = createConnection({ path: socketPath, allowHalfOpen: true });
    socket.on("error", () => undefined);
    const h = handle;
    await vi.waitFor(() => expect(h.connections()).toBe(1), { timeout: 10_000 });
    socket.write(
      frame({
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "stuck", version: "0" },
        },
      }) + frame({ method: "notifications/initialized" }),
    );
    for (let id = 1; id <= LISTINGS; id++) socket.write(frame({ id, method: "tools/list" }));
    // The daemon has answered at least once: bytes wait in this client's socket.
    const client = socket;
    await vi.waitFor(() => expect(client.readableLength).toBeGreaterThan(0), { timeout: 10_000 });
    // The kernel's buffers are full: the rest waits in the daemon.
    await vi.waitFor(() => expect(daemonSide?.writableLength).toBeGreaterThan(0), {
      timeout: 10_000,
    });

    await handle.shutdown();
    expect(closeAll).toHaveBeenCalledTimes(1);
    expect(existsSync(socketPath)).toBe(false);
  }, 30_000);

  it("refuses to start on a live daemon's socket, and the first keeps it", async () => {
    const socketPath = join(workspace, "browxai.sock");
    handle = await startServeForTests({ socketPath });
    await expect(startServeForTests({ socketPath })).rejects.toThrow(/already listening/);
    const h = handle;
    socket = createConnection(socketPath);
    await vi.waitFor(() => expect(h.connections()).toBe(1), { timeout: 10_000 });
  }, 30_000);
});
