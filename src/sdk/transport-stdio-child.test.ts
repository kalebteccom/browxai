import { afterEach, describe, expect, it, vi } from "vitest";

const spawned = vi.hoisted(() => [] as Array<{ env?: Record<string, string> }>);

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class {
    async connect(): Promise<void> {}
    async close(): Promise<void> {}
  },
}));
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
  StdioClientTransport: class {
    constructor(params: { env?: Record<string, string> }) {
      spawned.push(params);
    }
  },
}));

const { openStdioChildTransport } = await import("./transport-stdio-child.js");

afterEach(() => {
  vi.unstubAllEnvs();
  spawned.length = 0;
});

describe("stdio-child environment", () => {
  it("passes the parent's BROWX_* variables, with env laid over them", async () => {
    vi.stubEnv("BROWX_HEADLESS", "1");
    vi.stubEnv("BROWX_WORKSPACE", "/parent");
    vi.stubEnv("UNRELATED_TOKEN", "x");
    await openStdioChildTransport({ env: { BROWX_WORKSPACE: "/child", EXTRA: "y" } });
    expect(spawned[0]!.env).toMatchObject({
      BROWX_HEADLESS: "1",
      BROWX_WORKSPACE: "/child",
      EXTRA: "y",
    });
    expect(spawned[0]!.env).not.toHaveProperty("UNRELATED_TOKEN");
  });
});
