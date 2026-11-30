import { describe, expect, it } from "vitest";
import { DesktopHelperClient } from "../engine/adapters/desktop/desktop-client.js";
import { defaultDesktop, fakeHelper } from "../engine/adapters/desktop/__fixtures__/fake-helper.js";
import type { DesktopSessionHandle } from "../engine/index.js";
import type { SessionEntry } from "../session/registry.js";
import { RefRegistry } from "./refs.js";
import { DESKTOP_PORT_NOT_BUILT, desktopSubstrateBundle } from "./substrate-bundle-desktop.js";

function desktopEntry(): SessionEntry {
  const { transport } = fakeHelper(defaultDesktop());
  const driver = new DesktopHelperClient(transport);
  const handle: DesktopSessionHandle = {
    engine: "macos-app",
    platform: "macos",
    target: { identity: "com.example.fixture", pid: 100, name: "Fixture", launched: false },
    driver,
    guard: {
      canonical: (s) => s,
      listed: () => true,
      verdict: (_v, id) => ({ kind: "allow", identity: id }),
      take: () => undefined,
    },
    close: () => driver.close(),
  };
  return {
    session: { engine: "macos-app", desktop: () => handle },
    refs: new RefRegistry(),
  } as unknown as SessionEntry;
}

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

  it("actions wires DesktopActionSubstrate and refuses browser-only verbs cleanly", async () => {
    const bundle = desktopSubstrateBundle("macos-app");
    const actions = bundle.actions(desktopEntry());
    const nav = await actions.navigate({ url: "https://example.com" });
    expect(nav.ok).toBe(false);
    expect(nav.error).toMatch(/no URL bar/);

    const gesture = await actions.gesture({
      kind: "swipe",
      from: { x: 0, y: 0 },
      to: { x: 10, y: 0 },
      durationMs: 100,
    });
    expect(gesture).toMatchObject({ kind: "refusal", engine: "macos-app" });
  });

  it("network supports wiring attach/setSecrets without throwing", async () => {
    const bundle = desktopSubstrateBundle("macos-app");
    const net = bundle.network({} as SessionEntry);
    await expect(net.attach()).resolves.toBeUndefined();
    expect(() => net.setSecrets({} as never)).not.toThrow();
  });
});
