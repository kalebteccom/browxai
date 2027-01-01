import { describe, it, expect } from "vitest";
import { engineEntry, engineUsesBrowserProfile, engineIsAttachOnly } from "../registry.js";
import "./electron.engine.js";

describe("electron engine registration", () => {
  it("registers electron with usesBrowserProfile=false and attach-only semantics", () => {
    expect(engineEntry("electron").kind).toBe("electron");
    expect(engineUsesBrowserProfile("electron")).toBe(false);
    expect(engineIsAttachOnly("electron")).toBe(true);
  });

  it("refuses managed and incognito launches with cross-platform guidance", async () => {
    for (const launchMode of [undefined, "managed", "incognito"] as const) {
      const err = await engineEntry("electron")
        .makeAdapter(launchMode ? { launchMode } : {})
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      const message = (err as Error).message;
      expect(message).toMatch(/^electron-launch-not-supported:/);
      expect(message).toContain("--remote-debugging-port=9333");
      expect(message).toContain("macOS");
      expect(message).toContain("Linux");
      expect(message).toContain("Windows");
      expect(message).toContain("BROWX_ATTACH_CDP");
    }
  });
});
