import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engineEntry } from "../registry.js";
import { WEBKIT_CAPABILITIES } from "../capabilities.js";
import { PlaywrightWebKitAdapter } from "./playwright-webkit.js";
import { log } from "../../util/logging.js";
import "./webkit.engine.js";

const LAUNCH_STUBBED = new Error("launch stubbed");

let workspaceRoot: string;
let originalWorkspace: string | undefined;
let originalFirefoxChannel: string | undefined;

beforeAll(() => {
  originalWorkspace = process.env.BROWX_WORKSPACE;
  originalFirefoxChannel = process.env.BROWX_FIREFOX_CHANNEL;
  workspaceRoot = mkdtempSync(join(tmpdir(), "browxai-webkit-engine-"));
  process.env.BROWX_WORKSPACE = workspaceRoot;
});

afterAll(() => {
  if (originalWorkspace === undefined) delete process.env.BROWX_WORKSPACE;
  else process.env.BROWX_WORKSPACE = originalWorkspace;
  if (originalFirefoxChannel === undefined) delete process.env.BROWX_FIREFOX_CHANNEL;
  else process.env.BROWX_FIREFOX_CHANNEL = originalFirefoxChannel;
  rmSync(workspaceRoot, { recursive: true, force: true });
});

beforeEach(() => {
  delete process.env.BROWX_FIREFOX_CHANNEL;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("webkit engine — registration metadata", () => {
  it("registers webkit with non-deep capabilities and Playwright factories", () => {
    const entry = engineEntry("webkit");
    expect(entry.kind).toBe("webkit");
    expect(entry.capabilities).toBe(WEBKIT_CAPABILITIES);
    expect(entry.capabilities.deep).toBe(false);
    expect(typeof entry.makeAdapter).toBe("function");
    expect(typeof entry.makeSubstrates).toBe("function");
    expect(typeof entry.postWire).toBe("function");
  });
});

describe("webkit engine — BYOB attach refusal", () => {
  it("rejects with webkit-attach-not-supported before checking BROWX_ATTACH_CDP", async () => {
    await expect(engineEntry("webkit").makeAdapter({ launchMode: "byob" })).rejects.toThrow(
      /^webkit-attach-not-supported: /,
    );
    await expect(
      engineEntry("webkit").makeAdapter({
        launchMode: "byob",
        attachCdp: "http://192.168.1.10:9222",
      }),
    ).rejects.toThrow(/^webkit-attach-not-supported: /);
  });
});

describe("webkit engine — incognito launch options", () => {
  it("passes headless from buildIncognitoLaunchOptions and warns on disableWebSecurity", async () => {
    const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const launchSpy = vi
      .spyOn(PlaywrightWebKitAdapter.prototype, "launchEphemeral")
      .mockRejectedValue(LAUNCH_STUBBED);

    await expect(
      engineEntry("webkit").makeAdapter({
        launchMode: "incognito",
        headless: true,
        disableWebSecurity: true,
      }),
    ).rejects.toThrow(LAUNCH_STUBBED);

    expect(launchSpy).toHaveBeenCalledTimes(1);
    expect(launchSpy.mock.calls[0]![0].launchOptions).toEqual({ headless: true });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("disableWebSecurity is not wired on the webkit engine"),
    );
  });
});

describe("webkit engine — managed extension warning", () => {
  it("warns that extensionPaths are Chromium-only and suppresses misleading info log", async () => {
    const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(log, "info").mockImplementation(() => undefined);
    const launchSpy = vi
      .spyOn(PlaywrightWebKitAdapter.prototype, "launchPersistent")
      .mockRejectedValue(LAUNCH_STUBBED);

    await expect(
      engineEntry("webkit").makeAdapter({
        launchMode: "managed",
        extensionPaths: ["/tmp/ext-a"],
      }),
    ).rejects.toThrow(LAUNCH_STUBBED);

    expect(launchSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Chromium-only and are not loaded on the webkit engine"),
      { count: 1, paths: ["/tmp/ext-a"] },
    );
    expect(infoSpy).not.toHaveBeenCalledWith(
      expect.stringContaining("loading extensions"),
      expect.anything(),
    );
  });

  it("does not warn about extensions when extensionPaths is absent or empty", async () => {
    const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    vi.spyOn(PlaywrightWebKitAdapter.prototype, "launchPersistent").mockRejectedValue(
      LAUNCH_STUBBED,
    );

    await expect(engineEntry("webkit").makeAdapter({ launchMode: "managed" })).rejects.toThrow(
      LAUNCH_STUBBED,
    );
    await expect(
      engineEntry("webkit").makeAdapter({ launchMode: "managed", extensionPaths: [] }),
    ).rejects.toThrow(LAUNCH_STUBBED);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe("webkit engine — ignores BROWX_FIREFOX_CHANNEL", () => {
  it("does not read or forward BROWX_FIREFOX_CHANNEL on webkit launches", async () => {
    process.env.BROWX_FIREFOX_CHANNEL = "unknown-channel";
    const launchSpy = vi
      .spyOn(PlaywrightWebKitAdapter.prototype, "launchPersistent")
      .mockRejectedValue(LAUNCH_STUBBED);

    await expect(engineEntry("webkit").makeAdapter({ launchMode: "managed" })).rejects.toThrow(
      LAUNCH_STUBBED,
    );
    expect(launchSpy).toHaveBeenCalledTimes(1);
    expect(launchSpy.mock.calls[0]![0].options).not.toHaveProperty("channel");
  });
});
