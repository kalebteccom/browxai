// The capability testbed serves the harness on this machine, so it listens on loopback only.

import { Server, type AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { startServer } from "../../packages/capability-testbed/src/server/http.js";

afterEach(() => vi.restoreAllMocks());

it("the capability testbed listens on 127.0.0.1", async () => {
  const listen = vi.spyOn(Server.prototype, "listen");
  const running = await startServer(0);
  try {
    const server = listen.mock.contexts[0] as Server;
    expect((server.address() as AddressInfo).address).toBe("127.0.0.1");
  } finally {
    await running.close();
  }
});
