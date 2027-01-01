import { describe, it, expect, vi, afterEach } from "vitest";
import { engineEntry, engineUsesBrowserProfile, engineVideoUnsupported } from "../registry.js";
import {
  SafaridriverHybridAdapter,
  SafariSessionBusyError,
  type SafariSessionHandle,
} from "./safaridriver-hybrid.js";
import { createSafariAdapter } from "./safari.engine.js";
import type { SafariWebDriverClient } from "./safari/webdriver-client.js";
import type { SafariDriverProcess } from "./safari/launch.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function fakeDriver(): SafariDriverProcess {
  return {
    baseUrl: "http://127.0.0.1:4444",
    httpPort: 4444,
    process: { pid: 1, kill: () => true },
    stop: () => undefined,
  };
}

function fakeWebDriver(): SafariWebDriverClient {
  return {
    newSession: async () => ({ sessionId: "SID-1", capabilities: {}, webSocketUrl: undefined }),
    deleteSession: async () => undefined,
  } as unknown as SafariWebDriverClient;
}

describe("safari engine registration", () => {
  it("registers safari with usesBrowserProfile=false and videoUnsupported", () => {
    expect(engineEntry("safari").kind).toBe("safari");
    expect(engineUsesBrowserProfile("safari")).toBe(false);
    expect(engineVideoUnsupported("safari")?.code).toBe("safari-video-unsupported");
  });

  it("refuses incognito mode with safari-incognito-not-supported", async () => {
    const spy = vi.spyOn(SafaridriverHybridAdapter.prototype, "launchManaged");
    await expect(engineEntry("safari").makeAdapter({ launchMode: "incognito" })).rejects.toThrow(
      /^safari-incognito-not-supported:/,
    );
    expect(spy).not.toHaveBeenCalled();
  });

  it("refuses byob mode with safari-attach-not-supported", async () => {
    await expect(engineEntry("safari").makeAdapter({ launchMode: "byob" })).rejects.toThrow(
      /^safari-attach-not-supported:/,
    );
  });

  it("reuses a single shared SafaridriverHybridAdapter across makeAdapter calls", async () => {
    const seen: SafaridriverHybridAdapter[] = [];
    vi.spyOn(SafaridriverHybridAdapter.prototype, "launchManaged").mockImplementation(
      async function (this: SafaridriverHybridAdapter): Promise<SafariSessionHandle> {
        seen.push(this);
        return {
          engine: "safari",
          capabilities: this.capabilities,
          sessionId: "SID",
          webDriver: fakeWebDriver(),
          bidi: undefined,
          hasBidi: false,
          close: async () => undefined,
        };
      },
    );

    await engineEntry("safari").makeAdapter({});
    await engineEntry("safari").makeAdapter({});
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBe(seen[1]);
  });

  it("enforces SafariSessionBusyError across sessions on the shared adapter", async () => {
    const adapter = new SafaridriverHybridAdapter({
      launch: async () => fakeDriver(),
      webDriverFactory: () => fakeWebDriver(),
    });
    const make = createSafariAdapter(adapter);
    const s1 = await make({});
    await expect(make({})).rejects.toBeInstanceOf(SafariSessionBusyError);
    await s1.close();
    const s2 = await make({});
    await s2.close();
  });
});
