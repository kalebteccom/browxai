import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../engine/adapters/chromium.engine.js";
import { log } from "../util/logging.js";
import { resetSandboxState, sandboxProbe } from "../session/chromium-sandbox-launch.js";
import { warnSandboxAtServerStart } from "./sandbox-start.js";

const root = { platform: "linux" as const, uid: 0 };
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  resetSandboxState();
  warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
  vi.spyOn(sandboxProbe, "gather").mockReturnValue(root);
});
afterEach(() => vi.restoreAllMocks());

describe("warnSandboxAtServerStart", () => {
  it("warns for a chromium server that launches its sessions", () => {
    warnSandboxAtServerStart({}, { daemonSocket: "/w/b.sock" }, "chromium", "persistent");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain("/w/b.sock");
  });

  it("says nothing for an attached default, an attach-only engine or another engine", () => {
    warnSandboxAtServerStart({}, {}, "chromium", "attached");
    warnSandboxAtServerStart({}, {}, "electron", "attached");
    warnSandboxAtServerStart({}, {}, "firefox", "persistent");
    expect(warn).not.toHaveBeenCalled();
  });
});
