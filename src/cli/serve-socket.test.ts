import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { EventEmitter } from "node:events";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { socketHolder } from "./serve-socket-holder.js";
import {
  SocketPathError,
  acceptsConnection,
  isPipePath,
  listenPrivate,
  removeOwnSocket,
  removeStaleSocket,
  resolveSocketPath,
  socketIdentity,
} from "./serve-socket.js";

describe("serve socket path", () => {
  it("recognises Windows pipe names and leaves them as they are", () => {
    expect(isPipePath("\\\\.\\pipe\\browxai")).toBe(true);
    expect(isPipePath("//./pipe/browxai")).toBe(true);
    expect(isPipePath("/tmp/browxai.sock")).toBe(false);
    expect(isPipePath("browxai.sock")).toBe(false);
    expect(resolveSocketPath("\\\\.\\pipe\\browxai")).toBe("\\\\.\\pipe\\browxai");
  });

  it("resolves a relative path to an absolute one", () => {
    const resolved = resolveSocketPath("relative.sock");
    expect(isAbsolute(resolved)).toBe(true);
    expect(resolved.endsWith("relative.sock")).toBe(true);
  });

  it("rejects socket paths containing NUL bytes", () => {
    expect(() => resolveSocketPath("/tmp/bad\0.sock")).toThrow(SocketPathError);
  });
});

describe.skipIf(process.platform === "win32")("socket files in a temp directory", () => {
  let dir: string;
  const servers: Server[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "brx-sock-"));
  });

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it("does nothing when nothing is at the path", async () => {
    expect(await removeStaleSocket(join(dir, "none.sock"))).toBe(false);
  });

  /** A socket file with no listener. Closing a listener removes the path it was bound
   *  to, so the file is renamed first and stays behind, as it does after a crash. */
  async function staleSocket(): Promise<string> {
    const bound = join(dir, "bound.sock");
    const path = join(dir, "stale.sock");
    const server = createServer();
    await listenPrivate(server, bound);
    renameSync(bound, path);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return path;
  }

  it("removes a socket nothing listens on", async () => {
    const path = await staleSocket();
    expect(existsSync(path)).toBe(true);
    expect(await removeStaleSocket(path)).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  it("refuses a socket owned by another user before probing or unlinking", async () => {
    const path = await staleSocket();
    let holderCalled = false;
    const otherUid = (process.getuid?.() ?? 0) + 1;
    await expect(
      removeStaleSocket(
        path,
        () => {
          holderCalled = true;
          return Promise.resolve(undefined);
        },
        { uid: otherUid },
      ),
    ).rejects.toThrow(/owned by another user/);
    expect(holderCalled).toBe(false);
    expect(existsSync(path)).toBe(true);
  });

  it("keeps a socket that refuses connections while a process holds it", async () => {
    const path = await staleSocket();
    const held = removeStaleSocket(path, () => Promise.resolve(4242));
    await expect(held).rejects.toThrow(SocketPathError);
    await expect(held).rejects.toThrow(/process 4242 has .* open but refused/);
    expect(existsSync(path)).toBe(true);
  });

  it("looks for a holder on macOS only", async () => {
    const path = join(dir, "held.sock");
    const server = createServer();
    servers.push(server);
    await listenPrivate(server, path);
    expect(await socketHolder(path, "linux")).toBeUndefined();
  });

  it.runIf(process.platform === "darwin")("finds the holder with lsof on macOS", async () => {
    const path = join(dir, "held.sock");
    const server = createServer();
    servers.push(server);
    await listenPrivate(server, path);
    expect(await socketHolder(path)).toBe(process.pid);
    expect(await socketHolder(await staleSocket())).toBeUndefined();
  });

  it("refuses a socket a live daemon listens on, and leaves it working", async () => {
    const path = join(dir, "live.sock");
    const server = createServer((s) => s.on("error", () => undefined).resume());
    servers.push(server);
    await listenPrivate(server, path);
    const before = socketIdentity(path);
    await expect(removeStaleSocket(path)).rejects.toThrow(SocketPathError);
    await expect(removeStaleSocket(path)).rejects.toThrow(/already listening/);
    expect(before).toBeDefined();
    expect(socketIdentity(path)).toEqual(before);
  });

  it("goes on listening after connections it could not accept", async () => {
    const path = join(dir, "emfile.sock");
    const server = createServer((s) => s.on("error", () => undefined).resume());
    servers.push(server);
    await listenPrivate(server, path);
    const emfile = Object.assign(new Error("accept EMFILE"), { code: "EMFILE" });
    expect(() => {
      server.emit("error", emfile);
      server.emit("error", emfile);
    }).not.toThrow();
    expect(server.listening).toBe(true);
  });

  it("removes its own socket only while the path still holds it", async () => {
    const path = join(dir, "own.sock");
    const moved = join(dir, "moved.sock");
    const first = createServer();
    servers.push(first);
    await listenPrivate(first, path);
    const own = socketIdentity(path);
    renameSync(path, moved);
    const second = createServer();
    servers.push(second);
    await listenPrivate(second, path);

    expect(removeOwnSocket(path, own)).toBe(false);
    expect(existsSync(path)).toBe(true);
    expect(removeOwnSocket(path, undefined)).toBe(false);
    expect(removeOwnSocket(moved, own)).toBe(true);
    expect(existsSync(moved)).toBe(false);
    expect(removeOwnSocket(moved, own)).toBe(false);
  });

  it("refuses to remove a regular file, and leaves it intact", async () => {
    const path = join(dir, "notes.txt");
    writeFileSync(path, "keep me");
    await expect(removeStaleSocket(path)).rejects.toThrow(SocketPathError);
    await expect(removeStaleSocket(path)).rejects.toThrow(/not a socket/);
    expect(readFileSync(path, "utf8")).toBe("keep me");
  });

  it("refuses to remove a directory", async () => {
    const path = join(dir, "folder");
    mkdirSync(path);
    await expect(removeStaleSocket(path)).rejects.toThrow(SocketPathError);
    expect(existsSync(path)).toBe(true);
  });

  it("refuses to follow a symlink, and leaves the link and its target", async () => {
    const target = join(dir, "target.txt");
    const link = join(dir, "link.sock");
    writeFileSync(target, "keep me");
    symlinkSync(target, link);
    await expect(removeStaleSocket(link)).rejects.toThrow(SocketPathError);
    expect(existsSync(target)).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("keep me");
  });

  it("creates the socket owner-only, with no group or other access", async () => {
    const path = join(dir, "private.sock");
    const server = createServer();
    servers.push(server);
    await listenPrivate(server, path);
    expect(statSync(path).mode & 0o077).toBe(0);
  });

  it("restores the umask after listening, on success and on failure", async () => {
    const before = process.umask();
    const server = createServer();
    servers.push(server);
    await listenPrivate(server, join(dir, "mask.sock"));
    expect(process.umask()).toBe(before);

    const failing = createServer();
    await expect(listenPrivate(failing, join(dir, "missing-dir", "x.sock"))).rejects.toThrow();
    expect(process.umask()).toBe(before);

    // Synchronous throw from server.listen must also restore process.umask
    const syncThrow = {
      once: () => undefined,
      off: () => undefined,
      listen: () => {
        throw new TypeError("sync listen failure");
      },
    } as unknown as Server;
    await expect(listenPrivate(syncThrow, join(dir, "sync.sock"))).rejects.toThrow(
      /sync listen failure/,
    );
    expect(process.umask()).toBe(before);
  });

  interface FakeProbeSocket extends EventEmitter {
    destroyed: boolean;
    timeouts: number[];
    destroyCalls: number;
    setTimeout: (ms: number) => FakeProbeSocket;
    destroy: () => FakeProbeSocket;
  }

  /** Minimal controllable fake socket for deterministic `acceptsConnection` tests. */
  function fakeProbeSocket(): FakeProbeSocket {
    const emitter = new EventEmitter() as FakeProbeSocket;
    emitter.destroyed = false;
    emitter.timeouts = [];
    emitter.destroyCalls = 0;
    emitter.setTimeout = (ms) => {
      emitter.timeouts.push(ms);
      return emitter;
    };
    emitter.destroy = () => {
      emitter.destroyCalls++;
      emitter.destroyed = true;
      emitter.emit("close");
      return emitter;
    };
    return emitter;
  }

  it("probes live, stale, and missing sockets cleanly", async () => {
    const livePath = join(dir, "probe-live.sock");
    const server = createServer((s) => s.on("error", () => undefined).resume());
    servers.push(server);
    await listenPrivate(server, livePath);
    expect(await acceptsConnection(livePath)).toBe(true);
    expect(await acceptsConnection(await staleSocket())).toBe(false);
    expect(await acceptsConnection(join(dir, "missing.sock"))).toBe(false);
  });

  it("times out, destroys the socket, and cleans up listeners when a probe hangs", async () => {
    const sock = fakeProbeSocket();
    await expect(
      acceptsConnection(join(dir, "hang.sock"), {
        timeoutMs: 25,
        connect: () => sock as unknown as Socket,
      }),
    ).rejects.toThrow(SocketPathError);
    expect(sock.destroyCalls).toBe(1);
    expect(sock.timeouts).toEqual([25, 0]);
    expect(sock.listenerCount("connect")).toBe(0);
    expect(sock.listenerCount("error")).toBe(0);
    expect(sock.listenerCount("close")).toBe(0);
    expect(sock.listenerCount("timeout")).toBe(0);
  });

  it("handles early close, non-refused errors, and post-connect error races cleanly", async () => {
    const closing = fakeProbeSocket();
    const closePromise = acceptsConnection(join(dir, "close.sock"), {
      timeoutMs: 500,
      connect: () => closing as unknown as Socket,
    });
    closing.emit("close");
    expect(await closePromise).toBe(false);
    expect(closing.destroyCalls).toBe(1);
    expect(closing.timeouts).toEqual([500, 0]);
    expect(closing.listenerCount("connect")).toBe(0);
    expect(closing.listenerCount("error")).toBe(0);
    expect(closing.listenerCount("close")).toBe(0);
    expect(closing.listenerCount("timeout")).toBe(0);

    const denied = fakeProbeSocket();
    const deniedPromise = acceptsConnection(join(dir, "denied.sock"), {
      timeoutMs: 500,
      connect: () => denied as unknown as Socket,
    });
    denied.emit("error", Object.assign(new Error("permission denied"), { code: "EACCES" }));
    await expect(deniedPromise).rejects.toThrow(/EACCES/);
    expect(denied.destroyCalls).toBe(1);
    expect(denied.timeouts).toEqual([500, 0]);
    expect(denied.listenerCount("connect")).toBe(0);
    expect(denied.listenerCount("error")).toBe(0);
    expect(denied.listenerCount("close")).toBe(0);
    expect(denied.listenerCount("timeout")).toBe(0);

    // Emit connect, then a spurious error without auto-closing first, to verify settled guard.
    const racing = fakeProbeSocket();
    racing.destroy = () => {
      racing.destroyCalls++;
      racing.destroyed = true;
      return racing;
    };
    const racePromise = acceptsConnection(join(dir, "race.sock"), {
      timeoutMs: 500,
      connect: () => racing as unknown as Socket,
    });
    racing.emit("connect");
    expect(await racePromise).toBe(true);
    expect(racing.destroyCalls).toBe(1);
    expect(racing.listenerCount("connect")).toBe(0);
    expect(racing.listenerCount("timeout")).toBe(0);
    // Simulate a late error arriving before close; must not throw uncaught.
    expect(() => racing.emit("error", new Error("late ECONNRESET"))).not.toThrow();
    racing.emit("close");
    expect(racing.listenerCount("error")).toBe(0);
    expect(racing.listenerCount("close")).toBe(0);
  });
});
