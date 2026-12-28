// A fake desktop helper that speaks the real protocol over an in-memory pipe
// (RFC 0016 section 1.3). It is the unit-test seam on every OS: the protocol
// client, the session open order and the tools run against it with no desktop,
// no accessibility API and no helper binary.
//
// The fake answers from a scripted desktop: a list of running apps, their
// windows and trees, a frontmost app, what sits at a point and how long the
// person has been idle. A test can make any one method refuse with a code, or
// never answer, and every request it received is recorded.

import type {
  DesktopApp,
  DesktopAxTreeState,
  DesktopForeground,
  DesktopHello,
  DesktopHit,
  DesktopNode,
  DesktopWindow,
} from "../../../desktop-types.js";
import {
  DESKTOP_PROTOCOL_VERSION,
  encodeFrame,
  LineDecoder,
  RPC_ERRORS,
  type DesktopMethod,
  type DesktopTransport,
  type RpcRequest,
  type RpcResponse,
} from "../desktop-protocol.js";

/** One end of an in-memory pipe. Delivery is async, as a socket's is. */
class MemoryEnd implements DesktopTransport {
  peer!: MemoryEnd;
  private readonly dataListeners: Array<(chunk: string) => void> = [];
  private readonly closeListeners: Array<(reason?: Error) => void> = [];
  closed = false;

  send(line: string): void {
    if (this.closed) return;
    queueMicrotask(() => {
      if (!this.peer.closed) for (const l of this.peer.dataListeners) l(line);
    });
  }
  onData(listener: (chunk: string) => void): void {
    this.dataListeners.push(listener);
  }
  onClose(listener: (reason?: Error) => void): void {
    this.closeListeners.push(listener);
  }
  close(reason?: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const l of this.closeListeners) l(reason);
    this.peer.close(reason);
  }
}

/** A connected pair: `[client end, helper end]`. */
export function memoryPipe(): [DesktopTransport & { close(reason?: Error): void }, MemoryEnd] {
  const a = new MemoryEnd();
  const b = new MemoryEnd();
  a.peer = b;
  b.peer = a;
  return [a, b];
}

/** A one-line app window with a tree. */
export interface FakeWindow extends DesktopWindow {
  tree?: DesktopNode;
}

export interface FakeDesktop {
  hello: DesktopHello;
  apps: DesktopApp[];
  windows: FakeWindow[];
  frontmost: DesktopForeground;
  hit: DesktopHit;
  idleMs: number;
  /** `started` on a launch result. Unset, the field is left out. */
  launchStarted?: boolean;
  /** Whether `focusWindow` moves the key focus, as the OS usually does. False
   *  scripts a raise the OS ignored, so the key window stays where it was. */
  focusMoves?: boolean;
  /** What `axTreeEnable` answers. Default `set`. */
  axTree?: DesktopAxTreeState;
  /** What `axEnhancedEnable` answers. Default `set`. */
  axEnhanced?: DesktopAxTreeState;
}

/** A plain node with defaults, for building fixture trees. */
export function node(over: Partial<DesktopNode> & { role: string }): DesktopNode {
  return {
    type: over.role,
    secure: false,
    enabled: true,
    visible: true,
    rect: { x: 0, y: 0, width: 10, height: 10 },
    windowId: "w1",
    pid: 100,
    children: [],
    ...over,
  };
}

export function defaultDesktop(over: Partial<FakeDesktop> = {}): FakeDesktop {
  return {
    hello: {
      protocol: DESKTOP_PROTOCOL_VERSION,
      helperVersion: "0.0.0-fake",
      platform: "linux",
      osVersion: "fake",
      permissions: { accessibility: "not-applicable", screenRecording: "not-applicable" },
      stopped: false,
    },
    apps: [{ identity: "exe:/usr/bin/fixture-app", pid: 100, name: "Fixture", frontmost: true }],
    windows: [
      {
        windowId: "w1",
        pid: 100,
        title: "Fixture",
        frame: { x: 0, y: 0, width: 800, height: 600 },
        onScreen: true,
        focused: true,
        minimized: false,
        tree: node({ role: "frame", label: "Fixture" }),
      },
    ],
    frontmost: { pid: 100, identity: "exe:/usr/bin/fixture-app", focusedWindowId: "w1" },
    hit: { pid: 100, windowId: "w1" },
    idleMs: 60_000,
    ...over,
  };
}

interface Scripted {
  code: string;
  message: string;
  data?: Record<string, unknown>;
}

export class FakeDesktopHelper {
  readonly calls: Array<{ method: DesktopMethod; params: unknown }> = [];
  private readonly refusals = new Map<DesktopMethod, Scripted>();
  private readonly silent = new Set<DesktopMethod>();
  private readonly decoder = new LineDecoder();

  constructor(
    private readonly end: MemoryEnd,
    readonly desktop: FakeDesktop = defaultDesktop(),
  ) {
    end.onData((chunk) => {
      for (const line of this.decoder.push(chunk)) this.handle(line);
    });
  }

  /** Make every later call of `method` refuse with `code`. */
  refuse(method: DesktopMethod, code: string, message: string, data?: Record<string, unknown>) {
    this.refusals.set(method, { code, message, ...(data ? { data } : {}) });
  }

  /** Make every later call of `method` go unanswered. */
  never(method: DesktopMethod): void {
    this.silent.add(method);
  }

  /** Write raw bytes to the client, for framing tests. */
  sendRaw(text: string): void {
    this.end.send(text);
  }

  /** Drop the connection, as a crashed helper would. */
  crash(): void {
    this.end.close(new Error("helper exited"));
  }

  methods(): DesktopMethod[] {
    return this.calls.map((c) => c.method);
  }

  private handle(line: string): void {
    const req = JSON.parse(line) as RpcRequest;
    this.calls.push({ method: req.method, params: req.params });
    if (this.silent.has(req.method)) return;
    const scripted = this.refusals.get(req.method);
    const response: RpcResponse = scripted
      ? {
          jsonrpc: "2.0",
          id: req.id,
          error: {
            code: RPC_ERRORS.refused,
            message: `${scripted.code}: ${scripted.message}`,
            data: { code: scripted.code, ...scripted.data },
          },
        }
      : { jsonrpc: "2.0", id: req.id, result: this.answer(req) };
    this.end.send(encodeFrame(response));
  }

  private answer(req: RpcRequest): unknown {
    const d = this.desktop;
    const p = req.params as Record<string, unknown>;
    switch (req.method) {
      case "hello":
        return d.hello;
      case "requestPermissions":
        return d.hello.permissions;
      case "apps":
        return d.apps;
      case "launch": {
        const app = { identity: String(p.identity), pid: 900, name: "Launched", frontmost: false };
        d.apps.push(app);
        return d.launchStarted === undefined ? app : { ...app, started: d.launchStarted };
      }
      case "windows":
        return d.windows.filter((w) => w.pid === p.pid).map(({ tree: _tree, ...w }) => w);
      case "tree": {
        const w = d.windows.find((x) => x.windowId === p.windowId);
        return { root: w?.tree ?? node({ role: "window" }), nodes: 1, ms: 1 };
      }
      case "find":
        return [];
      case "text":
        return { sent: String(p.text).length };
      case "focusWindow": {
        const win = d.windows.find((w) => w.windowId === p.windowId);
        if (win && d.focusMoves !== false) {
          const app = d.apps.find((a) => a.pid === win.pid);
          d.frontmost = {
            pid: win.pid,
            ...(app ? { identity: app.identity } : {}),
            focusedWindowId: win.windowId,
          };
          for (const w of d.windows) {
            if (w.pid === win.pid) w.focused = w === win;
          }
        }
        return null;
      }
      case "frontmost":
        return d.frontmost;
      case "hitTest":
        return d.hit;
      case "captureWindow":
        return { pngBase64: Buffer.from("png").toString("base64"), width: 800, height: 600 };
      case "humanIdleMs":
        return { ms: d.idleMs };
      case "axTreeEnable":
        return { state: d.axTree ?? "set" };
      case "axEnhancedEnable":
        return { state: d.axEnhanced ?? "set" };
      default:
        return null;
    }
  }
}

/** A helper and the client end of its pipe. */
export function fakeHelper(desktop?: FakeDesktop): {
  helper: FakeDesktopHelper;
  transport: DesktopTransport & { close(reason?: Error): void };
} {
  const [client, helperEnd] = memoryPipe();
  return { helper: new FakeDesktopHelper(helperEnd, desktop), transport: client };
}
