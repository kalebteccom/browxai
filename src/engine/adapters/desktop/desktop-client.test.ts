// The protocol client against the fake helper, over the in-memory pipe: the
// method table, the version check, refusals carrying the helper's code,
// timeouts, a crashed helper and malformed frames.

import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopHelperClient } from "./desktop-client.js";
import {
  decodeResponse,
  DESKTOP_METHODS,
  DESKTOP_PROTOCOL_VERSION,
  encodeFrame,
  LineDecoder,
} from "./desktop-protocol.js";
import { defaultDesktop, fakeHelper } from "./__fixtures__/fake-helper.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("framing", () => {
  it("one frame is one JSON line", () => {
    const line = encodeFrame({ jsonrpc: "2.0", id: 1, method: "apps", params: {} });
    expect(line.endsWith("\n")).toBe(true);
    expect(line.indexOf("\n")).toBe(line.length - 1);
  });

  it("LineDecoder joins split chunks and keeps the remainder", () => {
    const d = new LineDecoder();
    expect(d.push('{"a":')).toEqual([]);
    expect(d.push('1}\n{"b"')).toEqual(['{"a":1}']);
    expect(d.push(":2}\n\n")).toEqual(['{"b":2}']);
  });

  it("LineDecoder refuses a frame past its cap", () => {
    const d = new LineDecoder(8);
    expect(() => d.push("0123456789")).toThrow(/^desktop-helper-protocol-error: /);
  });

  it("decodeResponse refuses what is not JSON-RPC 2.0", () => {
    expect(() => decodeResponse("nope")).toThrow(/not JSON/);
    expect(() => decodeResponse('{"id":1,"result":1}')).toThrow(/not JSON-RPC 2.0/);
    expect(() => decodeResponse('{"jsonrpc":"2.0","result":1}')).toThrow(/no id/);
    expect(() => decodeResponse('{"jsonrpc":"2.0","id":1,"error":{}}')).toThrow(/malformed/);
    expect(decodeResponse('{"jsonrpc":"2.0","id":1,"result":null}')).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: null,
    });
  });

  it("the method table is the driver port plus nothing else", () => {
    expect(DESKTOP_METHODS).toEqual([
      "hello",
      "requestPermissions",
      "apps",
      "launch",
      "quit",
      "windows",
      "focusWindow",
      "tree",
      "find",
      "act",
      "setValue",
      "pointer",
      "keys",
      "text",
      "scroll",
      "frontmost",
      "hitTest",
      "captureWindow",
      "humanIdleMs",
      "axTreeEnable",
      "axTreeRestore",
      "axEnhancedEnable",
      "axEnhancedRestore",
      "close",
    ]);
  });
});

describe("DesktopHelperClient against the fake helper", () => {
  it("hello sends the protocol version and returns the helper's state", async () => {
    const { helper, transport } = fakeHelper();
    const client = new DesktopHelperClient(transport);
    const hello = await client.hello();
    expect(hello.protocol).toBe(DESKTOP_PROTOCOL_VERSION);
    expect(helper.calls[0]).toEqual({
      method: "hello",
      params: { protocol: DESKTOP_PROTOCOL_VERSION },
    });
  });

  it("requestPermissions returns permission state and answers not-applicable off macOS", async () => {
    const { helper: linuxHelper, transport: linuxTransport } = fakeHelper();
    const linuxClient = new DesktopHelperClient(linuxTransport);
    expect(await linuxClient.requestPermissions()).toEqual({
      accessibility: "not-applicable",
      screenRecording: "not-applicable",
    });
    expect(linuxHelper.calls[0]).toEqual({ method: "requestPermissions", params: {} });

    const macDesktop = defaultDesktop();
    macDesktop.hello.platform = "macos";
    macDesktop.hello.permissions = { accessibility: true, screenRecording: false };
    const { transport: macTransport } = fakeHelper(macDesktop);
    const macClient = new DesktopHelperClient(macTransport);
    expect(await macClient.requestPermissions()).toEqual({
      accessibility: true,
      screenRecording: false,
    });
  });

  it("refuses a helper on another protocol version", async () => {
    const desktop = defaultDesktop();
    desktop.hello.protocol = DESKTOP_PROTOCOL_VERSION + 1;
    const { transport } = fakeHelper(desktop);
    await expect(new DesktopHelperClient(transport).hello()).rejects.toThrow(
      /^desktop-helper-protocol-mismatch: /,
    );
  });

  it("drives every read and input method with the wire params the helper expects", async () => {
    const { helper, transport } = fakeHelper();
    const c = new DesktopHelperClient(transport);
    const target = { pid: 100, windowId: "w1" };
    const path = { pid: 100, windowId: "w1", indexPath: [0, 2] };
    await c.apps();
    await c.windows(100);
    await c.tree(100, "w1", {
      maxNodes: 10,
      maxDepth: 2,
      maxMs: 50,
      includeHidden: false,
      scope: "window",
    });
    await c.find({ pid: 100, identifier: "save" });
    await c.act(path, "press");
    await c.setValue(path, "hello");
    await c.pointer(target, { kind: "click", at: { x: 5, y: 5 }, button: "left" });
    await c.keys(target, { key: "s", modifiers: ["meta"] });
    expect(await c.text(target, "abc")).toEqual({ sent: 3 });
    await c.scroll(target, { x: 1, y: 1 }, 0, -3);
    await c.frontmost();
    await c.hitTest({ x: 5, y: 5 });
    const shot = await c.captureWindow("w1");
    expect(shot.png.toString()).toBe("png");
    expect(await c.humanIdleMs()).toBe(60_000);
    await c.focusWindow("w1");
    expect(await c.axTreeEnable(100)).toBe("set");
    await c.axTreeRestore(100);
    expect(await c.axEnhancedEnable(100)).toBe("set");
    await c.axEnhancedRestore(100);
    expect(helper.methods()).toEqual([
      "apps",
      "windows",
      "tree",
      "find",
      "act",
      "setValue",
      "pointer",
      "keys",
      "text",
      "scroll",
      "frontmost",
      "hitTest",
      "captureWindow",
      "humanIdleMs",
      "focusWindow",
      "axTreeEnable",
      "axTreeRestore",
      "axEnhancedEnable",
      "axEnhancedRestore",
    ]);
    expect(helper.calls.find((x) => x.method === "act")?.params).toEqual({ path, action: "press" });
    expect(helper.calls.find((x) => x.method === "axTreeEnable")?.params).toEqual({ pid: 100 });
    expect(helper.calls.find((x) => x.method === "axTreeRestore")?.params).toEqual({ pid: 100 });
    expect(helper.calls.find((x) => x.method === "axEnhancedEnable")?.params).toEqual({ pid: 100 });
    expect(helper.calls.find((x) => x.method === "axEnhancedRestore")?.params).toEqual({
      pid: 100,
    });
  });

  it("a helper refusal comes back as a DesktopError with the helper's code and data", async () => {
    const { helper, transport } = fakeHelper();
    helper.refuse("text", "desktop-focus-moved", "focus left the target after 32 characters", {
      sent: 32,
    });
    const c = new DesktopHelperClient(transport);
    const err = await c.text({ pid: 100, windowId: "w1" }, "x".repeat(64)).catch((e) => e);
    expect(err).toMatchObject({ code: "desktop-focus-moved", data: { sent: 32 } });
    expect(String(err.message)).toMatch(/^desktop-focus-moved: /);
  });

  it("times a call out and drops a late answer", async () => {
    vi.useFakeTimers();
    const { helper, transport } = fakeHelper();
    helper.never("apps");
    const c = new DesktopHelperClient(transport, { timeoutMs: 100 });
    const pending = c.apps();
    const assertion = expect(pending).rejects.toThrow(/^desktop-helper-timeout: .*`apps`/);
    await vi.advanceTimersByTimeAsync(150);
    await assertion;
  });

  it("gives a tree walk its own budget plus the margin before it times out", async () => {
    vi.useFakeTimers();
    const { helper, transport } = fakeHelper();
    helper.never("tree");
    const c = new DesktopHelperClient(transport, { timeoutMs: 100 });
    let settled = false;
    const p = c
      .tree(100, "w1", {
        maxNodes: 1,
        maxDepth: 1,
        maxMs: 1_000,
        includeHidden: false,
        scope: "window",
      })
      .catch((e: Error) => {
        settled = true;
        return e;
      });
    await vi.advanceTimersByTimeAsync(500);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(700);
    expect(String(((await p) as Error).message)).toMatch(/^desktop-helper-timeout: /);
  });

  const INPUT_AND_CAPTURE = ["pointer", "keys", "text", "scroll", "captureWindow"] as const;
  it.each([
    ["linux", true, 90_000, INPUT_AND_CAPTURE],
    ["linux", false, 0, INPUT_AND_CAPTURE],
    ["macos", false, 15_000, ["captureWindow"]],
  ] as const)(
    "outlasts what the %s helper (portal: %s) waits inside a call",
    async (platform, usesPortal, wait, methods) => {
      vi.useFakeTimers();
      const target = { pid: 100, windowId: "w1" };
      const at = { x: 1, y: 1 };
      const calls = {
        pointer: (c: DesktopHelperClient) =>
          c.pointer(target, { kind: "move", at, button: "left" }),
        keys: (c: DesktopHelperClient) => c.keys(target, { key: "a", modifiers: [] }),
        text: (c: DesktopHelperClient) => c.text(target, "a"),
        scroll: (c: DesktopHelperClient) => c.scroll(target, at, 0, 1),
        captureWindow: (c: DesktopHelperClient) => c.captureWindow("w1"),
      };
      for (const method of methods) {
        const desktop = defaultDesktop();
        desktop.hello.platform = platform;
        const { helper, transport } = fakeHelper(desktop);
        helper.never(method);
        const c = new DesktopHelperClient(transport, { timeoutMs: 100, usesPortal });
        await c.hello();
        let error: Error | undefined;
        const call = calls[method](c).catch((e: Error) => void (error = e));
        await vi.advanceTimersByTimeAsync(wait + 50);
        expect(error).toBeUndefined();
        await vi.advanceTimersByTimeAsync(100);
        await call;
        expect(error?.message).toMatch(/^desktop-helper-timeout: /);
      }
    },
  );

  it("a crashed helper rejects the pending call and every later one", async () => {
    const { helper, transport } = fakeHelper();
    helper.never("apps");
    const c = new DesktopHelperClient(transport);
    const pending = c.apps();
    helper.crash();
    await expect(pending).rejects.toThrow(/^desktop-helper-closed: .*helper exited/);
    await expect(c.frontmost()).rejects.toThrow(/^desktop-helper-closed: /);
  });

  it("a busy refusal before any request ends the connection with its code", async () => {
    const { helper, transport } = fakeHelper();
    helper.never("apps");
    const c = new DesktopHelperClient(transport);
    const pending = c.apps();
    helper.sendRaw(
      encodeFrame({
        jsonrpc: "2.0",
        id: 0,
        error: {
          code: -32000,
          message: "the desktop helper is already serving 8 connections; close one and retry.",
          data: { code: "desktop-helper-busy" },
        },
      }),
    );
    await expect(pending).rejects.toThrow(/^desktop-helper-busy: .*8 connections/);
    await expect(c.frontmost()).rejects.toThrow(/^desktop-helper-busy: /);
  });

  it("an id 0 refusal with another code changes nothing", async () => {
    const { helper, transport } = fakeHelper();
    const c = new DesktopHelperClient(transport);
    helper.sendRaw(
      encodeFrame({
        jsonrpc: "2.0",
        id: 0,
        error: {
          code: -32600,
          message: "malformed",
          data: { code: "desktop-helper-protocol-error" },
        },
      }),
    );
    await expect(c.apps()).resolves.toBeDefined();
  });

  it("a malformed frame from the helper closes the connection", async () => {
    const { helper, transport } = fakeHelper();
    helper.never("apps");
    const c = new DesktopHelperClient(transport);
    const pending = c.apps();
    helper.sendRaw("not json\n");
    await expect(pending).rejects.toThrow(/^desktop-helper-protocol-error: /);
  });

  it("close tells the helper and then refuses further calls", async () => {
    const { helper, transport } = fakeHelper();
    const c = new DesktopHelperClient(transport);
    await c.close();
    expect(helper.methods()).toEqual(["close"]);
    await expect(c.apps()).rejects.toThrow(/^desktop-helper-closed: /);
  });

  it("coalesces concurrent close() calls and bounds the close RPC to 1000 ms", async () => {
    vi.useFakeTimers();
    const { helper, transport } = fakeHelper();
    helper.never("close");
    let closes = 0;
    const wrapped = {
      send: (line: string) => transport.send(line),
      onData: (listener: (chunk: string) => void) => transport.onData(listener),
      onClose: (listener: (reason?: Error) => void) => transport.onClose(listener),
      close: () => {
        closes += 1;
        transport.close();
      },
    };
    const c = new DesktopHelperClient(wrapped, { timeoutMs: 10_000 });
    const p1 = c.close();
    const p2 = c.close();
    expect(p1).toBe(p2);
    await vi.advanceTimersByTimeAsync(1_050);
    await Promise.all([p1, p2]);
    expect(closes).toBe(1);
    expect(helper.methods()).toEqual(["close"]);
    await expect(c.apps()).rejects.toThrow(/^desktop-helper-closed: /);
  });

  it("cleans up pending entry and timer if transport.send throws synchronously", async () => {
    vi.useFakeTimers();
    const { transport } = fakeHelper();
    const throwing = {
      send: () => {
        throw new Error("broken pipe");
      },
      onData: (listener: (chunk: string) => void) => transport.onData(listener),
      onClose: (listener: (reason?: Error) => void) => transport.onClose(listener),
      close: () => transport.close(),
    };
    const c = new DesktopHelperClient(throwing, { timeoutMs: 1_000 });
    await expect(c.apps()).rejects.toThrow("broken pipe");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closes the transport when the helper responds with helperBusy", async () => {
    const { helper, transport } = fakeHelper();
    helper.never("apps");
    let closed = false;
    const wrapped = {
      send: (line: string) => transport.send(line),
      onData: (listener: (chunk: string) => void) => transport.onData(listener),
      onClose: (listener: (reason?: Error) => void) => transport.onClose(listener),
      close: () => {
        closed = true;
        transport.close();
      },
    };
    const c = new DesktopHelperClient(wrapped);
    const pending = c.apps();
    helper.sendRaw(
      encodeFrame({
        jsonrpc: "2.0",
        id: 0,
        error: {
          code: -32000,
          message: "desktop-helper-busy: already serving 8 connections",
          data: { code: "desktop-helper-busy" },
        },
      }),
    );
    await expect(pending).rejects.toThrow(/^desktop-helper-busy: already serving 8 connections$/);
    expect(closed).toBe(true);
  });

  it("deduplicates repeated error code prefixes from helper refusals", async () => {
    const { helper, transport } = fakeHelper();
    helper.refuse("apps", "desktop-focus-moved", "focus left the target");
    const c = new DesktopHelperClient(transport);
    const err = await c.apps().catch((e) => e);
    expect(String(err.message)).toBe("desktop-focus-moved: focus left the target");
  });
});
