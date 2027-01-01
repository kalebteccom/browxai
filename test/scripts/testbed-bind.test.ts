// The capability testbed serves the harness on this machine, so it listens on loopback only.

import { connect, Server, type AddressInfo } from "node:net";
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

it("the capability testbed closes while a WebSocket is open", async () => {
  const running = await startServer(0);
  const client = connect(running.port, "127.0.0.1");
  const ended = new Promise<void>((resolve) => client.once("close", () => resolve()));
  client.on("error", () => undefined);
  const greeted = new Promise<string>((resolve) =>
    client.once("data", (chunk) => resolve(chunk.toString("latin1"))),
  );
  client.write(
    "GET /ws/echo HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGVzdGJlZC1zb2NrZXQ=\r\n\r\n",
  );
  expect(await greeted).toContain("101 Switching Protocols");
  await running.close();
  await ended;
});
