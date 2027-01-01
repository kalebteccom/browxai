// Transport lifecycle and malformed-envelope regression tests — exercises
// connect-failure cleanup, concurrent close() deduplication, and malformed
// response guards across socket, stdio-child, in-process, and createBrowxai.

import { beforeEach, describe, expect, it, vi } from "vitest";

const state: {
  socketDestroyed: number;
  socketErrorListenerAttached: boolean;
  socketThrowInTransportCtor: boolean;
  clientConnectError: Error | undefined;
  clientConnectCallsTransportClose: boolean;
  clientCloseImpl: () => Promise<void>;
  clientCloseCalls: number;
  clientCallToolResult: unknown;
  stdioCloseImpl: () => Promise<void>;
  stdioCloseCalls: number;
  serverShutdownImpl: () => Promise<void>;
  serverShutdownCalls: number;
  serverHandlerResult: unknown;
} = vi.hoisted(() => ({
  socketDestroyed: 0,
  socketErrorListenerAttached: false,
  socketThrowInTransportCtor: false,
  clientConnectError: undefined,
  clientConnectCallsTransportClose: false,
  clientCloseImpl: async () => undefined,
  clientCloseCalls: 0,
  clientCallToolResult: { content: [{ type: "text", text: "{}" }] },
  stdioCloseImpl: async () => undefined,
  stdioCloseCalls: 0,
  serverShutdownImpl: async () => undefined,
  serverShutdownCalls: 0,
  serverHandlerResult: { content: [{ type: "text", text: "{}" }] },
}));

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class {
    private _transport: { close?: () => Promise<void> } | undefined;
    async connect(t: { close?: () => Promise<void> }): Promise<void> {
      this._transport = t;
      if (state.clientConnectError) {
        if (state.clientConnectCallsTransportClose) {
          void this.close();
        }
        throw state.clientConnectError;
      }
    }
    async close(): Promise<void> {
      state.clientCloseCalls++;
      await state.clientCloseImpl();
      await this._transport?.close?.();
    }
    async callTool(): Promise<unknown> {
      return state.clientCallToolResult;
    }
  },
}));

vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
  StdioClientTransport: class {
    async close(): Promise<void> {
      state.stdioCloseCalls++;
      await state.stdioCloseImpl();
    }
  },
}));

vi.mock("../../src/transport/socket-guard.js", () => ({
  connectOwnSocket: async () => ({
    on: (ev: string) => {
      if (ev === "error") state.socketErrorListenerAttached = true;
    },
    destroy: () => {
      state.socketDestroyed++;
    },
  }),
}));

vi.mock("../../src/transport/socket-transport.js", () => ({
  SocketTransport: class {
    constructor() {
      if (state.socketThrowInTransportCtor) {
        throw new Error("boom in SocketTransport ctor");
      }
    }
    async close(): Promise<void> {}
  },
}));

vi.mock("../../src/server.js", () => ({
  NAME: "browxai",
  VERSION: "0.0.0-test",
  createServer: async () => ({
    handlers: {},
    wireHandlers: {
      probe: async () => state.serverHandlerResult,
    },
    shutdown: async () => {
      state.serverShutdownCalls++;
      await state.serverShutdownImpl();
    },
  }),
}));

const { connectSocketClient, openSocketTransport } =
  await import("../../src/sdk/transport-socket.js");
const { openStdioChildTransport } = await import("../../src/sdk/transport-stdio-child.js");
const { openInProcessTransport } = await import("../../src/sdk/transport-in-process.js");
const { createBrowxai } = await import("../../src/sdk/index.js");

beforeEach(() => {
  state.socketDestroyed = 0;
  state.socketErrorListenerAttached = false;
  state.socketThrowInTransportCtor = false;
  state.clientConnectError = undefined;
  state.clientConnectCallsTransportClose = false;
  state.clientCloseImpl = async () => undefined;
  state.clientCloseCalls = 0;
  state.clientCallToolResult = { content: [{ type: "text", text: "{}" }] };
  state.stdioCloseImpl = async () => undefined;
  state.stdioCloseCalls = 0;
  state.serverShutdownImpl = async () => undefined;
  state.serverShutdownCalls = 0;
  state.serverHandlerResult = { content: [{ type: "text", text: "{}" }] };
});

describe("transport lifecycle hardening", () => {
  it("connectSocketClient destroys socket with an error listener if SocketTransport constructor throws", async () => {
    state.socketThrowInTransportCtor = true;
    await expect(connectSocketClient("/tmp/x.sock")).rejects.toThrow(/boom in SocketTransport/);
    expect(state.socketErrorListenerAttached).toBe(true);
    expect(state.socketDestroyed).toBe(1);
  });

  it("connectSocketClient destroys socket and closes client if connect rejects", async () => {
    state.clientConnectError = new Error("handshake failed");
    await expect(connectSocketClient("/tmp/x.sock")).rejects.toThrow(/handshake failed/);
    expect(state.socketErrorListenerAttached).toBe(true);
    expect(state.socketDestroyed).toBe(1);
    expect(state.clientCloseCalls).toBe(1);
  });

  it("openSocketTransport deduplicates concurrent close() and handles non-array content", async () => {
    let release!: () => void;
    state.clientCloseImpl = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    state.clientCallToolResult = { content: "not-an-array" };
    const t = await openSocketTransport({ endpoint: "unix:///tmp/x.sock" });
    expect(await t.dispatch("probe", {})).toEqual({ content: [] });

    let secondDone = false;
    const p1 = t.close();
    const p2 = t.close().then(() => {
      secondDone = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(state.clientCloseCalls).toBe(1);
    expect(secondDone).toBe(false);
    release();
    await Promise.all([p1, p2]);
    expect(secondDone).toBe(true);
  });

  it("openStdioChildTransport awaits deduplicated transport.close() on connect failure", async () => {
    let release!: () => void;
    let connectRejected = false;
    state.clientConnectError = new Error("init failed");
    state.clientConnectCallsTransportClose = true;
    state.stdioCloseImpl = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });

    const p = openStdioChildTransport().then(
      () => undefined,
      (err: unknown) => {
        connectRejected = true;
        return err;
      },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(state.stdioCloseCalls).toBe(1);
    expect(connectRejected).toBe(false);
    release();
    const err = await p;
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("init failed");
    expect(state.stdioCloseCalls).toBe(1);
  });

  it("openStdioChildTransport deduplicates concurrent close() and handles non-array content", async () => {
    let release!: () => void;
    state.stdioCloseImpl = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    state.clientCallToolResult = null;
    const t = await openStdioChildTransport();
    expect(await t.dispatch("probe", {})).toEqual({ content: [] });

    let secondDone = false;
    const p1 = t.close();
    const p2 = t.close().then(() => {
      secondDone = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(state.stdioCloseCalls).toBe(1);
    expect(secondDone).toBe(false);
    release();
    await Promise.all([p1, p2]);
    expect(secondDone).toBe(true);
  });

  it("openInProcessTransport handles malformed responses and deduplicates concurrent close()", async () => {
    const t = await openInProcessTransport();
    state.serverHandlerResult = null;
    expect(await t.dispatch("probe", {})).toEqual({ content: [] });

    state.serverHandlerResult = {
      isError: true,
      content: [null, { type: "text", text: 42 }, { type: "text", text: "masked error" }],
    };
    await expect(t.dispatch("probe", {})).rejects.toThrow("masked error");

    let release!: () => void;
    state.serverShutdownImpl = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    let secondDone = false;
    const p1 = t.close();
    const p2 = t.close().then(() => {
      secondDone = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(state.serverShutdownCalls).toBe(1);
    expect(secondDone).toBe(false);
    release();
    await Promise.all([p1, p2]);
    expect(secondDone).toBe(true);
  });

  it("createBrowxai({ capabilities: [] }) stays empty instead of widening to defaults", async () => {
    const client = await createBrowxai({ capabilities: [] });
    try {
      expect(client.capabilities.size).toBe(0);
      expect(client.exposedTools).not.toContain("snapshot");
      expect(client.exposedTools).not.toContain("navigate");
      expect(client.exposedTools).not.toContain("click");
    } finally {
      await client.close();
    }
  });
});
