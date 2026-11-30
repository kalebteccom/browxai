import { EventEmitter } from "node:events";
import { describe, it, expect } from "vitest";
import {
  gotoWithCommitResend,
  gotoWithinDeadline,
  isRequestedDocument,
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
  it("navigates once when the frame commits", async () => {
    const page = new FakePage([healthy]);
    await expect(gotoWithCommitResend(page.asPage(), "http://x/", 5000, 20)).resolves.toEqual({
      resent: false,
    });
    expect(page.calls).toHaveLength(1);
    expect(page.listenerCount("response")).toBe(0);
    expect(page.listenerCount("framenavigated")).toBe(0);
  });

  it("sends the navigation again when the response arrived and the frame never committed", async () => {
    const page = new FakePage([stalls(200), healthy]);
    await expect(gotoWithCommitResend(page.asPage(), "http://x/", 5000, 20)).resolves.toEqual({
      resent: true,
    });
    expect(page.calls.map((c) => c.url)).toEqual(["http://x/", "http://x/"]);
    // The resend gets what is left of the budget, not a fresh one.
    expect(page.calls[1]!.timeout).toBeLessThan(5000);
    expect(page.calls[1]!.timeout).toBeGreaterThan(4000);
  });

  it("sends it again only once", async () => {
    const page = new FakePage([stalls(200), stalls(30)]);
    await expect(gotoWithCommitResend(page.asPage(), "http://x/", 5000, 20)).rejects.toThrow(
      /Timeout exceeded/,
    );
    expect(page.calls).toHaveLength(2);
  });

  it("does not resend a slow server whose response has not arrived", async () => {
    const page = new FakePage([
      async () => {
        await tick(80);
        throw new Error("page.goto: Timeout exceeded");
      },
    ]);
    await expect(gotoWithCommitResend(page.asPage(), "http://x/", 5000, 20)).rejects.toThrow(
      /Timeout exceeded/,
    );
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
    await expect(gotoWithCommitResend(page.asPage(), "http://x/", 5000, 20)).rejects.toThrow(
      /Timeout exceeded/,
    );
    expect(page.calls).toHaveLength(1);
  });

  it("propagates a fast navigation error without resending", async () => {
    const page = new FakePage([
      async () => {
        await tick(1);
        throw new Error("page.goto: net::ERR_CONNECTION_REFUSED");
      },
    ]);
    await expect(gotoWithCommitResend(page.asPage(), "http://x/", 5000, 20)).rejects.toThrow(
      /ERR_CONNECTION_REFUSED/,
    );
    expect(page.calls).toHaveLength(1);
  });

  it("names the stall window in the warning", () => {
    expect(resentWarning(1500)).toContain("1500ms");
  });
});

describe("gotoWithinDeadline", () => {
  it("returns as soon as goto resolves and never reads the page", async () => {
    const page = new FakePage([healthy]);
    await expect(gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING)).resolves.toEqual(
      { resent: false, loadedBeforeGoto: false },
    );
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
      await expect(
        gotoWithinDeadline(page.asPage(), "http://x/page", DEADLINE, TIMING),
      ).resolves.toEqual({ resent: false, loadedBeforeGoto: true });
      // Answered before the deadline, so the caller's own race does not fire.
      expect(Date.now() - started).toBeLessThan(DEADLINE);
      expect(page.readyStateReads).toBe(1);
    },
  );

  it("ignores the fragment and a trailing slash when matching the URL", async () => {
    const page = new FakePage([commitsThenHangs("http://x/#top")]);
    await expect(gotoWithinDeadline(page.asPage(), "http://x", DEADLINE, TIMING)).resolves.toEqual({
      resent: false,
      loadedBeforeGoto: true,
    });
  });

  it("reports the resend alongside the loaded check", async () => {
    const page = new FakePage([stalls(DEADLINE), commitsThenHangs("http://x/")]);
    await expect(gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING)).resolves.toEqual(
      { resent: true, loadedBeforeGoto: true },
    );
    expect(page.calls).toHaveLength(2);
  });

  it("propagates the goto timeout when the document is still loading", async () => {
    const page = new FakePage([commitsThenHangs("http://x/")]);
    page.readyState = async () => "loading";
    await expect(gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING)).rejects.toThrow(
      `page.goto: Timeout ${DEADLINE}ms exceeded.`,
    );
    expect(page.readyStateReads).toBe(1);
  });

  it.each([
    ["another path", "http://x/other"],
    ["another origin", "http://y/"],
    ["another query", "http://x/?a=2"],
    ["about:blank", "about:blank"],
  ])("propagates the goto timeout when the page is on %s", async (_label, landed) => {
    const page = new FakePage([commitsThenHangs(landed)]);
    await expect(
      gotoWithinDeadline(page.asPage(), "http://x/?a=1", DEADLINE, TIMING),
    ).rejects.toThrow(/Timeout \d+ms exceeded/);
    // The URL decides first; the page is not asked for its readyState.
    expect(page.readyStateReads).toBe(0);
  });

  it("propagates the goto timeout when the readyState read throws", async () => {
    const page = new FakePage([commitsThenHangs("http://x/")]);
    page.readyState = async () => {
      throw new Error("Execution context was destroyed");
    };
    await expect(gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING)).rejects.toThrow(
      `page.goto: Timeout ${DEADLINE}ms exceeded.`,
    );
  });

  it("bounds a readyState read that never answers", async () => {
    const page = new FakePage([commitsThenHangs("http://x/")]);
    page.readyState = () => new Promise(() => undefined);
    await expect(gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING)).rejects.toThrow(
      `page.goto: Timeout ${DEADLINE}ms exceeded.`,
    );
  });

  it("leaves a redirect that lands elsewhere to the timeout", async () => {
    const page = new FakePage([noDocumentThenHangs(302, "http://x/login")]);
    await expect(gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING)).rejects.toThrow(
      /Timeout \d+ms exceeded/,
    );
    expect(page.calls).toHaveLength(1);
  });

  it("leaves a 204 that keeps the page on about:blank to the timeout", async () => {
    const page = new FakePage([noDocumentThenHangs(204)]);
    await expect(gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING)).rejects.toThrow(
      /Timeout \d+ms exceeded/,
    );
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
    await expect(gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING)).rejects.toThrow(
      "page.goto: net::ERR_CONNECTION_REFUSED",
    );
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
    await expect(gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING)).rejects.toThrow(
      `page.goto: Timeout ${DEADLINE}ms exceeded.`,
    );
    expect(page.readyStateReads).toBe(0);
  });

  it("counts a reload of the current URL that committed", async () => {
    const page = new FakePage([commitsThenHangs("http://x/")]);
    page.currentUrl = "http://x/";
    await expect(gotoWithinDeadline(page.asPage(), "http://x/", DEADLINE, TIMING)).resolves.toEqual(
      { resent: false, loadedBeforeGoto: true },
    );
    // Every listener is gone once the abandoned goto has timed out.
    await tick(DEADLINE);
    expect(page.listenerCount("framenavigated")).toBe(0);
    expect(page.listenerCount("response")).toBe(0);
  });

  it("skips the check on a deadline too short to hold one", async () => {
    const page = new FakePage([commitsThenHangs("http://x/")]);
    await expect(gotoWithinDeadline(page.asPage(), "http://x/", 5, TIMING)).rejects.toThrow(
      /Timeout 5ms exceeded/,
    );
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
