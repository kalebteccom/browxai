import { describe, it, expect, vi } from "vitest";
import { buildOverlayHideScript, applyOverlayHide } from "./overlay-hide.js";

describe("buildOverlayHideScript", () => {
  it("embeds selectors as JSON literals (no expression interpolation)", () => {
    const s = buildOverlayHideScript(["#hmr", ".cookie-banner"]);
    expect(s).toContain('["#hmr",".cookie-banner"]');
    expect(s).toContain("pointer-events:none !important;display:none !important;");
    // written via textContent — not HTML-parsed, can't escape <style>
    expect(s).toContain("st.textContent = css");
  });

  it("a hostile selector is JSON-escaped, not executable code", () => {
    const payload = '"];alert(1);//';
    const s = buildOverlayHideScript([payload]);
    // the only place the selector appears is inside the JSON array literal,
    // with the quote backslash-escaped — it cannot break out of the string.
    expect(s).toContain(JSON.stringify([payload]));
    expect(s).toContain('\\"];alert(1);//');
  });

  it("filters invalid selectors at runtime and waits for DOMContentLoaded when root is missing", () => {
    const listeners: Array<[string, () => void, unknown]> = [];
    const appended: Array<{ id: string; textContent: string }> = [];
    const doc = {
      readyState: "loading",
      head: null as null | { appendChild: (el: { id: string; textContent: string }) => void },
      documentElement: null as null | {
        appendChild: (el: { id: string; textContent: string }) => void;
      },
      getElementById: (id: string) => appended.find((el) => el.id === id) ?? null,
      createElement: () => ({ id: "", textContent: "" }),
      addEventListener: (name: string, fn: () => void, opts: unknown) => {
        listeners.push([name, fn, opts]);
      },
    };
    const script = buildOverlayHideScript([
      "#good",
      "",
      "   ",
      ".bad{color:red}",
      ".bad;color:red",
      "@import url(x)",
      ".bad/*c*/",
      ".bad\n.other",
      ".also-good",
    ]);
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const run = new Function("document", script);
    run(doc);
    expect(appended).toHaveLength(0);
    expect(listeners).toHaveLength(1);
    expect(listeners[0]![0]).toBe("DOMContentLoaded");
    expect(listeners[0]![2]).toEqual({ once: true });

    doc.head = { appendChild: (el) => void appended.push(el) };
    listeners[0]![1]();
    expect(appended).toHaveLength(1);
    expect(appended[0]!.textContent).toContain(
      "#good{pointer-events:none !important;display:none !important;}",
    );
    expect(appended[0]!.textContent).toContain(
      ".also-good{pointer-events:none !important;display:none !important;}",
    );
    expect(appended[0]!.textContent).not.toContain(".bad");
    expect(appended[0]!.textContent).not.toContain("@import");
  });
});

describe("applyOverlayHide", () => {
  function fakeContext() {
    const pages = [{ evaluate: vi.fn(async () => undefined) }];
    return {
      addInitScript: vi.fn(async () => undefined),
      pages: () => pages,
      _pages: pages,
    };
  }

  it.each<[string, string[], number]>([
    ["no-ops on an empty selector list (feature off)", [], 0],
    ["registers the init script and re-applies to already-open pages", ["#hmr"], 1],
  ])("%s", async (_label, selectors, calls) => {
    const ctx = fakeContext();

    await applyOverlayHide(ctx as any, selectors);
    expect(ctx.addInitScript).toHaveBeenCalledTimes(calls);
    expect(ctx._pages[0]!.evaluate).toHaveBeenCalledTimes(calls);
  });
});
