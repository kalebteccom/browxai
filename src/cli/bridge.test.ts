// `browxai bridge` as a command: its arguments, how it finds and waits for the daemon,
// what it prints, and its exit codes. The daemon here is the real per-connection server
// (`createClientServer`) over a stub tool table, on a socket in a temporary directory.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, type Writable } from "node:stream";
import { z } from "zod";
import type { ToolRegistration, ToolResponse } from "../tools/host.js";
import { SocketTransport } from "../transport/socket-transport.js";
import { AGY_COMPACT_MAX_TOOL_BYTES, toolDescriptorBytes } from "../util/tool-compact.js";
import {
  BRIDGE_USAGE,
  BridgeStdioTransport,
  ignoredSettings,
  openDaemonLink,
  registerBridgeStopSignals,
  runBridge,
  type BridgeIo,
} from "./bridge.js";
import type { DaemonLink } from "./bridge-relay.js";
import type { LauncherRunner } from "./bridge-start.js";
import type { CommandResult } from "./macos-app.js";
import { createClientServer, type ClientHandlers } from "./serve-client.js";
import { listenPrivate } from "./serve-socket.js";

type Msg = Record<string, unknown>;

/** A fake process around `runBridge`: streams, the environment and a clock a test owns. */
function fakeProcess(over: Partial<BridgeIo> = {}) {
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
  const stdout = new PassThrough();
  const out: string[] = [];
  const err: string[] = [];
  const stops: Array<() => void> = [];
  stdout.on("data", (chunk: Buffer) => out.push(chunk.toString("utf8")));
  let clock = 0;
  const io: BridgeIo = {
    env: {},
    stdin,
    stdout,
    stderr: (text) => void err.push(text),
    onStop: (stop) => void stops.push(stop),
    sleep: (ms) => {
      clock += ms;
      return new Promise((resolve) => setImmediate(resolve));
    },
    now: () => clock,
    ...over,
  };
  return {
    io,
    stdin,
    err: () => err.join(""),
    messages: () =>
      out
        .join("")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Msg),
    stop: () => stops.forEach((s) => s()),
    send: (m: Msg) => stdin.write(`${JSON.stringify(m)}\n`),
  };
}

async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  // cap: ends at `deadline`.
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const refused = (code: string): Error => Object.assign(new Error(code), { code });

describe("browxai bridge: arguments and the socket path", () => {
  it("exits 2 with the usage for an unknown flag or a positional argument", async () => {
    for (const args of [["--bogus"], ["extra"], ["--socket"]]) {
      const p = fakeProcess();
      expect(await runBridge(args, p.io), args.join(" ")).toBe(2);
      expect(p.err()).toContain("usage: browxai bridge");
      expect(p.messages()).toEqual([]);
    }
  });

  it("exits 3 with a clean one-line next step when it has no socket path", async () => {
    const p = fakeProcess();
    expect(await runBridge([], p.io)).toBe(3);
    expect(p.err()).toContain("browxai serve --socket <path>");
    expect(p.err()).toContain("service.not-running");
    expect(p.err()).not.toContain("BROWX_SOCKET");
    expect(p.messages()).toEqual([]);

    const verbose = fakeProcess();
    expect(await runBridge(["--verbose"], verbose.io)).toBe(3);
    expect(verbose.err()).toContain("BROWX_SOCKET");
  });

  it("exits 3 for an endpoint with an empty path", async () => {
    const p = fakeProcess();
    expect(await runBridge(["--socket", "unix://"], p.io)).toBe(3);
    expect(p.err()).toContain("empty unix:// path");
  });

  it("keeps its usage in 80 columns", () => {
    for (const line of BRIDGE_USAGE.split("\n")) expect(line.length, line).toBeLessThanOrEqual(80);
  });
});

describe("browxai bridge: settings it ignores", () => {
  it("names every BROWX_ variable but BROWX_SOCKET and BROWX_TOOL_PROFILE", () => {
    expect(
      ignoredSettings({
        BROWX_WORKSPACE: "/w",
        BROWX_SOCKET: "/s",
        BROWX_TOOL_PROFILE: "agy-compact",
        BROWX_CAPABILITIES: "eval",
        BROWX_UNSET: undefined,
        PATH: "/bin",
      }),
    ).toEqual(["BROWX_CAPABILITIES", "BROWX_WORKSPACE"]);
  });

  it("matches BROWX_ names case-insensitively on win32 only", () => {
    const env = {
      browx_workspace: "C:\\w",
      Browx_Socket: "C:\\s",
      browx_tool_profile: "agy-compact",
      BROWX_CAPABILITIES: "eval",
      Path: "C:\\Windows",
    };
    expect(ignoredSettings(env, "win32")).toEqual(["BROWX_CAPABILITIES", "browx_workspace"]);
    expect(ignoredSettings(env, "linux")).toEqual(["BROWX_CAPABILITIES"]);
  });

  it("stops on SIGBREAK on win32 and not elsewhere", () => {
    const win = new EventEmitter();
    const winStop = vi.fn();
    registerBridgeStopSignals(winStop, "win32", win as unknown as NodeJS.Process);
    win.emit("SIGBREAK");
    expect(winStop).toHaveBeenCalledOnce();

    const posix = new EventEmitter();
    const posixStop = vi.fn();
    registerBridgeStopSignals(posixStop, "linux", posix as unknown as NodeJS.Process);
    expect(posix.listenerCount("SIGBREAK")).toBe(0);
    posix.emit("SIGTERM");
    expect(posixStop).toHaveBeenCalledOnce();
  });

  it("prints the names on one line and never a value", async () => {
    const p = fakeProcess({
      env: {
        BROWX_SOCKET: "/tmp/browxai-bridge-none.sock",
        BROWX_WORKSPACE: "/private/workspace-value",
        BROWX_CAPABILITIES: "eval,secrets",
      },
      connect: () => Promise.reject(refused("ENOENT")),
    });
    expect(await runBridge(["--connect-timeout", "0"], p.io)).toBe(3);
    const line = p
      .err()
      .split("\n")
      .find((l) => l.includes("ignoring"));
    expect(line).toContain("BROWX_CAPABILITIES, BROWX_WORKSPACE");
    expect(line).toContain("the daemon's own settings apply");
    expect(p.err()).not.toContain("workspace-value");
    expect(p.err()).not.toContain("eval,secrets");
  });

  it("says there is nothing to type when it runs in a terminal", async () => {
    const p = fakeProcess({ connect: () => Promise.reject(refused("ENOENT")) });
    p.stdin.isTTY = true;
    await runBridge(["--socket", "/tmp/none.sock", "--connect-timeout", "0"], p.io);
    expect(p.err()).toContain("this is an MCP server on stdio");
  });
});

describe("browxai bridge: waiting for the daemon", () => {
  it("tries every 250 ms until the time runs out, then exits 3 with the next step and finding code", async () => {
    let attempts = 0;
    const p = fakeProcess({
      connect: () => {
        attempts++;
        return Promise.reject(refused("ECONNREFUSED"));
      },
    });
    const code = await runBridge(["--socket", "/tmp/b.sock", "--connect-timeout", "1000"], p.io);
    expect(code).toBe(3);
    expect(attempts).toBe(5);
    expect(p.err()).toContain("No browxai server answered.");
    expect(p.err()).toContain("browxai serve --socket /tmp/b.sock");
    expect(p.err()).toContain("service.not-running");
    expect(p.err()).not.toContain("ECONNREFUSED");
    expect(p.err()).not.toContain("login-item status");
    expect(p.messages()).toEqual([]);
  });

  it("keeps the errno and wait details for --verbose", async () => {
    const p = fakeProcess({
      connect: () => Promise.reject(refused("ECONNREFUSED")),
    });
    expect(
      await runBridge(["--socket", "/tmp/b.sock", "--connect-timeout", "1000", "--verbose"], p.io),
    ).toBe(3);
    expect(p.err()).toContain("socket /tmp/b.sock, waited 1000 ms (ECONNREFUSED)");
  });

  it("tries once with --connect-timeout 0", async () => {
    let attempts = 0;
    const p = fakeProcess({
      connect: () => {
        attempts++;
        return Promise.reject(refused("ENOENT"));
      },
    });
    expect(
      await runBridge(["--socket", "/tmp/b.sock", "--connect-timeout", "0", "--verbose"], p.io),
    ).toBe(3);
    expect(attempts).toBe(1);
    expect(p.err()).toContain("(nothing is there)");
  });

  it("exits 0 when it is told to stop while it waits", async () => {
    let attempts = 0;
    const p = fakeProcess({
      connect: () => {
        if (++attempts === 2) p.stop();
        return Promise.reject(refused("ENOENT"));
      },
    });
    expect(await runBridge(["--socket", "/tmp/b.sock"], p.io)).toBe(0);
    expect(attempts).toBe(2);
    expect(p.err()).not.toContain("No browxai server answered");
  });

  it("uses the pre-setup app wording inside Browxai.app before setup completes", async () => {
    const launcher = fakeLauncher();
    const p = fakeProcess({
      ...launcher,
      setupCompleted: () => false,
      connect: () => Promise.reject(refused("ENOENT")),
    });
    expect(await runBridge(["--socket", "/tmp/b.sock", "--connect-timeout", "0"], p.io)).toBe(3);
    expect(p.err()).toContain("Browxai isn't running yet. Open Browxai to finish setting it up.");
    expect(p.err()).not.toContain("ENOENT");
    expect(p.err()).not.toContain("login-item status");
    expect(p.err()).not.toContain("service.not-running");
  });

  it("uses the post-setup app wording with finding code and hides internals unless --verbose", async () => {
    const launcher = fakeLauncher();
    const p = fakeProcess({
      ...launcher,
      setupCompleted: () => true,
      connect: () => Promise.reject(refused("ECONNREFUSED")),
    });
    expect(await runBridge(["--socket", "/tmp/b.sock", "--connect-timeout", "0"], p.io)).toBe(3);
    expect(p.err()).toContain(
      "Browxai isn't running. Open Browxai and start the background service. (service.not-running)",
    );
    expect(p.err()).not.toContain("ECONNREFUSED");
    expect(p.err()).not.toContain("login-item status");

    const verbose = fakeProcess({
      ...launcher,
      setupCompleted: () => true,
      connect: () => Promise.reject(refused("ECONNREFUSED")),
    });
    expect(
      await runBridge(
        ["--socket", "/tmp/b.sock", "--connect-timeout", "0", "--verbose"],
        verbose.io,
      ),
    ).toBe(3);
    expect(verbose.err()).toContain("ECONNREFUSED");
    expect(verbose.err()).toContain("login-item status");
  });

  it("prints Spanish app errors when lang is es", async () => {
    const launcher = fakeLauncher();
    const p = fakeProcess({
      ...launcher,
      lang: "es",
      setupCompleted: () => false,
      connect: () => Promise.reject(refused("ENOENT")),
    });
    expect(await runBridge(["--socket", "/tmp/b.sock", "--connect-timeout", "0"], p.io)).toBe(3);
    expect(p.err()).toContain(
      "Browxai aún no está en marcha. Abre Browxai para terminar de configurarlo.",
    );
  });
});

const LAUNCHER = "/Applications/Browxai.app/Contents/MacOS/browxai-launcher";

/** A launcher that records what it was asked and answers as the real one does. */
function fakeLauncher(result: Partial<CommandResult> = {}) {
  const calls: string[] = [];
  const runLauncher: LauncherRunner = (launcher, args) => {
    calls.push([launcher, ...args].join(" "));
    return Promise.resolve({
      status: 0,
      stdout: "started: launchd was asked to start com.kalebtec.browxai.agent\n",
      stderr: "",
      ...result,
    });
  };
  return { calls, runLauncher, appLauncher: () => LAUNCHER };
}

describe("browxai bridge --start", () => {
  it("exits 2 outside the app, before it looks for a socket, and runs nothing", async () => {
    const launcher = fakeLauncher();
    let attempts = 0;
    const p = fakeProcess({
      ...launcher,
      appLauncher: () => undefined,
      connect: () => {
        attempts++;
        return Promise.reject(refused("ENOENT"));
      },
    });
    expect(await runBridge(["--start"], p.io)).toBe(2);
    expect(await runBridge(["--socket", "/tmp/b.sock", "--start"], p.io)).toBe(2);
    expect(p.err()).toContain("--start works only when browxai runs from the Browxai app");
    expect(p.err()).toContain("usage: browxai bridge");
    expect(launcher.calls).toEqual([]);
    expect(attempts).toBe(0);
  });

  it("asks the launcher once while it waits, and still exits 3 when no daemon comes", async () => {
    const launcher = fakeLauncher();
    let attempts = 0;
    const p = fakeProcess({
      ...launcher,
      connect: () => {
        attempts++;
        return Promise.reject(refused("ENOENT"));
      },
    });
    const code = await runBridge(
      ["--socket", "/tmp/b.sock", "--connect-timeout", "1000", "--start"],
      p.io,
    );
    expect(code).toBe(3);
    expect(attempts).toBe(5);
    expect(launcher.calls).toEqual([`${LAUNCHER} login-item start`]);
    expect(p.err()).toContain("asked the app's login agent to start (started: launchd was asked");
    expect(p.err()).toContain("Browxai isn't running yet. Open Browxai to finish setting it up.");
  });

  it("passes on what the launcher says when the agent is not registered", async () => {
    const launcher = fakeLauncher({
      status: 2,
      stdout:
        "nothing was started. The login agent is not registered: run `browxai-launcher login-item register`\n",
    });
    const p = fakeProcess({ ...launcher, connect: () => Promise.reject(refused("ENOENT")) });
    expect(
      await runBridge(["--socket", "/tmp/b.sock", "--connect-timeout", "0", "--start"], p.io),
    ).toBe(3);
    expect(p.err()).toContain("the app's launcher did not start the login agent");
    expect(p.err()).toContain("The login agent is not registered");
    expect(launcher.calls).toHaveLength(1);
  });

  it("never runs the launcher without the flag", async () => {
    const launcher = fakeLauncher();
    const p = fakeProcess({ ...launcher, connect: () => Promise.reject(refused("ENOENT")) });
    expect(await runBridge(["--socket", "/tmp/b.sock", "--connect-timeout", "500"], p.io)).toBe(3);
    expect(launcher.calls).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("browxai bridge against a daemon", () => {
  let dir: string;
  let socketPath: string;
  let netServer: Server;
  const sockets = new Set<Socket>();

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "browx-bridge-"));
    socketPath = join(dir, "d.sock");
    const echo = (args: unknown): Promise<ToolResponse> =>
      Promise.resolve({ content: [{ type: "text", text: JSON.stringify(args) }] });
    const handlers = {
      handlers: { probe_echo: echo },
      wireHandlers: { probe_echo: echo },
      isToolListed: () => true,
      registrations: new Map<string, ToolRegistration>([
        ["probe_echo", { description: "Echo the arguments back.", capability: "read" }],
      ]),
    } as unknown as ClientHandlers;
    netServer = createNetServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      void createClientServer(handlers).connect(new SocketTransport(socket));
    });
    await listenPrivate(netServer, socketPath);
  });

  afterAll(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => netServer.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  const initialize: Msg = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "bridge-test", version: "0.0.0" },
    },
  };

  it("relays the handshake, a listing and a call, and exits 0 when the client closes its input", async () => {
    const p = fakeProcess({ env: { BROWX_SOCKET: socketPath } });
    const exit = runBridge([], p.io);

    p.send(initialize);
    await until(() => p.messages().length === 1, "the initialize result");
    const init = p.messages()[0]!.result as {
      capabilities: unknown;
      serverInfo: { name: string };
    };
    expect(init.capabilities).toEqual({ tools: { listChanged: true } });
    expect(init.serverInfo.name).toBe("browxai");

    p.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    p.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    p.send({
      jsonrpc: "2.0",
      id: "three",
      method: "tools/call",
      params: { name: "probe_echo", arguments: { a: 1 } },
    });
    await until(() => p.messages().length === 3, "the listing and the call result");
    const byId = new Map(p.messages().map((m) => [m.id, m]));
    const listed = (byId.get(2)!.result as { tools: Array<{ name: string; description: string }> })
      .tools;
    expect(listed.map((t) => t.name)).toEqual(["probe_echo"]);
    expect(listed[0]!.description).toBe("Echo the arguments back.");
    const called = byId.get("three")!.result as { content: Array<{ text: string }> };
    expect(JSON.parse(called.content[0]!.text)).toEqual({ a: 1 });

    p.stdin.end();
    expect(await exit).toBe(0);
    expect(p.err()).toBe("");
  });

  it("picks up a daemon that starts answering during the wait", async () => {
    let attempts = 0;
    const p = fakeProcess({
      connect: (path): Promise<DaemonLink> =>
        ++attempts < 3 ? Promise.reject(refused("ENOENT")) : openDaemonLink(path),
    });
    const exit = runBridge(["--socket", socketPath], p.io);
    p.send(initialize);
    await until(() => p.messages().length === 1, "the initialize result");
    expect(attempts).toBe(3);
    p.stop();
    expect(await exit).toBe(0);
  });

  it("with --start, leaves the launcher alone when the daemon answers", async () => {
    const launcher = fakeLauncher();
    const p = fakeProcess({ ...launcher });
    const exit = runBridge(["--socket", socketPath, "--start"], p.io);
    p.send(initialize);
    await until(() => p.messages().length === 1, "the initialize result");
    p.stop();
    expect(await exit).toBe(0);
    expect(launcher.calls).toEqual([]);
  });

  it("with --start, asks the launcher once for each time the daemon is lost", async () => {
    const launcher = fakeLauncher();
    let failing = 0;
    let opened = 0;
    const p = fakeProcess({
      ...launcher,
      connect: async (path): Promise<DaemonLink> => {
        if (failing > 0) {
          failing--;
          throw refused("ECONNREFUSED");
        }
        const link = await openDaemonLink(path);
        opened++;
        return link;
      },
    });
    const exit = runBridge(["--socket", socketPath, "--start"], p.io);
    p.send(initialize);
    await until(() => p.messages().length === 1, "the initialize result");
    p.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(launcher.calls).toEqual([]);

    // Each round drops the daemon's side, fails some attempts, then lets one through. A
    // listing that comes back proves the new connection carries calls.
    const rounds = [
      { fail: 2, id: 2 },
      { fail: 1, id: 3 },
    ];
    for (const [index, round] of rounds.entries()) {
      failing = round.fail;
      for (const s of [...sockets]) s.destroy();
      await until(() => opened === index + 2, `connection ${index + 2}`);
      p.send({ jsonrpc: "2.0", id: round.id, method: "tools/list" });
      await until(() => p.messages().some((m) => m.id === round.id), `listing ${round.id}`);
      const answer = p.messages().find((m) => m.id === round.id)!;
      expect(answer.error, `listing ${round.id}`).toBeUndefined();
      expect(launcher.calls).toHaveLength(index + 1);
    }
    expect(new Set(launcher.calls)).toEqual(new Set([`${LAUNCHER} login-item start`]));

    p.stop();
    expect(await exit).toBe(0);
  });

  it("accepts the unix:// form of the path", async () => {
    const p = fakeProcess();
    const exit = runBridge(["--socket", `unix://${socketPath}`], p.io);
    p.send(initialize);
    await until(() => p.messages().length === 1, "the initialize result");
    p.stop();
    expect(await exit).toBe(0);
  });

  it("exits 3 at once and redacts SocketGuardError path and uid unless --verbose is passed", async () => {
    const file = join(dir, "plain-file");
    writeFileSync(file, "");

    const quiet = fakeProcess();
    expect(await runBridge(["--socket", file], quiet.io)).toBe(3);
    expect(quiet.err()).toContain("socket failed the safety check");
    expect(quiet.err()).toContain("service.not-answering");
    expect(quiet.err()).not.toContain(file);
    expect(quiet.err()).not.toContain("refusing to connect");
    expect(quiet.err()).not.toContain("uid");
    expect(quiet.messages()).toEqual([]);

    const spanish = fakeProcess({ lang: "es" });
    expect(await runBridge(["--socket", file], spanish.io)).toBe(3);
    expect(spanish.err()).toContain("comprobación de seguridad");
    expect(spanish.err()).toContain("service.not-answering");
    expect(spanish.err()).not.toContain(file);

    const verbose = fakeProcess();
    expect(await runBridge(["--socket", file, "--verbose"], verbose.io)).toBe(3);
    expect(verbose.err()).toContain("socket failed the safety check");
    expect(verbose.err()).toContain("refusing to connect");
    expect(verbose.err()).toContain("is not a socket");
    expect(verbose.err()).toContain(file);
    expect(verbose.messages()).toEqual([]);
  });
});

describe("browxai bridge: client-side tool profile projection", () => {
  let dir: string;
  let socketPath: string;
  let netServer: Server;
  const sockets = new Set<Socket>();

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "browx-bridge-profile-"));
    socketPath = join(dir, "d.sock");
    const echo = (args: unknown): Promise<ToolResponse> =>
      Promise.resolve({ content: [{ type: "text", text: JSON.stringify(args) }] });
    const handlers = {
      handlers: {
        click: echo,
        snapshot: echo,
        eval_js: echo,
        "acme.lookup": echo,
      },
      wireHandlers: {
        click: echo,
        snapshot: echo,
        eval_js: echo,
        "acme.lookup": echo,
      },
      // Simulate daemon capability gating: `click` is disabled on the daemon (not advertised).
      isToolListed: (name: string) => name !== "click",
      registrations: new Map<string, ToolRegistration>([
        [
          "snapshot",
          {
            description: `Read the page as a compact tree. ${"Detailed prose. ".repeat(40)}`,
            capability: "read",
            inputSchema: {
              session: z.string().optional().describe("Long session description ".repeat(20)),
              maxNodes: z.number().int().min(1).max(2000).optional().describe("Node cap prose."),
            },
          },
        ],
        [
          "eval_js",
          {
            description: "Run JavaScript in the page.",
            capability: "eval",
            inputSchema: { expr: z.string().describe("Expression to evaluate.") },
          },
        ],
      ]),
    } as unknown as ClientHandlers;
    netServer = createNetServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      void createClientServer(handlers).connect(new SocketTransport(socket));
    });
    await listenPrivate(netServer, socketPath);
  });

  afterAll(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => netServer.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  const initialize: Msg = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "bridge-profile-test", version: "0.0.0" },
    },
  };

  it("exits 2 on an unknown --tool-profile or BROWX_TOOL_PROFILE value", async () => {
    const pFlag = fakeProcess();
    expect(await runBridge(["--socket", socketPath, "--tool-profile", "bogus"], pFlag.io)).toBe(2);
    expect(pFlag.err()).toContain('unknown value "bogus"');

    const pEnv = fakeProcess({ env: { BROWX_SOCKET: socketPath, BROWX_TOOL_PROFILE: "bogus" } });
    expect(await runBridge([], pEnv.io)).toBe(2);
    expect(pEnv.err()).toContain('unknown value "bogus"');
  });

  it("projects tools/list under BROWX_TOOL_PROFILE=agy-compact without adding disabled daemon tools", async () => {
    const p = fakeProcess({
      env: { BROWX_SOCKET: socketPath, BROWX_TOOL_PROFILE: "agy-compact" },
    });
    const exit = runBridge([], p.io);

    p.send(initialize);
    await until(() => p.messages().length === 1, "initialize");
    p.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    p.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    p.send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "eval_js", arguments: { expr: "1+1" } },
    });
    await until(() => p.messages().length === 3, "list and call");

    const byId = new Map(p.messages().map((m) => [m.id, m]));
    const listed = (byId.get(2)!.result as { tools: Array<Record<string, unknown>> }).tools;
    // `eval_js` dropped by profile, `click` never re-added because daemon omitted it,
    // `snapshot` (core) and `acme.lookup` (plugin) kept and compacted.
    expect(listed.map((t) => t.name).sort()).toEqual(["acme.lookup", "snapshot"]);
    for (const tool of listed) {
      expect(toolDescriptorBytes(tool)).toBeLessThanOrEqual(AGY_COMPACT_MAX_TOOL_BYTES);
      expect(tool).not.toHaveProperty("_meta");
    }
    const snap = listed.find((t) => t.name === "snapshot")!;
    expect(snap.description).toBe("Read the page as a compact tree.");
    expect(snap.inputSchema).toEqual({
      type: "object",
      properties: {
        session: { type: "string" },
        maxNodes: { type: "integer", minimum: 1, maximum: 2000 },
      },
    });
    // tools/call still relays untouched (including for omitted tools)
    const called = byId.get(3)!.result as { content: Array<{ text: string }> };
    expect(JSON.parse(called.content[0]!.text)).toEqual({ expr: "1+1" });

    p.stdin.end();
    expect(await exit).toBe(0);
    expect(p.err()).toBe("");
  });

  it("supports --tool-profile agy-compact and leaves bridge without profile unchanged", async () => {
    const compact = fakeProcess();
    const compactExit = runBridge(
      ["--socket", socketPath, "--tool-profile", "agy-compact"],
      compact.io,
    );
    compact.send(initialize);
    await until(() => compact.messages().length === 1, "compact init");
    compact.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await until(() => compact.messages().length === 2, "compact list");
    const compactTools = (
      compact.messages().find((m) => m.id === 2)!.result as {
        tools: Array<Record<string, unknown>>;
      }
    ).tools;
    expect(compactTools.map((t) => t.name).sort()).toEqual(["acme.lookup", "snapshot"]);
    compact.stdin.end();
    expect(await compactExit).toBe(0);

    const plain = fakeProcess();
    const plainExit = runBridge(["--socket", socketPath], plain.io);
    plain.send(initialize);
    await until(() => plain.messages().length === 1, "plain init");
    plain.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await until(() => plain.messages().length === 2, "plain list");
    const plainTools = (
      plain.messages().find((m) => m.id === 2)!.result as { tools: Array<Record<string, unknown>> }
    ).tools;
    expect(plainTools.map((t) => t.name).sort()).toEqual(["acme.lookup", "eval_js", "snapshot"]);
    const plainSnap = plainTools.find((t) => t.name === "snapshot")!;
    expect(String(plainSnap.description)).toContain("Detailed prose.");
    plain.stdin.end();
    expect(await plainExit).toBe(0);
  });
});

/** Minimal writable stream whose `write()` return value and flags a test controls. */
function fakeStdout(writeImpl: (chunk: string) => boolean) {
  const emitter = new EventEmitter() as EventEmitter & {
    write: (chunk: string, cb?: (err?: Error | null) => void) => boolean;
    destroyed: boolean;
    writableEnded: boolean;
  };
  emitter.destroyed = false;
  emitter.writableEnded = false;
  emitter.write = (chunk) => writeImpl(chunk);
  return emitter;
}

describe("BridgeStdioTransport", () => {
  const msg: Msg = { jsonrpc: "2.0", id: 1, method: "ping" };

  it("rejects a pending drain wait when stdout emits error and leaks no listeners", async () => {
    const stdin = new PassThrough();
    const stdout = fakeStdout(() => false);
    const transport = new BridgeStdioTransport(stdin, stdout as unknown as Writable);
    await transport.start();

    const sending = transport.send(msg as never);
    expect(stdout.listenerCount("drain")).toBe(1);
    stdout.emit("error", refused("EPIPE"));

    await expect(sending).rejects.toThrow("EPIPE");
    expect(stdout.listenerCount("drain")).toBe(0);
    expect(stdout.listenerCount("error")).toBe(0);
    expect(stdout.listenerCount("close")).toBe(0);

    // Subsequent sends fail fast without attaching a drain listener.
    await expect(transport.send(msg as never)).rejects.toThrow(/stdout is closed/);
    expect(stdout.listenerCount("drain")).toBe(0);
    await transport.close();
  });

  it("rejects a pending drain wait when stdout emits close and leaks no listeners", async () => {
    const stdin = new PassThrough();
    const stdout = fakeStdout(() => false);
    const transport = new BridgeStdioTransport(stdin, stdout as unknown as Writable);
    await transport.start();

    const sending = transport.send(msg as never);
    stdout.emit("close");

    await expect(sending).rejects.toThrow(/stdout closed before drain/);
    expect(stdout.listenerCount("drain")).toBe(0);
    expect(stdout.listenerCount("error")).toBe(0);
    expect(stdout.listenerCount("close")).toBe(0);
    await transport.close();
  });

  it("rejects immediately when stdout is already destroyed or writableEnded", async () => {
    const stdin = new PassThrough();
    const destroyed = fakeStdout(() => false);
    destroyed.destroyed = true;
    const t1 = new BridgeStdioTransport(stdin, destroyed as unknown as Writable);
    await expect(t1.send(msg as never)).rejects.toThrow(/stdout is closed/);
    expect(destroyed.listenerCount("drain")).toBe(0);

    const ended = fakeStdout(() => false);
    ended.writableEnded = true;
    const t2 = new BridgeStdioTransport(stdin, ended as unknown as Writable);
    await expect(t2.send(msg as never)).rejects.toThrow(/stdout is closed/);
    expect(ended.listenerCount("drain")).toBe(0);
  });

  it("resolves a pending drain wait on drain and cleans up listeners", async () => {
    const stdin = new PassThrough();
    const stdout = fakeStdout(() => false);
    const transport = new BridgeStdioTransport(stdin, stdout as unknown as Writable);
    await transport.start();

    const sending = transport.send(msg as never);
    stdout.emit("drain");
    await expect(sending).resolves.toBeUndefined();
    expect(stdout.listenerCount("drain")).toBe(0);
    expect(stdout.listenerCount("error")).toBe(0);
    expect(stdout.listenerCount("close")).toBe(0);
    await transport.close();
  });

  it("cancels a pending drain wait on close and rejects synchronous write throws", async () => {
    const stdin = new PassThrough();
    const throwing = fakeStdout(() => {
      throw refused("ERR_STREAM_DESTROYED");
    });
    const tThrow = new BridgeStdioTransport(stdin, throwing as unknown as Writable);
    await expect(tThrow.send(msg as never)).rejects.toThrow("ERR_STREAM_DESTROYED");
    expect(throwing.listenerCount("error")).toBe(0);
    expect(throwing.listenerCount("close")).toBe(0);

    const stdout = fakeStdout(() => false);
    const tCancel = new BridgeStdioTransport(stdin, stdout as unknown as Writable);
    await tCancel.start();
    const sending = tCancel.send(msg as never);
    await tCancel.close();
    await expect(sending).rejects.toThrow(/closed while waiting for drain/);
    expect(stdout.listenerCount("drain")).toBe(0);
    expect(stdout.listenerCount("error")).toBe(0);
    expect(stdout.listenerCount("close")).toBe(0);
  });

  it("idempotently removes only its own stdin listeners on close", async () => {
    const stdin = new PassThrough();
    const stdout = fakeStdout(() => true);
    const foreignData = vi.fn();
    const foreignError = vi.fn();
    stdin.on("data", foreignData);
    stdin.on("error", foreignError);
    const pauseSpy = vi.spyOn(stdin, "pause");

    const transport = new BridgeStdioTransport(stdin, stdout as unknown as Writable);
    const onclose = vi.fn();
    transport.onclose = onclose;
    await transport.start();
    expect(stdin.listenerCount("data")).toBe(2);
    expect(stdin.listenerCount("error")).toBe(2);

    await transport.close();
    await transport.close();
    expect(onclose).toHaveBeenCalledOnce();
    expect(stdin.listenerCount("data")).toBe(1);
    expect(stdin.listenerCount("error")).toBe(1);
    expect(pauseSpy).not.toHaveBeenCalled();

    // Without foreign listeners, closing pauses stdin and removes everything.
    stdin.off("data", foreignData);
    stdin.off("error", foreignError);
    const unstarted = new BridgeStdioTransport(stdin, stdout as unknown as Writable);
    await unstarted.close();
    expect(pauseSpy).not.toHaveBeenCalled();

    const solo = new BridgeStdioTransport(stdin, stdout as unknown as Writable);
    await solo.start();
    await solo.close();
    expect(stdin.listenerCount("data")).toBe(0);
    expect(stdin.listenerCount("error")).toBe(0);
    expect(pauseSpy).toHaveBeenCalledOnce();
    await expect(solo.send(msg as never)).rejects.toThrow(/send after close/);
  });

  it("marks stdout broken when an async write callback errors after write() returned true", async () => {
    const stdin = new PassThrough();
    const stdout = new EventEmitter() as EventEmitter & {
      write: (chunk: string, cb?: (err?: Error | null) => void) => boolean;
      destroyed: boolean;
      writableEnded: boolean;
    };
    stdout.destroyed = false;
    stdout.writableEnded = false;
    let writeCb: ((err?: Error | null) => void) | undefined;
    stdout.write = (_chunk, cb) => {
      writeCb = cb;
      return true;
    };
    const transport = new BridgeStdioTransport(stdin, stdout as unknown as Writable);
    await transport.start();
    await expect(transport.send(msg as never)).resolves.toBeUndefined();
    writeCb?.(refused("EPIPE"));
    await expect(transport.send(msg as never)).rejects.toThrow(/stdout is closed/);
    await transport.close();
  });

  it("removes stdin and stdout relay listeners when runBridge closes on stdout error", async () => {
    const stdin = new PassThrough();
    const stdout = fakeStdout(() => false);
    let daemonTransport:
      | {
          onmessage?: (m: unknown) => void;
          onclose?: () => void;
          onerror?: (e: Error) => void;
          start: () => Promise<void>;
          send: () => Promise<void>;
          close: () => Promise<void>;
        }
      | undefined;
    const p = fakeProcess({
      stdin,
      stdout: stdout as unknown as Writable,
      connect: () => {
        const transport = {
          start: () => Promise.resolve(),
          send: () => Promise.resolve(),
          close: () => Promise.resolve(),
        };
        daemonTransport = transport;
        return Promise.resolve({ transport });
      },
    });
    const exit = runBridge(["--socket", "/tmp/unused.sock"], p.io);
    await until(() => stdin.listenerCount("data") === 1, "relay started");
    expect(daemonTransport).toBeDefined();
    daemonTransport?.onmessage?.(msg);
    await until(() => stdout.listenerCount("drain") === 1, "waiting for drain");
    stdout.emit("error", refused("EPIPE"));

    expect(await exit).toBe(0);
    expect(stdin.listenerCount("data")).toBe(0);
    expect(stdin.listenerCount("error")).toBe(0);
    expect(stdin.listenerCount("end")).toBe(0);
    expect(stdin.listenerCount("close")).toBe(0);
    expect(stdout.listenerCount("drain")).toBe(0);
    expect(stdout.listenerCount("error")).toBe(0);
    expect(stdout.listenerCount("close")).toBe(0);
  });
});
