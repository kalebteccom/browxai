import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { PlaywrightWebKitAdapter } from "./playwright-webkit.js";

const browserType = vi.hoisted(() => ({
  launch: vi.fn(),
  launchPersistentContext: vi.fn(),
}));
vi.mock("../select.js", () => ({ resolveBrowserType: () => browserType }));

const MISSING = new Error("browserType.launch: Executable doesn't exist at /x/webkit");
const OTHER = new Error("browserType.launch: Target page, context or browser has been closed");
const HINT =
  /\nbrowxai: webkit is not downloaded\. Run `npx playwright-core(@[\d.]+)? install webkit`\.$/;
const DEPS_HINT =
  /\nbrowxai: missing Linux shared libraries for webkit\. Run `npx playwright-core(@[\d.]+)? install-deps webkit`\.$/;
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

// The launch/attach methods drive a real browser and are exercised by the WebKit
// keystone lane (real-WebKit). Here we assert the adapter's pure declarative
// surface — that it tags itself webkit, declares NO deep escape hatch (WebKit has
// no CDP at all), and refuses attach structurally because there is no CDP/BiDi
// attach client for WebKit/Safari.
describe("PlaywrightWebKitAdapter — declarative surface", () => {
  it("declares engine=webkit and deep=false", () => {
    const adapter = new PlaywrightWebKitAdapter();
    expect(adapter.engine).toBe("webkit");
    expect(adapter.capabilities.engine).toBe("webkit");
    expect(adapter.capabilities.deep).toBe(false);
  });

  it("refuses attach structurally (webkit-attach-not-supported)", async () => {
    const adapter = new PlaywrightWebKitAdapter();
    await expect(adapter.attach("http://127.0.0.1:9222")).rejects.toThrow(
      /webkit-attach-not-supported/,
    );
  });
});

describe("PlaywrightWebKitAdapter — missing browser and launch hints", () => {
  beforeEach(() => {
    browserType.launch.mockReset();
    browserType.launchPersistentContext.mockReset();
  });

  it("adds the pinned install command to an ephemeral launch that finds no browser", async () => {
    browserType.launch.mockRejectedValue(MISSING);
    const err = (await failure(() =>
      new PlaywrightWebKitAdapter().launchEphemeral(EPHEMERAL),
    )) as Error;
    expect(err.message.startsWith(MISSING.message)).toBe(true);
    expect(err.message).toMatch(HINT);
    expect(err.cause).toBe(MISSING);
  });

  it("adds the pinned install command to a persistent launch that finds no browser", async () => {
    browserType.launchPersistentContext.mockRejectedValue(MISSING);
    const err = (await failure(() =>
      new PlaywrightWebKitAdapter().launchPersistent(PERSISTENT),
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
        new PlaywrightWebKitAdapter().launchEphemeral({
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
        new PlaywrightWebKitAdapter().launchEphemeral({
          launchOptions: { headless: true },
          contextOptions: {},
        }),
      ),
    ).toBe(raw);
  });

  it("adds pinned install-deps hint for missing Linux shared libraries", async () => {
    for (const msg of [
      "Host system is missing dependencies to run browsers.",
      "error while loading shared libraries: libwebkit2gtk-4.1.so.0: cannot open shared object file",
    ]) {
      const raw = new Error(msg);
      browserType.launchPersistentContext.mockRejectedValue(raw);
      const err = (await failure(() =>
        new PlaywrightWebKitAdapter().launchPersistent(PERSISTENT),
      )) as Error;
      expect(err.message).toMatch(DEPS_HINT);
      expect(err.cause).toBe(raw);
    }
  });

  it("passes any other launch error through unchanged", async () => {
    browserType.launch.mockRejectedValue(OTHER);
    browserType.launchPersistentContext.mockRejectedValue(OTHER);
    expect(await failure(() => new PlaywrightWebKitAdapter().launchEphemeral(EPHEMERAL))).toBe(
      OTHER,
    );
    expect(await failure(() => new PlaywrightWebKitAdapter().launchPersistent(PERSISTENT))).toBe(
      OTHER,
    );
  });
});

describe("PlaywrightWebKitAdapter startup-tab replacement and cleanup", () => {
  beforeEach(() => {
    browserType.launch.mockReset();
    browserType.launchPersistentContext.mockReset();
  });

  it("replaces the blank startup tab and settles the new page on persistent launch with no cdp", async () => {
    const closed: unknown[] = [];
    const startup = {
      url: () => "about:blank",
      close: vi.fn(async (opts: unknown) => {
        closed.push(opts);
      }),
    };
    const fresh = {
      url: () => "about:blank",
      close: vi.fn(async () => undefined),
      waitForLoadState: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => "complete"),
    };
    const tabs = [startup];
    browserType.launchPersistentContext.mockResolvedValue({
      pages: () => [...tabs],
      newPage: async () => {
        tabs.push(fresh);
        return fresh;
      },
      close: vi.fn(async () => undefined),
    });

    const handles = await new PlaywrightWebKitAdapter().launchPersistent(PERSISTENT);
    expect(handles.page).toBe(fresh);
    expect("cdp" in handles).toBe(false);
    expect(closed).toEqual([{ runBeforeUnload: false }]);
    expect(fresh.close).not.toHaveBeenCalled();
    expect(fresh.waitForLoadState).toHaveBeenCalledTimes(1);
    expect(fresh.evaluate).toHaveBeenCalledTimes(1);
  });

  it("closes nothing and settles the new page on ephemeral launch with no cdp", async () => {
    const existing = { url: () => "about:blank", close: vi.fn(async () => undefined) };
    const fresh = {
      url: () => "about:blank",
      close: vi.fn(async () => undefined),
      waitForLoadState: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => "complete"),
    };
    browserType.launch.mockResolvedValue({
      newContext: async () => ({
        pages: () => [existing, fresh],
        newPage: async () => fresh,
      }),
      close: vi.fn(async () => undefined),
    });

    const handles = await new PlaywrightWebKitAdapter().launchEphemeral(EPHEMERAL);
    expect(handles.page).toBe(fresh);
    expect("cdp" in handles).toBe(false);
    expect(existing.close).not.toHaveBeenCalled();
    expect(fresh.close).not.toHaveBeenCalled();
    expect(fresh.waitForLoadState).toHaveBeenCalledTimes(1);
    expect(fresh.evaluate).toHaveBeenCalledTimes(1);
  });

  it("closes the context via orClose if persistent page setup fails", async () => {
    const contextClose = vi.fn(async () => undefined);
    browserType.launchPersistentContext.mockResolvedValue({
      pages: vi.fn(() => []),
      newPage: vi.fn(async () => {
        throw new Error("newPage boom");
      }),
      close: contextClose,
    });

    await expect(new PlaywrightWebKitAdapter().launchPersistent(PERSISTENT)).rejects.toThrow(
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

    await expect(new PlaywrightWebKitAdapter().launchEphemeral(EPHEMERAL)).rejects.toThrow(
      /newContext boom/,
    );
    expect(browserClose).toHaveBeenCalledTimes(1);
  });
});

describe("PlaywrightWebKitAdapter — AbortSignal cleanup", () => {
  beforeEach(() => {
    browserType.launch.mockReset();
    browserType.launchPersistentContext.mockReset();
  });

  it("throws immediately without launching when signal is pre-aborted", async () => {
    const ac = new AbortController();
    const reason = new Error("pre-aborted");
    ac.abort(reason);

    expect(
      await failure(() => new PlaywrightWebKitAdapter().launchPersistent(PERSISTENT, ac.signal)),
    ).toBe(reason);
    expect(
      await failure(() => new PlaywrightWebKitAdapter().launchEphemeral(EPHEMERAL, ac.signal)),
    ).toBe(reason);
    expect(browserType.launchPersistentContext).not.toHaveBeenCalled();
    expect(browserType.launch).not.toHaveBeenCalled();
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

    const pending = new PlaywrightWebKitAdapter().launchPersistent(PERSISTENT, ac.signal);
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

    const pending = new PlaywrightWebKitAdapter().launchEphemeral(EPHEMERAL, ac.signal);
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

    const pending = new PlaywrightWebKitAdapter().launchEphemeral(EPHEMERAL, ac.signal);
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

    const pending = new PlaywrightWebKitAdapter().launchEphemeral(EPHEMERAL, ac.signal);
    await newContextStarted;
    ac.abort(reason);
    expect(await failure(() => pending)).toBe(reason);
    expect(browserClose).toHaveBeenCalledTimes(1);
  });
});
