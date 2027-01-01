import { describe, it, expect, vi } from "vitest";
import { applyStealth, buildStealthScript } from "./stealth.js";

describe("buildStealthScript", () => {
  it("guards against double-apply via a sentinel and uses configurable property descriptors", () => {
    const s = buildStealthScript();
    // sentinel name and the early-return must be present
    expect(s).toContain("__browx_stealth");
    expect(s).toMatch(/if \(window\.__browx_stealth\) return/);
    // every defineProperty in the script must be configurable so a future
    // legitimate overwrite (or a re-apply with a different value) isn't
    // permanently locked out.
    const defineProps = s.match(/Object\.defineProperty\([^)]+\)/g) ?? [];
    expect(defineProps.length).toBeGreaterThanOrEqual(3);
    for (const dp of defineProps) {
      // each defineProperty appears in a block that has `configurable: true`
      // nearby — verify the script as a whole contains no non-configurable
      // patches (`configurable: false` would be a footgun).
      expect(dp).not.toContain("configurable: false");
    }
    expect(s).not.toContain("configurable: false");
  });

  it("applies configurable, enumerable, frozen patches and tolerates locked window / primitive chrome", () => {
    const win: Record<string, unknown> = { chrome: "not-an-object" };
    const navigator: Record<string, unknown> = { webdriver: true, plugins: [], languages: [] };
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const fn = new Function("window", "navigator", buildStealthScript());
    expect(() => fn(win, navigator)).not.toThrow();

    expect(navigator.webdriver).toBe(false);
    expect(Object.getOwnPropertyDescriptor(navigator, "webdriver")).toMatchObject({
      configurable: true,
      enumerable: true,
    });
    expect(Object.getOwnPropertyDescriptor(navigator, "plugins")).toMatchObject({
      configurable: true,
      enumerable: true,
    });
    expect(Object.isFrozen(navigator.plugins)).toBe(true);
    expect(Object.isFrozen((navigator.plugins as unknown[])[0])).toBe(true);
    expect(Object.getOwnPropertyDescriptor(navigator, "languages")).toMatchObject({
      configurable: true,
      enumerable: true,
    });
    expect(navigator.languages).toBe(navigator.languages);
    expect(Object.isFrozen(navigator.languages)).toBe(true);
    expect(win.chrome).toBe("not-an-object");

    // Second run is a no-op because of the sentinel.
    expect(() => fn(win, navigator)).not.toThrow();

    // Locked window that rejects defineProperty does not throw.
    const lockedWin = new Proxy(
      {},
      {
        defineProperty() {
          throw new TypeError("non-extensible");
        },
      },
    );
    const nav2: Record<string, unknown> = { languages: [] };
    expect(() => fn(lockedWin, nav2)).not.toThrow();
    expect(nav2.webdriver).toBe(false);
  });
});

describe("applyStealth", () => {
  function fakeContext() {
    const pages = [{ evaluate: vi.fn(async () => undefined) }];
    return {
      addInitScript: vi.fn(async () => undefined),
      pages: () => pages,
      _pages: pages,
    };
  }

  it("registers the init script and re-applies it to already-open pages", async () => {
    const ctx = fakeContext();

    await applyStealth(ctx as any);
    expect(ctx.addInitScript).toHaveBeenCalledTimes(1);
    expect(ctx._pages[0]!.evaluate).toHaveBeenCalledTimes(1);
  });

  it("does not throw if a page evaluate fails (best-effort re-apply)", async () => {
    const ctx = fakeContext();
    ctx._pages[0]!.evaluate = vi.fn(async () => {
      throw new Error("page closed");
    });

    await expect(applyStealth(ctx as any)).resolves.toBeUndefined();
  });
});
