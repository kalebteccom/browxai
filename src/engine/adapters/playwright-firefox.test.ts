import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { log } from "../../util/logging.js";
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

const MISSING = new Error("browserType.launch: Executable doesn't exist at /x/firefox");
const OTHER = new Error("browserType.launch: Target page, context or browser has been closed");
const HINT =
  /\nbrowxai: firefox is not downloaded\. Run `npx playwright-core(@[\d.]+)? install firefox`\.$/;
const DEPS_HINT =
  /\nbrowxai: missing Linux shared libraries for firefox\. Run `npx playwright-core(@[\d.]+)? install-deps firefox`\.$/;
const EPHEMERAL = { launchOptions: {}, contextOptions: {} };
const PERSISTENT = { profileDir: "/p", options: {} };

const failure = async (run: () => Promise<unknown>): Promise<unknown> =>
  run().then(
    () => undefined,
    (e: unknown) => e,
  );

const flushMicrotasks = async (): Promise<void> => {
  await new Promise<void>((resolve) => queueMicrotask(resolve));
  await new Promise<void>((resolve) => queueMicrotask(resolve));
};

afterEach(() => {
  vi.restoreAllMocks();
});

// The launch/attach methods drive a real browser and are exercised by the
// Firefox keystone lane (real-Firefox). Here we assert the adapter's pure
// declarative surface — that it tags itself firefox, declares NO deep escape
// hatch, refuses CDP-attach structurally (Firefox speaks BiDi/Juggler, not
// CDP), and resolves the experimental moz-firefox BiDi channel flag.
describe("PlaywrightFirefoxAdapter — declarative surface", () => {
  it("declares engine=firefox and deep=false", () => {
    const adapter = new PlaywrightFirefoxAdapter();
    expect(adapter.engine).toBe("firefox");
    expect(adapter.capabilities.engine).toBe("firefox");
    expect(adapter.capabilities.deep).toBe(false);
  });

  it("refuses attach structurally without contradicting itself on CDP/--remote-debugging-port", async () => {
    const adapter = new PlaywrightFirefoxAdapter();
    const err = (await failure(() => adapter.attach("http://127.0.0.1:9222"))) as Error;
    expect(err.message).toMatch(/firefox-attach-not-supported/);
    expect(err.message).toMatch(/WebDriver BiDi/);
    expect(err.message).toMatch(/does not support Firefox BYOB attach or glass-box profile launch/);
    expect(err.message).not.toContain("--remote-debugging-port");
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
    {
      label: "whitespace-trimmed moz-firefox value",
      env: { BROWX_FIREFOX_CHANNEL: `  ${MOZ_FIREFOX_CHANNEL}\t` },
      expected: MOZ_FIREFOX_CHANNEL,
    },
  ])("resolves $label to the Juggler default or the moz-firefox channel", ({ env, expected }) => {
    const warnSpy = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    expect(firefoxChannelFromEnv(env)).toBe(expected);
    if (expected === MOZ_FIREFOX_CHANNEL) {
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("network.addDataCollector"));
    } else {
      expect(warnSpy).not.toHaveBeenCalled();
    }
  });

  it("rejects an unknown channel value loudly (no silent fallback)", () => {
    expect(() => firefoxChannelFromEnv({ BROWX_FIREFOX_CHANNEL: "bidi" })).toThrow(
      /unknown value "bidi"/,
    );
  });
});

describe("PlaywrightFirefoxAdapter — missing browser and launch hints", () => {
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

  it("adds a single BROWX_HEADLESS=1 hint for XServer, Wayland, and combined display errors when headed", async () => {
    const cases = [
      "Looks like you launched a headed browser without having a XServer running.",
      "Error: Cannot open display :0",
      "Failed to connect to Wayland display",
      "Cannot open Wayland display",
      "WAYLAND_DISPLAY is not set",
      "no display name and no $DISPLAY environment variable",
      "without having a XServer running; Failed to connect to Wayland display",
    ];
    for (const msg of cases) {
      const raw = new Error(msg);
      browserType.launch.mockRejectedValue(raw);
      const err = (await failure(() =>
        new PlaywrightFirefoxAdapter().launchEphemeral({
          launchOptions: { headless: false },
          contextOptions: {},
        }),
      )) as Error;
      const matches = err.message.match(/BROWX_HEADLESS=1/g) ?? [];
      expect(matches).toHaveLength(1);
      expect(err.cause).toBe(raw);
    }
  });

  it("does not add display hint when headless is true", async () => {
    const raw = new Error("Error: Cannot open display :0");
    browserType.launch.mockRejectedValue(raw);
    expect(
      await failure(() =>
        new PlaywrightFirefoxAdapter().launchEphemeral({
          launchOptions: { headless: true },
          contextOptions: {},
        }),
      ),
    ).toBe(raw);
  });

  it("adds pinned install-deps hint for missing Linux shared libraries", async () => {
    for (const msg of [
      "Host system is missing dependencies to run browsers.",
      "error while loading shared libraries: libgtk-3.so.0: cannot open shared object file",
    ]) {
      const raw = new Error(msg);
      browserType.launchPersistentContext.mockRejectedValue(raw);
      const err = (await failure(() =>
        new PlaywrightFirefoxAdapter().launchPersistent(PERSISTENT),
      )) as Error;
      expect(err.message).toMatch(DEPS_HINT);
      expect(err.cause).toBe(raw);
    }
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

  it("adds a stock-Firefox hint for Executable doesn't exist and Firefox distribution errors on moz-firefox", async () => {
    const missingDist = new Error(
      "browserType.launch: Firefox distribution 'moz-firefox' is not found at /usr/bin/firefox",
    );
    const adapter = new PlaywrightFirefoxAdapter({ channel: MOZ_FIREFOX_CHANNEL });

    for (const raw of [MISSING, missingDist]) {
      browserType.launch.mockRejectedValue(raw);
      browserType.launchPersistentContext.mockRejectedValue(raw);
      const ephErr = (await failure(() => adapter.launchEphemeral(EPHEMERAL))) as Error;
      const persErr = (await failure(() => adapter.launchPersistent(PERSISTENT))) as Error;
      for (const err of [ephErr, persErr]) {
        expect(err.message).toMatch(/stock Firefox/i);
        expect(err.message).toMatch(/BROWX_FIREFOX_CHANNEL/);
        expect(err.message).not.toMatch(/playwright-core.*install firefox/);
        expect(err.cause).toBe(raw);
      }
    }
    expect(browserType.launch).toHaveBeenCalledWith({ channel: MOZ_FIREFOX_CHANNEL });
    expect(browserType.launchPersistentContext).toHaveBeenCalledWith("/p", {
      channel: MOZ_FIREFOX_CHANNEL,
    });
  });

  it("passes non-missing errors through unchanged on moz-firefox", async () => {
    browserType.launch.mockRejectedValue(OTHER);
    browserType.launchPersistentContext.mockRejectedValue(OTHER);
    const adapter = new PlaywrightFirefoxAdapter({ channel: MOZ_FIREFOX_CHANNEL });
    expect(await failure(() => adapter.launchEphemeral(EPHEMERAL))).toBe(OTHER);
    expect(await failure(() => adapter.launchPersistent(PERSISTENT))).toBe(OTHER);
  });
});

describe("PlaywrightFirefoxAdapter startup-tab replacement and cleanup", () => {
  beforeEach(() => {
    browserType.launch.mockReset();
    browserType.launchPersistentContext.mockReset();
  });

  it("replaces the blank startup tab and settles the new page on persistent launch with no cdp", async () => {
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
      close: vi.fn(async () => undefined),
    };
    browserType.launchPersistentContext.mockResolvedValue(context);

    const handles = await new PlaywrightFirefoxAdapter().launchPersistent(PERSISTENT);
    expect(handles.page).toBe(fresh);
    expect("cdp" in handles).toBe(false);
    expect(startupClose).toHaveBeenCalledWith({ runBeforeUnload: false });
    expect(freshClose).not.toHaveBeenCalled();
    expect(waitForLoadState).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it("closes nothing and settles the new page on ephemeral launch with no cdp", async () => {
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
    browserType.launch.mockResolvedValue({
      newContext: vi.fn(async () => context),
      close: vi.fn(async () => undefined),
    });

    const handles = await new PlaywrightFirefoxAdapter().launchEphemeral(EPHEMERAL);
    expect(handles.page).toBe(fresh);
    expect("cdp" in handles).toBe(false);
    expect(existingClose).not.toHaveBeenCalled();
    expect(freshClose).not.toHaveBeenCalled();
    expect(waitForLoadState).toHaveBeenCalledTimes(1);
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it("closes the context via orClose if persistent page setup fails", async () => {
    const contextClose = vi.fn(async () => undefined);
    const context = {
      pages: vi.fn(() => []),
      newPage: vi.fn(async () => {
        throw new Error("newPage boom");
      }),
      close: contextClose,
    };
    browserType.launchPersistentContext.mockResolvedValue(context);

    await expect(new PlaywrightFirefoxAdapter().launchPersistent(PERSISTENT)).rejects.toThrow(
      /newPage boom/,
    );
    expect(contextClose).toHaveBeenCalledTimes(1);
  });

  it("closes the browser via orClose if ephemeral context creation fails", async () => {
    const browserClose = vi.fn(async () => undefined);
    browserType.launch.mockResolvedValue({
      newContext: vi.fn(async () => {
        throw new Error("newContext boom");
      }),
      close: browserClose,
    });

    await expect(new PlaywrightFirefoxAdapter().launchEphemeral(EPHEMERAL)).rejects.toThrow(
      /newContext boom/,
    );
    expect(browserClose).toHaveBeenCalledTimes(1);
  });
});

describe("PlaywrightFirefoxAdapter — AbortSignal cleanup", () => {
  beforeEach(() => {
    browserType.launch.mockReset();
    browserType.launchPersistentContext.mockReset();
  });

  it("throws immediately without launching when signal is pre-aborted", async () => {
    const ac = new AbortController();
    const reason = new Error("pre-aborted");
    ac.abort(reason);

    expect(
      await failure(() => new PlaywrightFirefoxAdapter().launchPersistent(PERSISTENT, ac.signal)),
    ).toBe(reason);
    expect(
      await failure(() => new PlaywrightFirefoxAdapter().launchEphemeral(EPHEMERAL, ac.signal)),
    ).toBe(reason);
    expect(browserType.launchPersistentContext).not.toHaveBeenCalled();
    expect(browserType.launch).not.toHaveBeenCalled();
  });

  it("normalizes a non-Error abort reason to an Error preserving cause", async () => {
    const ac = new AbortController();
    ac.abort("custom cancel");
    const err = (await failure(() =>
      new PlaywrightFirefoxAdapter().launchEphemeral(EPHEMERAL, ac.signal),
    )) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("custom cancel");
    expect(err.cause).toBe("custom cancel");
  });

  it("closes a late-resolving persistent context when aborted mid-launch", async () => {
    const ac = new AbortController();
    const reason = new Error("cancelled persistent");
    const close = vi.fn(async () => undefined);
    let resolveContext!: (ctx: { close: () => Promise<void> }) => void;
    browserType.launchPersistentContext.mockReturnValue(
      new Promise((resolve) => {
        resolveContext = resolve;
      }),
    );

    const pending = new PlaywrightFirefoxAdapter().launchPersistent(PERSISTENT, ac.signal);
    ac.abort(reason);
    expect(await failure(() => pending)).toBe(reason);

    resolveContext({ close });
    await flushMicrotasks();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes a late-resolving ephemeral browser when aborted mid-launch", async () => {
    const ac = new AbortController();
    const reason = new Error("cancelled ephemeral");
    const close = vi.fn(async () => undefined);
    let resolveBrowser!: (b: { close: () => Promise<void> }) => void;
    browserType.launch.mockReturnValue(
      new Promise((resolve) => {
        resolveBrowser = resolve;
      }),
    );

    const pending = new PlaywrightFirefoxAdapter().launchEphemeral(EPHEMERAL, ac.signal);
    ac.abort(reason);
    expect(await failure(() => pending)).toBe(reason);

    resolveBrowser({ close });
    await flushMicrotasks();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("immediately rejects and closes the browser once when aborted while newContext is unresolved", async () => {
    const ac = new AbortController();
    const reason = new Error("cancelled during unresolved newContext");
    const browserClose = vi.fn(async () => undefined);
    let rejectNewContext!: (err: Error) => void;
    let markStarted!: () => void;
    const newContextStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    browserType.launch.mockResolvedValue({
      newContext: vi.fn(
        () =>
          new Promise((_, reject) => {
            rejectNewContext = reject;
            markStarted();
          }),
      ),
      close: browserClose,
    });

    const pending = new PlaywrightFirefoxAdapter().launchEphemeral(EPHEMERAL, ac.signal);
    await newContextStarted;
    ac.abort(reason);
    expect(await failure(() => pending)).toBe(reason);
    expect(browserClose).toHaveBeenCalledTimes(1);

    // Even if the aborted newContext subsequently rejects, close must not run twice.
    rejectNewContext(new Error("target closed"));
    await flushMicrotasks();
    expect(browserClose).toHaveBeenCalledTimes(1);
  });

  it("swallows a synchronous throw from owner.close() on abort", async () => {
    const ac = new AbortController();
    const reason = new Error("cancelled with sync close throw");
    const browserClose = vi.fn(() => {
      throw new Error("sync close failure");
    });
    let markStarted!: () => void;
    const newContextStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    browserType.launch.mockResolvedValue({
      newContext: vi.fn(() => {
        markStarted();
        return new Promise(() => undefined);
      }),
      close: browserClose,
    });

    const pending = new PlaywrightFirefoxAdapter().launchEphemeral(EPHEMERAL, ac.signal);
    await newContextStarted;
    ac.abort(reason);
    expect(await failure(() => pending)).toBe(reason);
    expect(browserClose).toHaveBeenCalledTimes(1);
  });
});
