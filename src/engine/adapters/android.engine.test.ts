import { describe, it, expect, vi, afterEach } from "vitest";
import type { BrowserSession } from "../../session/types.js";

const openAndroidByobSessionMock = vi.hoisted(() => vi.fn());
vi.mock("../../session/byob-attach.js", () => ({
  openAndroidByobSession: openAndroidByobSessionMock,
}));

import "./android.engine.js";
import { engineEntry } from "../registry.js";

afterEach(() => {
  openAndroidByobSessionMock.mockReset();
});

describe("android.engine registration and launch dispatch", () => {
  it("registers android with capabilities, substrates, and postWire", () => {
    const entry = engineEntry("android");
    expect(entry.kind).toBe("android");
    expect(entry.capabilities.engine).toBe("android");
    expect(typeof entry.makeSubstrates).toBe("function");
    expect(typeof entry.postWire).toBe("function");
  });

  it("refuses managed and incognito launch modes with android-launch-not-supported", async () => {
    const entry = engineEntry("android");
    await expect(entry.makeAdapter({ launchMode: "managed" })).rejects.toThrow(
      /android-launch-not-supported/,
    );
    await expect(entry.makeAdapter({ launchMode: "incognito" })).rejects.toThrow(
      /android-launch-not-supported/,
    );
    expect(openAndroidByobSessionMock).not.toHaveBeenCalled();
  });

  it("delegates byob launchMode to openAndroidByobSession", async () => {
    const fakeSession = { engine: "android" } as unknown as BrowserSession;
    openAndroidByobSessionMock.mockResolvedValue(fakeSession);
    const entry = engineEntry("android");
    const opts = { launchMode: "byob" as const, sessionId: "s-byob" };
    await expect(entry.makeAdapter(opts)).resolves.toBe(fakeSession);
    expect(openAndroidByobSessionMock).toHaveBeenCalledWith(opts);
  });
});
