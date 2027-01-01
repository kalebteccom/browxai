import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engineEntry } from "../registry.js";
import { FIREFOX_CAPABILITIES } from "../capabilities.js";
import { MOZ_FIREFOX_CHANNEL, PlaywrightFirefoxAdapter } from "./playwright-firefox.js";
import { log } from "../../util/logging.js";
import "./firefox.engine.js";

const LAUNCH_STUBBED = new Error("launch stubbed");

let workspaceRoot: string;
let originalWorkspace: string | undefined;
let originalChannel: string | undefined;

beforeAll(() => {
  originalWorkspace = process.env.BROWX_WORKSPACE;
  originalChannel = process.env.BROWX_FIREFOX_CHANNEL;
  workspaceRoot = mkdtempSync(join(tmpdir(), "browxai-firefox-engine-"));
  process.env.BROWX_WORKSPACE = workspaceRoot;
});

afterAll(() => {
  if (originalWorkspace === undefined) delete process.env.BROWX_WORKSPACE;
  else process.env.BROWX_WORKSPACE = originalWorkspace;
  if (originalChannel === undefined) delete process.env.BROWX_FIREFOX_CHANNEL;
  else process.env.BROWX_FIREFOX_CHANNEL = originalChannel;
  rmSync(workspaceRoot, { recursive: true, force: true });
});

beforeEach(() => {
  delete process.env.BROWX_FIREFOX_CHANNEL;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("firefox engine — registration metadata", () => {
  it("registers firefox with non-deep capabilities and Playwright factories", () => {
    const entry = engineEntry("firefox");
    expect(entry.kind).toBe("firefox");
    expect(entry.capabilities).toBe(FIREFOX_CAPABILITIES);
    expect(entry.capabilities.deep).toBe(false);
    expect(typeof entry.makeAdapter).toBe("function");
    expect(typeof entry.makeSubstrates).toBe("function");
    expect(typeof entry.postWire).toBe("function");
  });
});

describe("firefox engine — BYOB attach refusal", () => {
  it("rejects with firefox-attach-not-supported before checking BROWX_ATTACH_CDP", async () => {
    await expect(engineEntry("firefox").makeAdapter({ launchMode: "byob" })).rejects.toThrow(
      /^firefox-attach-not-supported: /,
    );
    await expect(
      engineEntry("firefox").makeAdapter({
        launchMode: "byob",
        attachCdp: "http://192.168.1.10:9222",
      }),
    ).rejects.toThrow(/^firefox-attach-not-supported: /);
  });
});

describe("firefox engine — incognito launch options", () => {
  it("passes headless from buildIncognitoLaunchOptions and warns on disableWebSecurity", async () => {
    const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const launchSpy = vi
      .spyOn(PlaywrightFirefoxAdapter.prototype, "launchEphemeral")
      .mockRejectedValue(LAUNCH_STUBBED);

    await expect(
      engineEntry("firefox").makeAdapter({
        launchMode: "incognito",
        headless: true,
        disableWebSecurity: true,
      }),
    ).rejects.toThrow(LAUNCH_STUBBED);

    expect(launchSpy).toHaveBeenCalledTimes(1);
    expect(launchSpy.mock.calls[0]![0].launchOptions).toEqual({ headless: true });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("disableWebSecurity is not wired on the firefox engine"),
    );
  });
});

describe("firefox engine — managed extension warning", () => {
  it("warns that extensionPaths are Chromium-only and suppresses misleading info log", async () => {
    const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(log, "info").mockImplementation(() => undefined);
    const launchSpy = vi
      .spyOn(PlaywrightFirefoxAdapter.prototype, "launchPersistent")
      .mockRejectedValue(LAUNCH_STUBBED);

    await expect(
      engineEntry("firefox").makeAdapter({
        launchMode: "managed",
        extensionPaths: ["/tmp/ext-a"],
      }),
    ).rejects.toThrow(LAUNCH_STUBBED);

    expect(launchSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Chromium-only and are not loaded on the firefox engine"),
      { count: 1, paths: ["/tmp/ext-a"] },
    );
    expect(infoSpy).not.toHaveBeenCalledWith(
      expect.stringContaining("loading extensions"),
      expect.anything(),
    );
  });

  it("does not warn about extensions when extensionPaths is absent or empty", async () => {
    const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    vi.spyOn(PlaywrightFirefoxAdapter.prototype, "launchPersistent").mockRejectedValue(
      LAUNCH_STUBBED,
    );

    await expect(engineEntry("firefox").makeAdapter({ launchMode: "managed" })).rejects.toThrow(
      LAUNCH_STUBBED,
    );
    await expect(
      engineEntry("firefox").makeAdapter({ launchMode: "managed", extensionPaths: [] }),
    ).rejects.toThrow(LAUNCH_STUBBED);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe("firefox engine — BROWX_FIREFOX_CHANNEL env handling", () => {
  it("trims and forwards moz-firefox with a warning on managed and incognito launches", async () => {
    process.env.BROWX_FIREFOX_CHANNEL = `  ${MOZ_FIREFOX_CHANNEL}  `;
    const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const persistentSpy = vi
      .spyOn(PlaywrightFirefoxAdapter.prototype, "launchPersistent")
      .mockRejectedValue(LAUNCH_STUBBED);
    const ephemeralSpy = vi
      .spyOn(PlaywrightFirefoxAdapter.prototype, "launchEphemeral")
      .mockRejectedValue(LAUNCH_STUBBED);

    await expect(engineEntry("firefox").makeAdapter({ launchMode: "managed" })).rejects.toThrow(
      LAUNCH_STUBBED,
    );
    await expect(engineEntry("firefox").makeAdapter({ launchMode: "incognito" })).rejects.toThrow(
      LAUNCH_STUBBED,
    );

    expect(persistentSpy).toHaveBeenCalledTimes(1);
    expect(ephemeralSpy).toHaveBeenCalledTimes(1);
    expect((persistentSpy.mock.contexts[0] as { channel?: string }).channel).toBe(
      MOZ_FIREFOX_CHANNEL,
    );
    expect((ephemeralSpy.mock.contexts[0] as { channel?: string }).channel).toBe(
      MOZ_FIREFOX_CHANNEL,
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("experimental and currently has known WebDriver BiDi gaps"),
    );
    expect(warnSpy).toHaveBeenCalledTimes(2);
  });

  it("rejects an unknown BROWX_FIREFOX_CHANNEL before launching", async () => {
    process.env.BROWX_FIREFOX_CHANNEL = "nightly";
    const persistentSpy = vi.spyOn(PlaywrightFirefoxAdapter.prototype, "launchPersistent");

    await expect(engineEntry("firefox").makeAdapter({ launchMode: "managed" })).rejects.toThrow(
      /unknown value "nightly"/,
    );
    expect(persistentSpy).not.toHaveBeenCalled();
  });
});
