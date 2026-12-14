import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthAutoRules, type SurfaceSnapshot } from "./auth-surface-rules.js";
import { AutoDetector, type AutoDetection } from "./auth-surface-settle.js";

const START = "https://app.com/login";
const page = (url: string, surface: boolean | null): SurfaceSnapshot => ({
  currentUrl: url,
  pages: [{ url, surface }],
});
const LOGIN = page(START, true);
const HOME = page("https://app.com/home", false);

interface Harness {
  detector: AutoDetector<SurfaceSnapshot>;
  setPage: (s: SurfaceSnapshot) => void;
  failProbe: (on: boolean) => void;
  done: () => AutoDetection | undefined;
  probes: () => number;
}

function harness(initial: SurfaceSnapshot = LOGIN, settleMs = 2_000, pollMs = 500): Harness {
  let current = initial;
  let failing = false;
  let probes = 0;
  const rules = new AuthAutoRules(START, initial);
  const detector = new AutoDetector(rules, {
    probe: async () => {
      probes++;
      if (failing) throw new Error("renderer gone");
      return current;
    },
    settleMs,
    pollMs,
  });
  let result: AutoDetection | undefined;
  void detector.settled.then((d) => (result = d));
  detector.start();
  return {
    detector,
    setPage: (s) => (current = s),
    failProbe: (on) => (failing = on),
    done: () => result,
    probes: () => probes,
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("AutoDetector settle window", () => {
  it("completes after the rules held for the whole window", async () => {
    const h = harness();
    await vi.advanceTimersByTimeAsync(1_000);
    h.setPage(HOME);
    h.detector.navigated();
    await vi.advanceTimersByTimeAsync(1_900);
    expect(h.done()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(h.done()).toEqual({ rule: "auto", url: "https://app.com/home" });
    expect(h.detector.inspect().reason).toBe("detected");
  });

  it("restarts the window on every navigation of a redirect chain", async () => {
    const h = harness();
    h.setPage(page("https://app.com/cb", false));
    h.detector.navigated();
    for (const hop of ["/cb2", "/cb3", "/home"]) {
      await vi.advanceTimersByTimeAsync(1_500);
      h.setPage(page(`https://app.com${hop}`, false));
      h.detector.navigated();
    }
    await vi.advanceTimersByTimeAsync(1_900);
    expect(h.done()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(h.done()?.url).toBe("https://app.com/home");
  });

  it("does not complete while a document request is in flight", async () => {
    const h = harness();
    h.setPage(HOME);
    h.detector.navigated();
    h.detector.requestStarted();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.done()).toBeUndefined();
    expect(h.detector.inspect().reason).toBe("request-in-flight");
    h.detector.requestEnded();
    await vi.advanceTimersByTimeAsync(2_100);
    expect(h.done()).toBeDefined();
  });

  it("a request that starts inside the window restarts it", async () => {
    const h = harness();
    h.setPage(HOME);
    h.detector.navigated();
    await vi.advanceTimersByTimeAsync(1_500);
    h.detector.requestStarted();
    h.detector.requestEnded();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.done()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(h.done()).toBeDefined();
  });

  it("a surface that comes back mid-window cancels it (an MFA step)", async () => {
    const h = harness();
    h.setPage(HOME);
    h.detector.navigated();
    await vi.advanceTimersByTimeAsync(1_000);
    h.setPage(page("https://app.com/home", true));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.done()).toBeUndefined();
    expect(h.detector.inspect().reason).toBe("surface-present");
  });

  it("checks again at the end of the window", async () => {
    // pollMs longer than the window, so only the end-of-window probe sees the change.
    const h = harness(LOGIN, 2_000, 10_000);
    h.setPage(HOME);
    h.detector.navigated();
    await vi.advanceTimersByTimeAsync(1_000);
    h.setPage(page("https://app.com/home", true));
    await vi.advanceTimersByTimeAsync(1_100);
    expect(h.done()).toBeUndefined();
  });

  it("a failed probe is never signed in", async () => {
    const h = harness();
    h.setPage(HOME);
    h.failProbe(true);
    h.detector.navigated();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.done()).toBeUndefined();
    expect(h.detector.inspect().reason).toBe("probe-failed");
    h.failProbe(false);
    await vi.advanceTimersByTimeAsync(2_600);
    expect(h.done()).toBeDefined();
  });

  it("stop() ends probing and the promise never resolves", async () => {
    const h = harness();
    h.setPage(HOME);
    h.detector.navigated();
    await vi.advanceTimersByTimeAsync(500);
    h.detector.stop();
    const seen = h.probes();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.done()).toBeUndefined();
    expect(h.probes()).toBe(seen);
    expect(h.detector.inspect().reason).toBe("stopped");
  });
});

describe("AutoDetector when not armed", () => {
  it("never probes and never resolves, navigation included", async () => {
    const h = harness(page("https://app.com/pick-account", false));
    expect(h.detector.inspect()).toEqual({ armed: false, probes: 0, reason: "not-armed" });
    h.setPage(HOME);
    h.detector.navigated();
    h.detector.requestStarted();
    h.detector.requestEnded();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.probes()).toBe(0);
    expect(h.done()).toBeUndefined();
  });
});

describe("AutoDetector after a completion", () => {
  async function detectedHarness(): Promise<Harness> {
    const h = harness();
    h.setPage(HOME);
    h.detector.navigated();
    await vi.advanceTimersByTimeAsync(2_600);
    expect(h.done()).toBeDefined();
    return h;
  }

  it("holds while nothing moves, and keeps polling without completing again", async () => {
    const h = await detectedHarness();
    const again = vi.fn();
    void h.detector.next().then(again);
    const before = h.probes();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.detector.holds()).toBe(true);
    expect(h.probes()).toBeGreaterThan(before);
    expect(again).not.toHaveBeenCalled();
  });

  it("stops holding on a navigation to an MFA step, and the next completion needs a new window", async () => {
    const h = await detectedHarness();
    const next = vi.fn();
    void h.detector.next().then(next);
    h.setPage(page("https://app.com/mfa", true));
    h.detector.navigated();
    expect(h.detector.holds()).toBe(false);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.detector.holds()).toBe(false);
    expect(h.detector.inspect().reason).toBe("surface-present");
    expect(next).not.toHaveBeenCalled();
    h.setPage(page("https://app.com/dashboard", false));
    h.detector.navigated();
    await vi.advanceTimersByTimeAsync(2_600);
    expect(next).toHaveBeenCalledWith({ rule: "auto", url: "https://app.com/dashboard" });
    expect(h.detector.holds()).toBe(true);
  });

  it("stops holding on a document request, and after stop() never holds", async () => {
    const h = await detectedHarness();
    h.detector.requestStarted();
    expect(h.detector.holds()).toBe(false);
    h.detector.requestEnded();
    h.detector.stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.detector.holds()).toBe(false);
  });
});
