import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../session/registry.js";
import { DESKTOP_PORT_NOT_BUILT, desktopSubstrateBundle } from "./substrate-bundle-desktop.js";

describe("desktopSubstrateBundle", () => {
  it("omitted sub-interfaces (storage, script, emulation) throw on access", () => {
    const bundle = desktopSubstrateBundle("macos-app");
    const entry = {} as SessionEntry;
    for (const port of ["storage", "script", "emulation"] as const) {
      const substrate = bundle[port](entry) as unknown as Record<string, unknown>;
      expect(() => substrate.anything, port).toThrow(
        new RegExp(
          `^${DESKTOP_PORT_NOT_BUILT}: the macos-app engine declares no "${port}" sub-interface`,
        ),
      );
    }
  });

  it("actions refuses cleanly with desktop-input-not-built instead of throwing", async () => {
    const bundle = desktopSubstrateBundle("macos-app");
    const actions = bundle.actions({} as SessionEntry);
    const res = await actions.click({ target: { ref: "e1" } });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/^desktop-input-not-built: /);
  });

  it("network supports wiring attach/setSecrets without throwing", async () => {
    const bundle = desktopSubstrateBundle("macos-app");
    const net = bundle.network({} as SessionEntry);
    await expect(net.attach()).resolves.toBeUndefined();
    expect(() => net.setSecrets({} as never)).not.toThrow();
  });
});
