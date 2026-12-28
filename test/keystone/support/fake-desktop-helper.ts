// Real POSIX Unix domain socket fake desktop helper for CI keystones (RFC 0016).
//
// Listens on a 0600 socket inside a 0700 temp directory so `connectDesktopSocket`
// runs its full POSIX socket safety check, framing, JSON-RPC 2.0 client, and
// real socket I/O on Linux CI and macOS without requiring macOS hardware.

import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import {
  DESKTOP_CODES,
  type DesktopApp,
  type DesktopForeground,
  type DesktopHit,
  type DesktopNode,
  type DesktopPlatform,
  type DesktopWindow,
} from "../../../src/engine/index.js";
import {
  DESKTOP_PROTOCOL_VERSION,
  encodeFrame,
  LineDecoder,
  RPC_ERRORS,
  type DesktopMethod,
  type RpcRequest,
  type RpcResponse,
} from "../../../src/engine/adapters/desktop/desktop-protocol.js";

export interface FakeSocketDesktopState {
  platform: DesktopPlatform;
  primaryIdentity: string;
  secondaryIdentity: string;
  unlistedIdentity: string;
  highReachIdentity: string;
  apps: DesktopApp[];
  windows: Array<DesktopWindow & { tree: DesktopNode }>;
  frontmost: DesktopForeground;
  hit: DesktopHit;
  idleMs: number;
  stopped: boolean;
}

export interface FakeSocketDesktopHelper {
  readonly socketPath: string;
  readonly state: FakeSocketDesktopState;
  readonly calls: Array<{ method: DesktopMethod; params: unknown }>;
  clearCalls(): void;
  resetDialog(): void;
  close(): Promise<void>;
}

function makeSolidPng(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type: string, body: Buffer): Buffer => {
    const out = Buffer.alloc(12 + body.length);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, "ascii");
    body.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8);
  ihdr.writeUInt8(6, 9);
  const raw = Buffer.alloc((width * 4 + 1) * height);
  return Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeNode(
  over: Partial<DesktopNode> & { role: string },
  windowId = "w1",
  pid = 5100,
): DesktopNode {
  return {
    type: over.role,
    secure: false,
    enabled: true,
    visible: true,
    rect: { x: 200, y: 100, width: 100, height: 30 },
    windowId,
    pid,
    children: [],
    ...over,
  };
}

function buildFixtureTree(platform: DesktopPlatform, withSavedDialog: boolean): DesktopNode {
  const isMac = platform === "macos";
  const roles = {
    window: isMac ? "AXWindow" : "frame",
    group: isMac ? "AXGroup" : "panel",
    button: isMac ? "AXButton" : "push button",
    text: isMac ? "AXTextField" : "text",
    secure: isMac ? "AXSecureTextField" : "password text",
    dialog: isMac ? "AXSheet" : "dialog",
  };

  const extra: DesktopNode[] = withSavedDialog
    ? [
        makeNode({
          role: roles.dialog,
          label: "Saved",
          identifier: "dialog-saved",
          rect: { x: 240, y: 140, width: 260, height: 120 },
        }),
      ]
    : [];

  return makeNode({
    role: roles.window,
    label: "Browxai Fixture",
    rect: { x: 200, y: 100, width: 420, height: 300 },
    children: [
      makeNode({
        role: roles.group,
        rect: { x: 200, y: 100, width: 420, height: 300 },
        children: [
          makeNode({
            role: roles.button,
            label: "Save Changes",
            identifier: "btn-save",
            rect: { x: 220, y: 140, width: 120, height: 32 },
          }),
          makeNode({
            role: roles.text,
            label: "Display Name",
            identifier: "input-name",
            value: "Ada",
            rect: { x: 220, y: 190, width: 200, height: 28 },
          }),
          makeNode({
            role: roles.secure,
            label: "Password",
            identifier: "input-password",
            secure: true,
            value: "should-never-appear",
            rect: { x: 220, y: 230, width: 200, height: 28 },
          }),
          ...extra,
        ],
      }),
    ],
  });
}

function initialState(platform: DesktopPlatform): FakeSocketDesktopState {
  const isMac = platform === "macos";
  const primaryIdentity = isMac ? "com.example.fixture" : "exe:/usr/bin/fixture-app";
  const secondaryIdentity = isMac ? "com.example.secondary" : "exe:/usr/bin/secondary-app";
  const unlistedIdentity = isMac ? "com.example.unlisted" : "exe:/usr/bin/unlisted-app";
  const highReachIdentity = isMac ? "com.apple.Terminal" : "exe:/usr/bin/xterm";

  return {
    platform,
    primaryIdentity,
    secondaryIdentity,
    unlistedIdentity,
    highReachIdentity,
    apps: [
      { identity: primaryIdentity, pid: 5100, name: "Fixture", frontmost: true },
      { identity: unlistedIdentity, pid: 5200, name: "SecretApp", frontmost: false },
    ],
    windows: [
      {
        windowId: "w1",
        pid: 5100,
        title: "Browxai Fixture",
        frame: { x: 200, y: 100, width: 420, height: 300 },
        onScreen: true,
        focused: true,
        minimized: false,
        tree: buildFixtureTree(platform, false),
      },
    ],
    frontmost: { pid: 5100, identity: primaryIdentity, focusedWindowId: "w1" },
    hit: { pid: 5100, windowId: "w1" },
    idleMs: 60_000,
    stopped: false,
  };
}

function errorResponse(id: number, code: string, message: string): RpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: RPC_ERRORS.refused,
      message: `${code}: ${message}`,
      data: { code },
    },
  };
}

/** Start a real POSIX Unix domain socket fake helper for the current host OS. */
export async function startFakeDesktopHelper(
  platform: DesktopPlatform = process.platform === "darwin" ? "macos" : "linux",
): Promise<FakeSocketDesktopHelper> {
  const dir = mkdtempSync(join(tmpdir(), "browx-fake-desktop-"));
  chmodSync(dir, 0o700);
  const socketPath = join(dir, "helper.sock");

  const state = initialState(platform);
  const calls: Array<{ method: DesktopMethod; params: unknown }> = [];
  const sockets = new Set<Socket>();
  const pngBase64 = makeSolidPng(420, 300).toString("base64");
  let nextPid = 5300;

  const dispatch = (req: RpcRequest): RpcResponse => {
    calls.push({ method: req.method, params: req.params });
    const p = (req.params ?? {}) as Record<string, unknown>;

    if (
      state.stopped &&
      req.method !== "hello" &&
      req.method !== "apps" &&
      req.method !== "windows" &&
      req.method !== "frontmost" &&
      req.method !== "humanIdleMs"
    ) {
      return errorResponse(req.id, DESKTOP_CODES.stopped, "operator pressed Stop.");
    }

    switch (req.method) {
      case "hello":
        return {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            protocol: DESKTOP_PROTOCOL_VERSION,
            helperVersion: "0.1.0-fake-socket",
            platform: state.platform,
            osVersion: "ci-fake",
            permissions:
              state.platform === "macos"
                ? { accessibility: true, screenRecording: true }
                : { accessibility: "not-applicable", screenRecording: "not-applicable" },
            stopped: state.stopped,
          },
        };
      case "requestPermissions":
        return {
          jsonrpc: "2.0",
          id: req.id,
          result:
            state.platform === "macos"
              ? { accessibility: true, screenRecording: true }
              : { accessibility: "not-applicable", screenRecording: "not-applicable" },
        };
      case "apps":
        return { jsonrpc: "2.0", id: req.id, result: state.apps };
      case "windows": {
        const pid = Number(p.pid);
        const list = state.windows.filter((w) => w.pid === pid).map(({ tree: _t, ...w }) => w);
        return { jsonrpc: "2.0", id: req.id, result: list };
      }
      case "tree": {
        const win = state.windows.find((w) => w.windowId === p.windowId);
        return {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            root: win?.tree ?? buildFixtureTree(state.platform, false),
            nodes: 5,
            ms: 2,
          },
        };
      }
      case "captureWindow":
        return { jsonrpc: "2.0", id: req.id, result: { pngBase64, width: 420, height: 300 } };
      case "frontmost":
        return { jsonrpc: "2.0", id: req.id, result: state.frontmost };
      case "hitTest":
        return { jsonrpc: "2.0", id: req.id, result: state.hit };
      case "humanIdleMs":
        return { jsonrpc: "2.0", id: req.id, result: { ms: state.idleMs } };
      case "launch": {
        const identity = String(p.identity);
        const existing = state.apps.find((a) => a.identity === identity);
        if (existing) return { jsonrpc: "2.0", id: req.id, result: existing };
        const launched: DesktopApp = {
          identity,
          pid: nextPid++,
          name: "Secondary",
          frontmost: false,
        };
        state.apps.push(launched);
        return { jsonrpc: "2.0", id: req.id, result: launched };
      }
      case "quit": {
        const identity = String(p.identity);
        state.apps = state.apps.filter(
          (a) => a.identity !== identity || (p.pid !== undefined && a.pid !== p.pid),
        );
        return { jsonrpc: "2.0", id: req.id, result: null };
      }
      case "focusWindow": {
        const windowId = String(p.windowId);
        const win = state.windows.find((w) => w.windowId === windowId);
        const pid = win?.pid ?? 5100;
        const app = state.apps.find((a) => a.pid === pid);
        state.frontmost = {
          pid,
          identity: app?.identity ?? state.primaryIdentity,
          focusedWindowId: windowId,
        };
        return { jsonrpc: "2.0", id: req.id, result: null };
      }
      case "act": {
        const target = (p.path ?? p.element) as { identifier?: string } | undefined;
        if (target?.identifier === "btn-save" && p.action === "press") {
          state.windows[0]!.tree = buildFixtureTree(state.platform, true);
        }
        return { jsonrpc: "2.0", id: req.id, result: null };
      }
      case "setValue": {
        const target = (p.path ?? p.element) as { identifier?: string } | undefined;
        if (target?.identifier === "input-password") {
          return errorResponse(
            req.id,
            DESKTOP_CODES.secureField,
            "refusing to write into a secure password field.",
          );
        }
        return { jsonrpc: "2.0", id: req.id, result: null };
      }
      case "text":
        return { jsonrpc: "2.0", id: req.id, result: { sent: String(p.text ?? "").length } };
      case "pointer":
      case "keys":
      case "scroll":
        return { jsonrpc: "2.0", id: req.id, result: null };
      default:
        return { jsonrpc: "2.0", id: req.id, result: null };
    }
  };

  const server: Server = createNetServer((socket) => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    const decoder = new LineDecoder();
    socket.on("data", (chunk: string) => {
      for (const line of decoder.push(chunk)) {
        const req = JSON.parse(line) as RpcRequest;
        socket.write(encodeFrame(dispatch(req)), "utf8");
      }
    });
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      chmodSync(socketPath, 0o600);
      resolve();
    });
  });

  return {
    socketPath,
    state,
    calls,
    clearCalls: () => {
      calls.length = 0;
    },
    resetDialog: () => {
      state.windows[0]!.tree = buildFixtureTree(state.platform, false);
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
