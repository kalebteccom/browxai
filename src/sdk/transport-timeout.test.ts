import { describe, it, expect, vi } from "vitest";

const calls = vi.hoisted(() => [] as Array<{ timeout?: number } | undefined>);

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class {
    async connect(): Promise<void> {}
    async close(): Promise<void> {}
    async callTool(_p: unknown, _schema: unknown, opts?: { timeout?: number }) {
      calls.push(opts);
      return { content: [{ type: "text", text: "{}" }] };
    }
  },
}));
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
  StdioClientTransport: class {},
}));
vi.mock("../transport/socket-guard.js", () => ({
  connectOwnSocket: async () => ({ destroy: () => undefined }),
}));
vi.mock("../transport/socket-transport.js", () => ({ SocketTransport: class {} }));

const { MAX_ACTION_TIMEOUT_MS } = await import("../util/deadline.js");
const { openSocketTransport } = await import("./transport-socket.js");
const { openStdioChildTransport } = await import("./transport-stdio-child.js");

describe.each([
  ["socket", () => openSocketTransport({ endpoint: "unix:///tmp/x.sock" })],
  ["stdio-child", () => openStdioChildTransport()],
])("%s transport", (_name, open) => {
  it("waits just past the longest tool deadline", async () => {
    calls.length = 0;
    const transport = await open();
    await transport.dispatch("await_human", {});
    expect(calls[0]?.timeout).toBeGreaterThan(MAX_ACTION_TIMEOUT_MS);
    expect(calls[0]?.timeout).toBeLessThanOrEqual(MAX_ACTION_TIMEOUT_MS + 5 * 60_000);
    await transport.close();
  });
});
