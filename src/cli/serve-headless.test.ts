// `serve` passes no `headless` start option, which would outrank the saved
// config. BROWX_HEADLESS reaches the server through the config store's env layer.

import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const createServer = vi.hoisted(() =>
  vi.fn(async (_opts: Record<string, unknown>) => {
    throw new Error("stop at createServer");
  }),
);
vi.mock("../server.js", () => ({ createServer }));
vi.mock("./serve-windows-pipe.js", () => ({
  createDefaultWindowsPipeListener: () => ({
    start: async () => undefined,
    isActive: () => true,
    close: async () => undefined,
  }),
}));

import { runServe } from "./serve.js";

afterEach(() => vi.unstubAllEnvs());

describe("browxai serve", () => {
  it("leaves headless to the config store", async () => {
    vi.stubEnv("BROWX_HEADLESS", "1");
    const socket = join(tmpdir(), `browxai-headless-${process.pid}.sock`);
    await expect(runServe(["--socket", socket])).rejects.toThrow("stop at createServer");
    expect(createServer.mock.calls[0]![0].headless).toBeUndefined();
  });
});
