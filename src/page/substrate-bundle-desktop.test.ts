import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../session/registry.js";
import { DESKTOP_PORT_NOT_BUILT, desktopSubstrateBundle } from "./substrate-bundle-desktop.js";

describe("desktopSubstrateBundle before any helper ships", () => {
  it("every port throws on first use, naming the port and the engine", () => {
    const bundle = desktopSubstrateBundle("linux-app");
    const entry = {} as SessionEntry;
    for (const [port, select] of Object.entries(bundle)) {
      const substrate = (select as (e: SessionEntry) => Record<string, unknown>)(entry);
      expect(() => substrate.anything, port).toThrow(
        new RegExp(`^${DESKTOP_PORT_NOT_BUILT}: the linux-app engine has no ${port} substrate`),
      );
    }
  });
});
