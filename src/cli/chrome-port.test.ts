import { describe, it, expect } from "vitest";
import { createServer, type AddressInfo } from "node:net";
import { portInUse } from "./chrome-port.js";

describe("portInUse", () => {
  it("is true while something listens on the port, false after it closes", async () => {
    const server = createServer((s) => s.destroy());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    expect(await portInUse(port)).toBe(true);
    await new Promise((r) => server.close(r));
    expect(await portInUse(port)).toBe(false);
  });
});
