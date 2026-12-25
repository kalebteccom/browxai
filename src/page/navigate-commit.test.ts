import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  gotoWithCommitResend,
  gotoWithinDeadline,
  isRequestedDocument,
  isSameUrlInterruption,
  navigateWarnings,
  resentWarning,
  LOADED_BEFORE_GOTO_WARNING,
  type NavigablePage,
} from "./navigate-commit.js";

const MAIN = { name: "main" };
const CHILD = { name: "child" };

function response(status: number, frame: object = MAIN, navigation = true) {
  return {
    status: () => status,
    frame: () => frame,
    request: () => ({ isNavigationRequest: () => navigation }),
  };
}

/** The 200 that answers `request`. */
const answerTo = (request: object) => ({ status: () => 200, request: () => request });

type Step = (page: FakePage, call: number) => Promise<null>;

class FakePage extends EventEmitter {
  calls: Array<{ url: string; timeout: number }> = [];
  /** What `page.url()` reports. */
  currentUrl = "about:blank";
  /** What the readyState read answers, or a function that does. */
  readyState: () => Promise<unknown> = async () => "complete";
  readyStateReads = 0;
  constructor(private steps: Step[]) {
    super();
  }
  mainFrame() {
    return MAIN;
  }
  url() {
    return this.currentUrl;
  }
  evaluate() {
    this.readyStateReads += 1;
    return this.readyState();
  }
  goto(url: string, opts: { timeout: number }) {
    this.calls.push({ url, timeout: opts.timeout });
    const step = this.steps[this.calls.length - 1];
    if (!step) throw new Error("fake page: unexpected goto");
    return step(this, this.calls.length);
  }
  asPage(): NavigablePage {
    return this as unknown as NavigablePage;
  }
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Response arrives, the frame commits, goto resolves. */
const healthy: Step = async (page) => {
  await tick(1);
  page.emit("response", response(200));
  page.emit("framenavigated", MAIN);
  return null;
};

/** Response arrives and the frame never commits; goto rejects at its timeout. */
const stalls =
  (rejectAfterMs: number): Step =>
  async (page) => {
    await tick(1);
    page.emit("response", response(200));
    await tick(rejectAfterMs);
    throw new Error("page.goto: Timeout exceeded");
  };

/** The frame commits `landed`, then `goto` never resolves: it rejects at its
 *  own timeout the way Playwright's does. */
const commitsThenHangs =
  (landed: string): Step =>
  async (page, call) => {
    await tick(1);
    page.emit("response", response(200));
    page.currentUrl = landed;
    page.emit("framenavigated", MAIN);
    const timeout = page.calls[call - 1]!.timeout;
    await tick(timeout);
    throw new Error(`page.goto: Timeout ${timeout}ms exceeded.`);
  };

/** A response that commits no document (`status`), the page stays or moves to
 *  `landed`, and `goto` rejects at its timeout. */
const noDocumentThenHangs =
  (status: number, landed?: string): Step =>
  async (page, call) => {
    await tick(1);
    page.emit("response", response(status));
    if (landed) page.currentUrl = landed;
    const timeout = page.calls[call - 1]!.timeout;
    await tick(timeout);
    throw new Error(`page.goto: Timeout ${timeout}ms exceeded.`);
  };

// A 500ms deadline with these settings checks the page at 425ms and bounds the
// check at 50ms, well clear of the goto timeout at 500ms.
const DEADLINE = 500;
const TIMING = { stallMs: 20, leadMs: 75, checkMs: 50 };

describe("gotoWithCommitResend", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("navigates once when the frame commits", async () => {
    const page = new FakePage([healthy]);
    const pending = gotoWithCommitResend(page.asPage(), "http://x/", 5000, 20);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual({
      resent: false,
    });
    expect(page.calls).toHaveLength(1);
    expect(page.listenerCount("response")).toBe(0);
    expect(page.listenerCount("framenavigated")).toBe(0);
  });

  it("sends the navigation again when the response arrived and the frame never committed", async () => {
    const page = new FakePage([stalls(200), healthy]);
    const pending = gotoWithCommitResend(page.asPage(), "http://x/", 5000, 20);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual({
      resent: true,
    });
    expect(page.calls.map((c) => c.url)).toEqual(["http://x/", "http://x/"]);
    // The resend gets what is left of the budget, not a fresh one.
    expect(page.calls[1]!.timeout).toBeLessThan(5000);
    expect(page.calls[1]!.timeout).toBeGreaterThan(4000);
  });

  it("sends it again only once", async () => {
    const page = new FakePage([stalls(200), stalls(30)]);
    const assertion = expect(
      gotoWithCommitResend(page.asPage(), "http://x/", 5000, 20),
    ).rejects.toThrow(/Timeout exceeded/);
    await vi.runAllTimersAsync();
    await assertion;
    expect(page.calls).toHaveLength(2);
  });

  it("does not resend a slow server whose response has not arrived", async () => {
    const page = new FakePage([
      async () => {
        await tick(80);
        throw new Error("page.goto: Timeout exceeded");
      },
    ]);
    const assertion = expect(
      gotoWithCommitResend(page.asPage(), "http://x/", 5000, 20),
    ).rejects.toThrow(/Timeout exceeded/);
    await vi.runAllTimersAsync();
    await assertion;
    expect(page.calls).toHaveLength(1);
  });

  it.each([
    ["a redirect", response(302)],
    ["a 204", response(204)],
    ["a child-frame response", response(200, CHILD)],
    ["a subresource", response(200, MAIN, false)],
  ])("does not start the stall clock on %s", async (_label, res) => {
    const page = new FakePage([
      async (p) => {
        p.emit("response", res);
        await tick(80);
        throw new Error("page.goto: Timeout exceeded");
      },
    ]);
    const assertion = expect(
      gotoWithCommitResend(page.asPage(), "http://x/", 5000, 20),
    ).rejects.toThrow(/Timeout exceeded/);
    await vi.runAllTimersAsync();
    await assertion;
    expect(page.calls).toHaveLength(1);
  });

  it("propagates a fast navigation error without resending", async () => {
    const page = new FakePage([
      async () => {
        await tick(1);
        throw new Error("page.goto: net::ERR_CONNECTION_REFUSED");
      },
    ]);
    const assertion = expect(
      gotoWithCommitResend(page.asPage(), "http://x/", 5000, 20),
    ).rejects.toThrow(/ERR_CONNECTION_REFUSED/);
    await vi.runAllTimersAsync();
    await assertion;
    expect(page.calls).toHaveLength(1);
  });

  it("names the stall window in the warning", () => {
    expect(resentWarning(1500)).toContain("1500ms");
  });

  it("succeeds when the slow first goto resolves after interrupting the resend to the same URL", async () => {
    const url = "http://127.0.0.1:35617/";
    const page = new FakePage([
      // Slow original goto: response arrives, commit is delayed past stallMs,
      // then the original navigation finishes committing after the resend starts.
      async (p) => {
        await tick(1);
        p.emit("response", response(200));
        await tick(45);
        p.currentUrl = url;
        p.emit("framenavigated", MAIN);
        return null;
      },
      // Resend is interrupted by the original navigation to the exact same URL.
      async () => {
        await tick(5);
        throw new Error(
          `page.goto: Navigation to "${url}" is interrupted by another navigation to "${url}"\nCall log:\n  - navigating to "${url}", waiting until "domcontentloaded"\n`,
        );
      },
    ]);
    const pending = gotoWithCommitResend(page.asPage(), url, 5000, 20);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual({
      resent: true,
    });
    expect(page.calls).toHaveLength(2);
    expect(page.listenerCount("framenavigated")).toBe(0);
    expect(page.listenerCount("response")).toBe(0);
  });

  it("succeeds when the slow first goto resolves while the resend hangs", async () => {
    const url = "http://127.0.0.1:35617/";
    const page = new FakePage([
      async (p) => {
        await tick(1);
        p.emit("response", response(200));
        await tick(40);
        p.currentUrl = url;
        p.emit("framenavigated", MAIN);
        return null;
      },
      async () => {
        await tick(500);
        throw new Error("page.goto: Timeout 500ms exceeded.");
      },
    ]);
    const started = Date.now();
    let settledAt: number | undefined;
    const pending = gotoWithCommitResend(page.asPage(), url, 5000, 20).then((res) => {
      settledAt = Date.now();
      return res;
    });
    await vi.advanceTimersByTimeAsync(100);
    await expect(pending).resolves.toEqual({
      resent: true,
    });
    expect(settledAt! - started).toBeLessThan(250);
  });

  /** The resend leaves at 201ms (1ms to the response, a 200ms stall). The first
   *  navigation commits at 231ms and resolves at 236ms. Playwright rejects the
   *  resend as interrupted at 211ms while its request stays live, and `after`
   *  decides what the browser then does with that request. */
  const lateFirst = (url: string, after: (page: FakePage, resent: object) => void): FakePage =>
    new FakePage([
      async (p) => {
        await tick(1);
        p.emit("response", response(200));
        await tick(230);
        p.emit("framenavigated", MAIN);
        await tick(5);
        p.emit("domcontentloaded");
        return null;
      },
      async (p) => {
        const resent = {
          isNavigationRequest: () => true,
          frame: () => MAIN,
          redirectedFrom: () => null,
        };
        p.emit("request", resent);
        await tick(10);
        after(p, resent);
        throw new Error(
          `page.goto: Navigation to "${url}" is interrupted by another navigation to "${url}"`,
        );
      },
    ]);

  async function settleTime(page: FakePage, url: string): Promise<number> {
    const started = Date.now();
    let settledAt = Number.NaN;
    const pending = gotoWithCommitResend(page.asPage(), url, 5000, 200).then((res) => {
      settledAt = Date.now();
      return res;
    });
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual({ resent: true });
    for (const event of ["request", "requestfailed", "response", "domcontentloaded"]) {
      expect(page.listenerCount(event)).toBe(0);
    }
    return settledAt - started;
  }

  it("waits for the resent document when the first navigation wins", async () => {
    const page = lateFirst("http://x/", (p, resent) => {
      setTimeout(() => p.emit("response", answerTo(resent)), 50);
      setTimeout(() => p.emit("framenavigated", MAIN), 60);
      setTimeout(() => p.emit("domcontentloaded"), 80);
    });
    // Interrupted at 211ms, the resent document parses at 291ms.
    await expect(settleTime(page, "http://x/")).resolves.toBe(291);
  });

  it("does not take a history change in the first document for the resent document", async () => {
    const page = lateFirst("http://x/", (p, resent) => {
      // At 233ms, between the first document's commit and its parse.
      setTimeout(() => p.emit("framenavigated", MAIN), 22);
      setTimeout(() => p.emit("response", answerTo(resent)), 50);
      setTimeout(() => p.emit("framenavigated", MAIN), 60);
      setTimeout(() => p.emit("domcontentloaded"), 80);
    });
    await expect(settleTime(page, "http://x/")).resolves.toBe(291);
  });

  it("waits for the real commit when history.replaceState fires after the resent response", async () => {
    const page = lateFirst("http://x/", (p, resent) => {
      // Resent response arrives at 232ms, then the first document calls
      // history.replaceState at 233ms before its own domcontentloaded at 236ms.
      setTimeout(() => p.emit("response", answerTo(resent)), 21);
      setTimeout(() => p.emit("framenavigated", MAIN), 22);
      setTimeout(() => p.emit("framenavigated", MAIN), 60);
      setTimeout(() => p.emit("domcontentloaded"), 80);
    });
    await expect(settleTime(page, "http://x/")).resolves.toBe(291);
  });

  it("waits out the stall bound when replaceState fires after the resent response and the resend never commits", async () => {
    const page = lateFirst("http://x/", (p, resent) => {
      setTimeout(() => p.emit("response", answerTo(resent)), 21);
      setTimeout(() => p.emit("framenavigated", MAIN), 22);
    });
    await expect(settleTime(page, "http://x/")).resolves.toBe(436);
  });

  it("waits for the resent document when both gotos were interrupted", async () => {
    const url = "http://x/";
    const interrupted = `page.goto: Navigation to "${url}" is interrupted by another navigation to "${url}"`;
    const page = new FakePage([
      async (p) => {
        await tick(1);
        p.emit("response", response(200));
        await tick(25);
        throw new Error(interrupted);
      },
      async (p) => {
        const resent = {
          isNavigationRequest: () => true,
          frame: () => MAIN,
          redirectedFrom: () => null,
        };
        p.emit("request", resent);
        await tick(10);
        // The first navigation's document loads, then the resent one replaces it.
        setTimeout(() => {
          p.currentUrl = url;
          p.emit("framenavigated", MAIN);
        }, 15);
        setTimeout(() => p.emit("response", answerTo(resent)), 19);
        setTimeout(() => p.emit("framenavigated", MAIN), 24);
        setTimeout(() => p.emit("domcontentloaded"), 29);
        throw new Error(interrupted);
      },
    ]);
    const started = Date.now();
    let settledAt = Number.NaN;
    const pending = gotoWithCommitResend(page.asPage(), url, 5000, 20).then(() => {
      settledAt = Date.now();
    });
    await vi.runAllTimersAsync();
    await pending;
    expect(settledAt - started).toBe(60);
  });

  it("returns as soon as the resent request fails", async () => {
    const page = lateFirst("http://x/", (p, resent) => {
      setTimeout(() => p.emit("requestfailed", resent), 40);
    });
    await expect(settleTime(page, "http://x/")).resolves.toBe(251);
  });

  it("stops waiting one stall window after the first navigation when the resend goes quiet", async () => {
    const page = lateFirst("http://x/", () => undefined);
    await expect(settleTime(page, "http://x/")).resolves.toBe(436);
  });

  it("recovers from mutual same-URL interruption when the page commits and loads the URL", async () => {
    const url = "http://127.0.0.1:35617/";
    const err = `page.goto: Navigation to "${url}" is interrupted by another navigation to "${url}"`;
    const page = new FakePage([
      async (p) => {
        await tick(1);
        p.emit("response", response(200));
        await tick(25);
        throw new Error(err);
      },
      async (p) => {
        await tick(10);
        setTimeout(() => {
          p.currentUrl = url;
          p.emit("framenavigated", MAIN);
        }, 15);
        throw new Error(err);
      },
    ]);
    const pending = gotoWithCommitResend(page.asPage(), url, 500, 20);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual({
      resent: true,
    });
    expect(page.calls).toHaveLength(2);
    expect(page.listenerCount("framenavigated")).toBe(0);
  });

  it("propagates interruption to a different URL instead of treating it as loaded", async () => {
    const url = "http://127.0.0.1:35617/";
    const page = new FakePage([
      stalls(200),
      async (p) => {
        await tick(5);
        p.currentUrl = "http://127.0.0.1:35617/login";
        throw new Error(
          `page.goto: Navigation to "${url}" is interrupted by another navigation to "http://127.0.0.1:35617/login"`,
        );
      },
    ]);
    const assertion = expect(gotoWithCommitResend(page.asPage(), url, 500, 20)).rejects.toThrow(
      /interrupted by another navigation to "http:\/\/127\.0\.0\.1:35617\/login"/,
    );
    await vi.runAllTimersAsync();
    await assertion;
  });

  it("propagates mutual same-URL interruption when the page stays on about:blank", async () => {
    const url = "http://127.0.0.1:35617/";
    const err = `page.goto: Navigation to "${url}" is interrupted by another navigation to "${url}"`;
    const page = new FakePage([
      async (p) => {
        await tick(1);
        p.emit("response", response(200));
        await tick(25);
        throw new Error(err);
      },
      async () => {
        await tick(10);
        throw new Error(err);
      },
    ]);
    const assertion = expect(gotoWithCommitResend(page.asPage(), url, 150, 20)).rejects.toThrow(
      /interrupted by another navigation/,
    );
    await vi.runAllTimersAsync();
    await assertion;
  });

  it("does not mistake an uncommitted reload for a recovered same-URL interruption", async () => {
    const url = "http://127.0.0.1:35617/";
    const err = `page.goto: Navigation to "${url}" is interrupted by another navigation to "${url}"`;
    const page = new FakePage([
      async (p) => {
        await tick(1);
        p.emit("response", response(200));
        await tick(25);
        throw new Error(err);
      },
      async () => {
        await tick(10);
        throw new Error(err);
      },
    ]);
    page.currentUrl = url;
    const assertion = expect(gotoWithCommitResend(page.asPage(), url, 150, 20)).rejects.toThrow(
      /interrupted by another navigation/,
    );
    await vi.runAllTimersAsync();
    await assertion;
    expect(page.readyStateReads).toBe(0);
  });
});

describe("isSameUrlInterruption", () => {
  it.each([
    [
      'page.goto: Navigation to "http://127.0.0.1:35617/" is interrupted by another navigation to "http://127.0.0.1:35617/"',
      "http://127.0.0.1:35617/",
      true,
    ],
    [
      'page.goto: Navigation to "http://x/" is interrupted by another navigation to "http://x#top"',
      "http://x/",
      true,
    ],
    [
      'page.goto: Navigation to "http://x/" is interrupted by another navigation to "http://x/login"',
      "http://x/",
      false,
    ],
    [
      'page.goto: Navigation to "http://x/" is interrupted by another navigation to "about:blank"',
      "http://x/",
      false,
    ],
    ["page.goto: Timeout 5000ms exceeded.", "http://x/", false],
  ])("matches %s against %s -> %s", (message, url, expected) => {
    expect(isSameUrlInterruption(new Error(message), url)).toBe(expected);
  });
});

describe("gotoWithinDeadline", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns as soon as goto resolves and never reads the page", async () => {
    const page = new FakePage([healthy]);
    const pending = gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual({ resent: false, loadedBeforeGoto: false });
    expect(page.readyStateReads).toBe(0);
    // goto keeps the whole deadline.
    expect(page.calls[0]!.timeout).toBe(DEADLINE);
  });

  it.each(["complete", "interactive"])(
    "counts a page on the requested URL with readyState %s as loaded",
    async (state) => {
      const page = new FakePage([commitsThenHangs("http://x/page")]);
      page.readyState = async () => state;
      const started = Date.now();
      let settledAt: number | undefined;
      const pending = gotoWithinDeadline(page.asPage(), "http://x/page", DEADLINE, TIMING).then(
        (res) => {
          settledAt = Date.now();
          return res;
        },
      );
      await vi.advanceTimersByTimeAsync(DEADLINE - 1);
      await expect(pending).resolves.toEqual({ resent: false, loadedBeforeGoto: true });
      // Answered before the deadline, so the caller's own race does not fire.
      expect(settledAt! - started).toBeLessThan(DEADLINE);
      expect(page.readyStateReads).toBe(1);
    },
  );

  it("ignores the fragment and a trailing slash when matching the URL", async () => {
    const page = new FakePage([commitsThenHangs("http://x/#top")]);
    const pending = gotoWithinDeadline(page.asPage(), "http://x", DEADLINE, TIMING);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual({
      resent: false,
      loadedBeforeGoto: true,
    });
  });

  it("reports the resend alongside the loaded check", async () => {
    const page = new FakePage([stalls(DEADLINE), commitsThenHangs("http://x/")]);
    const pending = gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual({ resent: true, loadedBeforeGoto: true });
    expect(page.calls).toHaveLength(2);
  });

  it("propagates the goto timeout when the document is still loading", async () => {
    const page = new FakePage([commitsThenHangs("http://x/")]);
    page.readyState = async () => "loading";
    const assertion = expect(
      gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING),
    ).rejects.toThrow(`page.goto: Timeout ${DEADLINE}ms exceeded.`);
    await vi.runAllTimersAsync();
    await assertion;
    expect(page.readyStateReads).toBe(1);
  });

  it.each([
    ["another path", "http://x/other"],
    ["another origin", "http://y/"],
    ["another query", "http://x/?a=2"],
    ["about:blank", "about:blank"],
  ])("propagates the goto timeout when the page is on %s", async (_label, landed) => {
    const page = new FakePage([commitsThenHangs(landed)]);
    const assertion = expect(
      gotoWithinDeadline(page.asPage(), "http://x/?a=1", DEADLINE, TIMING),
    ).rejects.toThrow(/Timeout \d+ms exceeded/);
    await vi.runAllTimersAsync();
    await assertion;
    // The URL decides first; the page is not asked for its readyState.
    expect(page.readyStateReads).toBe(0);
  });

  it("propagates the goto timeout when the readyState read throws", async () => {
    const page = new FakePage([commitsThenHangs("http://x/")]);
    page.readyState = async () => {
      throw new Error("Execution context was destroyed");
    };
    const assertion = expect(
      gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING),
    ).rejects.toThrow(`page.goto: Timeout ${DEADLINE}ms exceeded.`);
    await vi.runAllTimersAsync();
    await assertion;
  });

  it("bounds a readyState read that never answers", async () => {
    const page = new FakePage([commitsThenHangs("http://x/")]);
    page.readyState = () => new Promise(() => undefined);
    const assertion = expect(
      gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING),
    ).rejects.toThrow(`page.goto: Timeout ${DEADLINE}ms exceeded.`);
    await vi.runAllTimersAsync();
    await assertion;
  });

  it("leaves a redirect that lands elsewhere to the timeout", async () => {
    const page = new FakePage([noDocumentThenHangs(302, "http://x/login")]);
    const assertion = expect(
      gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING),
    ).rejects.toThrow(/Timeout \d+ms exceeded/);
    await vi.runAllTimersAsync();
    await assertion;
    expect(page.calls).toHaveLength(1);
  });

  it("leaves a 204 that keeps the page on about:blank to the timeout", async () => {
    const page = new FakePage([noDocumentThenHangs(204)]);
    const assertion = expect(
      gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING),
    ).rejects.toThrow(/Timeout \d+ms exceeded/);
    await vi.runAllTimersAsync();
    await assertion;
    expect(page.calls).toHaveLength(1);
    expect(page.readyStateReads).toBe(0);
  });

  it("propagates a non-timeout error unchanged without reading the page", async () => {
    const page = new FakePage([
      async () => {
        await tick(1);
        throw new Error("page.goto: net::ERR_CONNECTION_REFUSED");
      },
    ]);
    const assertion = expect(
      gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING),
    ).rejects.toThrow("page.goto: net::ERR_CONNECTION_REFUSED");
    await vi.runAllTimersAsync();
    await assertion;
    expect(page.readyStateReads).toBe(0);
  });

  it("does not count a reload of the current URL that never commits", async () => {
    // URL and readyState still describe the old document.
    const page = new FakePage([
      async (_p, call) => {
        const timeout = page.calls[call - 1]!.timeout;
        await tick(timeout);
        throw new Error(`page.goto: Timeout ${timeout}ms exceeded.`);
      },
    ]);
    page.currentUrl = "http://x/";
    const assertion = expect(
      gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING),
    ).rejects.toThrow(`page.goto: Timeout ${DEADLINE}ms exceeded.`);
    await vi.runAllTimersAsync();
    await assertion;
    expect(page.readyStateReads).toBe(0);
  });

  it("counts a reload of the current URL that committed", async () => {
    const page = new FakePage([commitsThenHangs("http://x/")]);
    page.currentUrl = "http://x/";
    const pending = gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual({ resent: false, loadedBeforeGoto: true });
    // Every listener is gone once the abandoned goto has timed out.
    expect(page.listenerCount("framenavigated")).toBe(0);
    expect(page.listenerCount("response")).toBe(0);
  });

  it("skips the check on a deadline too short to hold one", async () => {
    const page = new FakePage([commitsThenHangs("http://x/")]);
    const assertion = expect(
      gotoWithinDeadline(page.asPage(), "http://x/", 5, TIMING),
    ).rejects.toThrow(/Timeout 5ms exceeded/);
    await vi.runAllTimersAsync();
    await assertion;
    expect(page.readyStateReads).toBe(0);
  });
});

describe("isRequestedDocument", () => {
  it.each([
    ["http://x/a", "http://x/a", true],
    ["http://x/a/", "http://x/a", true],
    ["http://x/", "http://x", true],
    ["http://x/a#part", "http://x/a", true],
    ["HTTP://X:80/a", "http://x/a", true],
    ["http://x/a?q=1", "http://x/a?q=1", true],
    ["http://x/a?q=1", "http://x/a?q=2", false],
    ["http://x/b", "http://x/a", false],
    ["https://x/a", "http://x/a", false],
    ["http://y/a", "http://x/a", false],
    ["about:blank", "about:blank", false],
    ["", "http://x/a", false],
  ])("%s against %s is %s", (landed, requested, expected) => {
    expect(isRequestedDocument(landed, requested)).toBe(expected);
  });
});

describe("navigateWarnings", () => {
  it("is empty for a plain navigation", () => {
    expect(navigateWarnings({ resent: false, loadedBeforeGoto: false })).toEqual([]);
  });

  it("lists the resend before the loaded check", () => {
    expect(navigateWarnings({ resent: true, loadedBeforeGoto: true })).toEqual([
      resentWarning(),
      LOADED_BEFORE_GOTO_WARNING,
    ]);
  });
});
