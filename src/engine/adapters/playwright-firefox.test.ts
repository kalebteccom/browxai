import { beforeEach, describe, it, expect, vi } from "vitest";
import {
  PlaywrightFirefoxAdapter,
  firefoxChannelFromEnv,
  MOZ_FIREFOX_CHANNEL,
} from "./playwright-firefox.js";

const browserType = vi.hoisted(() => ({
  launch: vi.fn(),
  launchPersistentContext: vi.fn(),
}));
vi.mock("../select.js", () => ({ resolveBrowserType: () => browserType }));

// The launch/attach methods drive a real browser and are exercised by the
// Firefox keystone lane (real-Firefox). Here we assert the adapter's pure
// declarative surface — that it tags itself firefox, declares NO deep escape
// hatch, refuses CDP-attach structurally (Firefox speaks BiDi/Juggler, not
// CDP), and resolves the experimental moz-firefox BiDi channel flag.
describe("PlaywrightFirefoxAdapter — declarative surface", () => {
  it("refuses CDP-attach structurally (firefox-attach-not-supported)", async () => {
    const adapter = new PlaywrightFirefoxAdapter();
    await expect(adapter.attach("http://127.0.0.1:9222")).rejects.toThrow(
      /firefox-attach-not-supported/,
    );
    await expect(adapter.attach("http://127.0.0.1:9222")).rejects.toThrow(/WebDriver BiDi/);
  });
});

describe("firefoxChannelFromEnv — the moz-firefox BiDi flag (Juggler vs BiDi two-track)", () => {
  it.each([
    { label: "unset flag", env: {}, expected: undefined },
    {
      label: "the moz-firefox value",
      env: { BROWX_FIREFOX_CHANNEL: MOZ_FIREFOX_CHANNEL },
      expected: MOZ_FIREFOX_CHANNEL,
    },
  ])("resolves $label to the Juggler default or the moz-firefox channel", ({ env, expected }) => {
    expect(firefoxChannelFromEnv(env)).toBe(expected);
  });

  it("rejects an unknown channel value loudly (no silent fallback)", () => {
    expect(() => firefoxChannelFromEnv({ BROWX_FIREFOX_CHANNEL: "bidi" })).toThrow(
      /unknown value "bidi"/,
    );
  });
});

const MISSING = new Error("browserType.launch: Executable doesn't exist at /x/firefox");
const OTHER = new Error("browserType.launch: Target page, context or browser has been closed");
const HINT =
  /\nbrowxai: firefox is not downloaded\. Run `npx playwright-core(@[\d.]+)? install firefox`\.$/;
const EPHEMERAL = { launchOptions: {}, contextOptions: {} };
const PERSISTENT = { profileDir: "/p", options: {} };

const failure = async (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => undefined,
    (e: unknown) => e,
  );

describe("PlaywrightFirefoxAdapter — missing browser", () => {
  beforeEach(() => {
    browserType.launch.mockReset();
    browserType.launchPersistentContext.mockReset();
  });

  it("adds the pinned install command to an ephemeral launch that finds no browser", async () => {
    browserType.launch.mockRejectedValue(MISSING);
    const err = (await failure(() =>
      new PlaywrightFirefoxAdapter().launchEphemeral(EPHEMERAL),
    )) as Error;
    expect(err.message.startsWith(MISSING.message)).toBe(true);
    expect(err.message).toMatch(HINT);
    expect(err.cause).toBe(MISSING);
  });

  it("adds the pinned install command to a persistent launch that finds no browser", async () => {
    browserType.launchPersistentContext.mockRejectedValue(MISSING);
    const err = (await failure(() =>
      new PlaywrightFirefoxAdapter().launchPersistent(PERSISTENT),
    )) as Error;
    expect(err.message).toMatch(HINT);
    expect(err.cause).toBe(MISSING);
  });

  it("passes any other launch error through unchanged", async () => {
    browserType.launch.mockRejectedValue(OTHER);
    browserType.launchPersistentContext.mockRejectedValue(OTHER);
    expect(await failure(() => new PlaywrightFirefoxAdapter().launchEphemeral(EPHEMERAL))).toBe(
      OTHER,
    );
    expect(await failure(() => new PlaywrightFirefoxAdapter().launchPersistent(PERSISTENT))).toBe(
      OTHER,
    );
  });
});

describe("PlaywrightFirefoxAdapter — missing stock Firefox", () => {
  beforeEach(() => {
    browserType.launch.mockReset();
    browserType.launchPersistentContext.mockReset();
  });

  it("adds no install command on the moz-firefox channel", async () => {
    browserType.launch.mockRejectedValue(MISSING);
    browserType.launchPersistentContext.mockRejectedValue(MISSING);
    const adapter = new PlaywrightFirefoxAdapter({ channel: MOZ_FIREFOX_CHANNEL });
    expect(await failure(() => adapter.launchEphemeral(EPHEMERAL))).toBe(MISSING);
    expect(await failure(() => adapter.launchPersistent(PERSISTENT))).toBe(MISSING);
    expect(browserType.launch).toHaveBeenCalledWith({ channel: MOZ_FIREFOX_CHANNEL });
  });
});

describe("PlaywrightFirefoxAdapter startup-tab replacement", () => {
  beforeEach(() => {
    browserType.launch.mockReset();
    browserType.launchPersistentContext.mockReset();
  });

  it("replaces the blank startup tab and settles the new page on persistent launch", async () => {
    const startupClose = vi.fn(async () => undefined);
    const freshClose = vi.fn(async () => undefined);
    const waitForLoadState = vi.fn(async () => undefined);
    const evaluate = vi.fn(async () => "complete");
    const startup = { url: () => "about:blank", close: startupClose };
    const fresh = { url: () => "about:blank", close: freshClose, waitForLoadState, evaluate };
    const live = [startup];
    const context = {
      pages: vi.fn(() => [...live]),
      newPage: vi.fn(async () => {
        live.push(fresh);
        return fresh;
      }),
    };
    browserType.launchPersistentContext.mockResolvedValue(context);

    const handles = await new PlaywrightFirefoxAdapter().launchPersistent(PERSISTENT);
    expect(handles.page).toBe(fresh);
    expect(startupClose).toHaveBeenCalledWith({ runBeforeUnload: false });
    expect(freshClose).not.toHaveBeenCalled();
    expect(waitForLoadState).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it("closes nothing and settles the new page on ephemeral launch", async () => {
    const existingClose = vi.fn(async () => undefined);
    const freshClose = vi.fn(async () => undefined);
    const waitForLoadState = vi.fn(async () => undefined);
    const evaluate = vi.fn(async () => "complete");
    const existing = { url: () => "about:blank", close: existingClose };
    const fresh = { url: () => "about:blank", close: freshClose, waitForLoadState, evaluate };
    const context = {
      pages: vi.fn(() => [existing, fresh]),
      newPage: vi.fn(async () => fresh),
    };
    browserType.launch.mockResolvedValue({ newContext: vi.fn(async () => context) });

    const handles = await new PlaywrightFirefoxAdapter().launchEphemeral(EPHEMERAL);
    expect(handles.page).toBe(fresh);
    expect(existingClose).not.toHaveBeenCalled();
    expect(freshClose).not.toHaveBeenCalled();
    expect(waitForLoadState).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledTimes(1);
  });
});
