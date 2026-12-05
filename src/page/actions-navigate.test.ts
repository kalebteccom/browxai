import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import type { ActionContext, ElementProbe } from "./actionresult.js";
import { navigate } from "./actions.js";
import { LOADED_BEFORE_GOTO_WARNING } from "./navigate-commit.js";

// The action window (pre/post snapshots, network tap, settle) has its own
// tests. Here it only runs the body and hands back what the body returned, so
// these tests see what `navigate` puts on the result's warnings.
vi.mock("./actionresult.js", async (orig) => ({
  ...(await orig<typeof import("./actionresult.js")>()),
  runInActionWindow: async (
    _ctx: unknown,
    _descriptor: unknown,
    _opts: unknown,
    body: () => Promise<ElementProbe | void>,
  ) => body(),
}));

const MAIN = { name: "main" };

/** A page whose `goto` commits `landed` and then either resolves or never does
 *  until its timeout, with a scripted readyState. */
class Page extends EventEmitter {
  currentUrl = "about:blank";
  constructor(
    private landed: string,
    private resolves: boolean,
    private state: string,
  ) {
    super();
  }
  mainFrame() {
    return MAIN;
  }
  url() {
    return this.currentUrl;
  }
  async evaluate() {
    return this.state;
  }
  async goto(_url: string, opts: { timeout: number }) {
    // Driven by fake timers: yield one virtual ms before committing the main frame.
    await new Promise((r) => setTimeout(r, 1));
    this.currentUrl = this.landed;
    this.emit("framenavigated", MAIN);
    if (this.resolves) return null;
    // Driven by fake timers: simulate Playwright rejecting goto at opts.timeout.
    await new Promise((r) => setTimeout(r, opts.timeout));
    throw new Error(`page.goto: Timeout ${opts.timeout}ms exceeded.`);
  }
}

function ctxFor(page: Page): ActionContext {
  return { page } as unknown as ActionContext;
}

// navigate's default timing checks a 500ms deadline at 425ms.
const DEADLINE = 500;

describe("navigate", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("carries no warnings for a navigation goto resolves", async () => {
    const page = new Page("http://x/", true, "complete");
    const pending = navigate(ctxFor(page), { url: "http://x/", deadlineMs: DEADLINE });
    await vi.runAllTimersAsync();
    const probe = await pending;
    expect(probe).toBeUndefined();
  });

  it("succeeds with a warning when the page loaded and goto did not resolve", async () => {
    const page = new Page("http://x/", false, "complete");
    const pending = navigate(ctxFor(page), {
      url: "http://x/",
      deadlineMs: DEADLINE,
    });
    await vi.runAllTimersAsync();
    const probe = (await pending) as unknown as ElementProbe;
    expect(probe.warnings).toEqual([LOADED_BEFORE_GOTO_WARNING]);
  });

  it("fails as before when the page is still loading", async () => {
    const page = new Page("http://x/", false, "loading");
    const assertion = expect(
      navigate(ctxFor(page), { url: "http://x/", deadlineMs: DEADLINE }),
    ).rejects.toThrow(/Timeout 500ms exceeded/);
    await vi.runAllTimersAsync();
    await assertion;
  });

  it("fails as before when the page landed on another URL", async () => {
    const page = new Page("http://x/elsewhere", false, "complete");
    const assertion = expect(
      navigate(ctxFor(page), { url: "http://x/", deadlineMs: DEADLINE }),
    ).rejects.toThrow(/Timeout 500ms exceeded/);
    await vi.runAllTimersAsync();
    await assertion;
  });
});
