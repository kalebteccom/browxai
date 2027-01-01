import { describe, it, expect } from "vitest";
import {
  SafaridriverHybridAdapter,
  SafariSessionBusyError,
  SafariRemoteAutomationDisabledError,
} from "./safaridriver-hybrid.js";
import { SafariWebDriverClient, WebDriverError } from "./safari/webdriver-client.js";
import { SafariBidiClient } from "./safari/bidi-client.js";
import type { SafariDriverProcess } from "./safari/launch.js";

// Orchestration tests for the hybrid adapter — caps negotiation, the additive/
// optional BiDi layer, single-session enforcement, and the structured refusals —
// entirely WITHOUT safaridriver. The real IO is covered by the Safari-gated
// keystone.

function fakeDriver(opts: { onStop?: () => void } = {}): SafariDriverProcess {
  return {
    baseUrl: "http://127.0.0.1:4444",
    httpPort: 4444,
    process: { pid: 1, kill: () => true },
    stop: () => {
      opts.onStop?.();
    },
  };
}

/** A fake Classic client; `wsUrl` controls whether BiDi negotiates. */
function fakeWebDriver(
  opts: { wsUrl?: string; sessionError?: WebDriverError; onDelete?: () => Promise<void> } = {},
): SafariWebDriverClient {
  return {
    newSession: async () => {
      if (opts.sessionError) throw opts.sessionError;
      return { sessionId: "SID", capabilities: {}, webSocketUrl: opts.wsUrl };
    },
    deleteSession: async () => {
      await opts.onDelete?.();
    },
  } as unknown as SafariWebDriverClient;
}

function fakeBidi(opts: { connectThrows?: boolean; onClose?: () => void } = {}): SafariBidiClient {
  return {
    connect: async () => {
      if (opts.connectThrows) throw new Error("ws refused");
    },
    close: () => {
      opts.onClose?.();
    },
  } as unknown as SafariBidiClient;
}

function adapterWith(opts: {
  wsUrl?: string;
  sessionError?: WebDriverError;
  bidiConnectThrows?: boolean;
  onBidiClose?: () => void;
  onDriverStop?: () => void;
  onDeleteSession?: () => Promise<void>;
  launch?: () => Promise<SafariDriverProcess>;
}): SafaridriverHybridAdapter {
  return new SafaridriverHybridAdapter({
    launch: opts.launch ?? (async () => fakeDriver({ onStop: opts.onDriverStop })),
    webDriverFactory: () =>
      fakeWebDriver({
        wsUrl: opts.wsUrl,
        sessionError: opts.sessionError,
        onDelete: opts.onDeleteSession,
      }),
    bidiFactory: () =>
      fakeBidi({ connectThrows: opts.bidiConnectThrows, onClose: opts.onBidiClose }),
  });
}

describe("SafaridriverHybridAdapter — session creation", () => {
  it("creates a hybrid session with BiDi when the experimental cap yields a ws:// URL", async () => {
    const adapter = adapterWith({ wsUrl: "ws://127.0.0.1:8085/session/SID" });
    const s = await adapter.launchManaged();
    expect(s.engine).toBe("safari");
    expect(s.sessionId).toBe("SID");
    expect(s.hasBidi).toBe(true);
    expect(s.bidi).toBeDefined();
    expect(s.capabilities.deep).toBe(false);
  });

  it("closes the failed BiDi client and degrades to Classic-only on connect failure", async () => {
    let bidiClosed = 0;
    const s = await adapterWith({
      wsUrl: "ws://x",
      bidiConnectThrows: true,
      onBidiClose: () => {
        bidiClosed++;
      },
    }).launchManaged();
    expect(s.hasBidi).toBe(false);
    expect(s.bidi).toBeUndefined();
    expect(bidiClosed).toBe(1);
  });

  it("falls back to Classic-only when no ws:// URL is granted (boolean placeholder)", async () => {
    const s = await adapterWith({ wsUrl: undefined }).launchManaged();
    expect(s.hasBidi).toBe(false);
    expect(s.bidi).toBeUndefined();
  });
});

describe("SafaridriverHybridAdapter — single-session + refusals", () => {
  it("refuses a second concurrent session (safaridriver is single-session)", async () => {
    const adapter = adapterWith({ wsUrl: undefined });
    await adapter.launchManaged();
    await expect(adapter.launchManaged()).rejects.toBeInstanceOf(SafariSessionBusyError);
  });

  it("refuses a concurrent launchManaged() call while the first is still launching", async () => {
    let resolveLaunch!: (d: SafariDriverProcess) => void;
    const adapter = adapterWith({
      launch: () =>
        new Promise<SafariDriverProcess>((r) => {
          resolveLaunch = r;
        }),
    });
    const first = adapter.launchManaged();
    await expect(adapter.launchManaged()).rejects.toBeInstanceOf(SafariSessionBusyError);
    resolveLaunch(fakeDriver());
    const handle = await first;
    await handle.close();
  });

  it("makes handle.close() idempotent and still tears down when bidi.close() throws", async () => {
    let stops = 0;
    let deletes = 0;
    let bidiCloses = 0;
    const adapter = adapterWith({
      wsUrl: "ws://127.0.0.1:8085/session/SID",
      onBidiClose: () => {
        bidiCloses++;
        throw new Error("bidi close boom");
      },
      onDeleteSession: async () => {
        deletes++;
      },
      onDriverStop: () => {
        stops++;
      },
    });
    const s1 = await adapter.launchManaged();
    await Promise.all([s1.close(), s1.close()]);
    await s1.close();
    expect(bidiCloses).toBe(1);
    expect(deletes).toBe(1);
    expect(stops).toBe(1);
    // Active slot was cleared so a new session succeeds.
    const s2 = await adapter.launchManaged();
    expect(s2.sessionId).toBe("SID");
  });

  it("maps remote-automation-disabled errors to SafariRemoteAutomationDisabledError", async () => {
    const adapter = adapterWith({
      sessionError: new WebDriverError(
        "session not created",
        "You must enable the 'Allow Remote Automation' option in Safari's Develop menu.",
        500,
      ),
    });
    await expect(adapter.launchManaged()).rejects.toBeInstanceOf(
      SafariRemoteAutomationDisabledError,
    );
  });

  it("maps already-paired / another-session errors to SafariSessionBusyError", async () => {
    const adapter1 = adapterWith({
      sessionError: new WebDriverError(
        "session not created",
        "Could not create a session: The Safari instance is already paired with another WebDriver session.",
        500,
      ),
    });
    await expect(adapter1.launchManaged()).rejects.toBeInstanceOf(SafariSessionBusyError);

    const adapter2 = adapterWith({
      sessionError: new WebDriverError("session not created", "already paired", 500),
    });
    await expect(adapter2.launchManaged()).rejects.toBeInstanceOf(SafariSessionBusyError);
  });

  it("rethrows unrelated WebDriverError with its original message", async () => {
    const original = new WebDriverError("session not created", "unexpected browser crash", 500);
    const adapter = adapterWith({ sessionError: original });
    await expect(adapter.launchManaged()).rejects.toBe(original);
  });

  it("refuses attach() — Safari automation is non-BYOB by construction", async () => {
    const adapter = new SafaridriverHybridAdapter();
    await expect(adapter.attach()).rejects.toThrow(/safari-attach-not-supported/);
  });
});
