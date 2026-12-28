import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  UntilRules,
  cookieDomainInSite,
  cookieDomainMatches,
  namesACondition,
  URL_GLOB_MAX_INPUT,
  compileUrlGlob,
  urlGlobMatches,
  type UntilConditions,
  type UntilSnapshot,
} from "./until-conditions.js";
import { AutoDetector, detectionUrl, type Detection } from "./auth-surface-settle.js";

const START = "https://app.test/login?next=%2Fhome";
const snap = (url: string, over: Partial<UntilSnapshot> = {}): UntilSnapshot => ({
  currentUrl: url,
  cookiePresent: null,
  selectorVisible: null,
  selectorGone: null,
  ...over,
});

describe("urlGlobMatches", () => {
  it.each([
    ["https://app.test/home", "https://app.test/home", true],
    ["https://app.test/home", "https://app.test/home/x", false],
    ["https://app.test/*", "https://app.test/home", true],
    ["https://app.test/*", "https://app.test/a/b", false],
    ["https://app.test/**", "https://app.test/a/b", true],
    ["https://app.test/**", "https://app.test/", true],
    ["**/dashboard", "https://app.test/team/dashboard", true],
    ["**/dashboard", "https://app.test/team/dashboardx", false],
    ["https://app.test/*/settings", "https://app.test/team/settings", true],
    ["https://app.test/*/settings", "https://app.test/a/b/settings", false],
    ["https://app.test/**/settings", "https://app.test/a/b/settings", true],
    ["https://app.test/*x", "https://app.test/axbx", true],
    ["https://app.test/inbox?", "https://app.test/inbox2", true],
    ["https://app.test/inbox?", "https://app.test/inbox/", false],
    ["https://app.test/a.b", "https://app.test/axb", false],
    ["https://app.test/(x)", "https://app.test/(x)", true],
    ["https://app.test/***", "https://app.test/a/b", true],
    ["", "", true],
    ["", "x", false],
  ])("%s against %s is %s", (glob, url, matches) => {
    expect(urlGlobMatches(compileUrlGlob(glob), url)).toBe(matches);
  });

  // Work is counted, not timed, so host load cannot change the result. The
  // matcher reads the input and the compiled glob by index; both are wrapped to
  // count those reads and to stop a run that passes its budget.
  function counted<T extends object>(target: T, budget: number) {
    const count = { reads: 0 };
    const proxy = new Proxy(target, {
      get(t, p) {
        if (typeof p === "string" && /^\d+$/.test(p) && ++count.reads > budget)
          throw new Error(`over the budget of ${budget} reads`);
        return Reflect.get(t, p) as unknown;
      },
    });
    return { proxy, count };
  }

  const asInput = (s: object): string => s as unknown as string;

  it("stays bounded on a hostile long path with several double stars", () => {
    const globs = [
      "**a**a**a**b",
      "https://app.test/**/**/**/**/done",
      "**/*/*/*/*/*/*/x",
      `${"*/".repeat(100)}z`,
      `${"**?".repeat(60)}z`,
    ];
    const path = `https://app.test/${"a/".repeat(256)}`;
    for (const g of globs) {
      const tokens = compileUrlGlob(g);
      // One pass over the input, at most three token reads per position per
      // character. A matcher that backtracks passes these by orders of magnitude.
      const input = counted(new String(path), path.length);
      const pattern = counted(tokens, 3 * tokens.length * (path.length + 1));
      expect(urlGlobMatches(pattern.proxy, asInput(input.proxy)), g).toBe(false);
      expect(input.count.reads, g).toBeGreaterThan(0);
      expect(pattern.count.reads, g).toBeGreaterThan(0);
    }
  });

  it("does not match anything over the input cap, without scanning it", () => {
    const huge = `https://app.test/${"a".repeat(URL_GLOB_MAX_INPUT)}`;
    for (const g of ["**", "**a**a**a**b"]) {
      const input = counted(new String(huge), 0);
      expect(urlGlobMatches(compileUrlGlob(g), asInput(input.proxy)), g).toBe(false);
    }
    expect(urlGlobMatches(compileUrlGlob("**"), "x".repeat(URL_GLOB_MAX_INPUT))).toBe(true);
  });
});

describe("cookieDomainMatches", () => {
  it.each([
    [".app.test", "app.test", true],
    ["app.test", ".app.test", true],
    ["login.app.test", "app.test", true],
    ["evilapp.test", "app.test", false],
    ["APP.test", "app.TEST", true],
    ["app.test", "login.app.test", false],
  ])("%s for %s is %s", (have, want, ok) => {
    expect(cookieDomainMatches(have, want)).toBe(ok);
  });
});

describe("cookieDomainInSite", () => {
  it.each([
    ["app.test", "https://login.app.test/x", true],
    [".app.test", "https://app.test/", true],
    ["login.app.test", "https://app.test/", true],
    ["other.test", "https://app.test/", false],
    ["test", "https://app.test/", false],
    ["co.uk", "https://shop.example.co.uk/", false],
    ["example.co.uk", "https://shop.example.co.uk/", true],
    ["127.0.0.1", "http://127.0.0.1:8080/", true],
    ["app.test", "about:blank", false],
  ])("%s on %s is %s", (domain, url, ok) => {
    expect(cookieDomainInSite(domain, url)).toBe(ok);
  });
});

describe("namesACondition", () => {
  it("is false for an empty object or one that sets only settleMs", () => {
    expect(namesACondition({})).toBe(false);
    expect(namesACondition({ settleMs: 1_000 })).toBe(false);
    expect(namesACondition({ urlLeft: true })).toBe(true);
    expect(namesACondition({ cookie: { name: "sid" } })).toBe(true);
  });
});

describe("UntilRules", () => {
  it("matches the glob on origin plus path, ignoring the query", () => {
    const r = new UntilRules({ urlMatches: "https://app.test/home" }, START);
    expect(r.observe(snap("https://app.test/home?code=abc#x"))).toEqual({ holds: true });
    expect(r.observe(snap("https://app.test/login"))).toEqual({
      holds: false,
      reason: "url-not-matched",
    });
  });

  it("urlLeft holds once origin plus path differs from the start", () => {
    const r = new UntilRules({ urlLeft: true }, START);
    expect(r.observe(snap("https://app.test/login?error=1"))).toEqual({
      holds: false,
      reason: "url-not-left",
    });
    expect(r.observe(snap("https://app.test/home"))).toEqual({ holds: true });
  });

  it("needs every named condition (AND)", () => {
    const c: UntilConditions = {
      urlLeft: true,
      cookie: { name: "sid" },
      selectorVisible: "#avatar",
      selectorGone: "#pw",
    };
    const r = new UntilRules(c, START);
    const home = "https://app.test/home";
    const all = { cookiePresent: true, selectorVisible: true, selectorGone: true };
    expect(r.observe(snap(home, all))).toEqual({ holds: true });
    expect(r.observe(snap(home, { ...all, cookiePresent: false }))).toMatchObject({
      reason: "cookie-missing",
    });
    expect(r.observe(snap(home, { ...all, selectorVisible: false }))).toMatchObject({
      reason: "selector-not-visible",
    });
    expect(r.observe(snap(home, { ...all, selectorGone: false }))).toMatchObject({
      reason: "selector-visible",
    });
  });
});

describe("the settle window on structured conditions", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function harness(conditions: UntilConditions, settleMs = 2_000) {
    let current = snap(START);
    let result: Detection | undefined;
    const detector = new AutoDetector(new UntilRules(conditions, START), {
      probe: async () => current,
      settleMs,
      pollMs: 500,
      rule: "until",
    });
    void detector.settled.then((d) => (result = d));
    detector.start();
    return {
      detector,
      set: (s: UntilSnapshot) => (current = s),
      done: () => result,
    };
  }

  it("a two-hop redirect chain restarts the window and completes once, on the last page", async () => {
    const h = harness({ urlMatches: "https://app.test/**" });
    // The login page already matches: the window opens.
    await vi.advanceTimersByTimeAsync(1_500);
    // Hop 1: a document request starts, then the frame navigates.
    h.detector.requestStarted();
    h.set(snap("https://app.test/callback?code=secret"));
    h.detector.navigated();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.done()).toBeUndefined();
    h.detector.requestEnded();
    // Hop 2.
    h.detector.requestStarted();
    h.set(snap("https://app.test/home"));
    h.detector.navigated();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.done()).toBeUndefined();
    expect(h.detector.inspect().reason).toBe("request-in-flight");
    h.detector.requestEnded();
    await vi.advanceTimersByTimeAsync(1_900);
    expect(h.done()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(700);
    expect(h.done()).toEqual({ rule: "until", url: "https://app.test/home" });
  });

  it("a condition that breaks inside the window closes it", async () => {
    const h = harness({ cookie: { name: "sid" } }, 1_000);
    h.set(snap(START, { cookiePresent: true }));
    await vi.advanceTimersByTimeAsync(600);
    h.set(snap(START, { cookiePresent: false }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.done()).toBeUndefined();
    expect(h.detector.inspect().reason).toBe("cookie-missing");
    h.set(snap(START, { cookiePresent: true }));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.done()).toEqual({ rule: "until", url: "https://app.test/login" });
  });

  it("stop() ends it with no detection", async () => {
    const h = harness({ urlLeft: true });
    h.set(snap("https://app.test/home"));
    await vi.advanceTimersByTimeAsync(500);
    h.detector.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.done()).toBeUndefined();
    expect(h.detector.inspect().reason).toBe("stopped");
  });

  it("reports token-shaped path segments as :id, and never the query", async () => {
    const h = harness({ urlLeft: true }, 500);
    h.set(snap("https://app.test/reset/a1b2c3d4e5f6a7b8c9d0e1f2/12345?token=x#y"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.done()).toEqual({ rule: "until", url: "https://app.test/reset/:id/:id" });
  });
});

describe("detectionUrl", () => {
  it.each([
    ["https://app.test/home?code=abc#frag", "https://app.test/home"],
    ["https://app.test/u/550e8400-e29b-41d4-a716-446655440000", "https://app.test/u/:id"],
    ["https://user:pw@app.test/x", "https://app.test/x"],
    ["data:text/html,<p>secret</p>", "data:…"],
  ])("%s → %s", (url, out) => {
    expect(detectionUrl(url)).toBe(out);
  });
});
