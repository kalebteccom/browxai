import { describe, expect, it } from "vitest";
import {
  resolveCssUrl,
  rewriteCss,
  scanCssUrls,
  styleBlocks,
  type CssRewrite,
} from "./css-urls.js";

const state = (over: Partial<CssRewrite> = {}): CssRewrite => ({
  lookup: (url) => `[${url}]`,
  left: Number.MAX_SAFE_INTEGER,
  overBudget: 0,
  used: new Set(),
  ...over,
});
const base = "https://x.test/css/deep/site.css";

describe("resolveCssUrl", () => {
  it("skips a reference, base or result past the length limit", () => {
    const long = "a".repeat(9_000);
    expect(resolveCssUrl(long, base)).toBeNull();
    expect(resolveCssUrl("a.png", `https://x.test/${long}/`)).toBeNull();
    expect(resolveCssUrl("a".repeat(5_000), `https://x.test/${"b".repeat(5_000)}/`)).toBeNull();
    expect(resolveCssUrl("a.png", base)?.url).toBe("https://x.test/css/deep/a.png");
  });
});

describe("rewriteCss", () => {
  it("resolves quoted and unquoted URLs against the sheet", () => {
    const css = `a{b:url(../a.png)}c{d:URL( "b.png" )}e{f:url('/c.png')}@import "d.css";`;
    expect(rewriteCss(css, base, state())).toBe(
      `a{b:url([https://x.test/css/a.png])}c{d:URL( "[https://x.test/css/deep/b.png]" )}` +
        `e{f:url('[https://x.test/c.png]')}@import "[https://x.test/css/deep/d.css]";`,
    );
  });

  it("leaves data: URLs, fragments, comments and plain strings alone", () => {
    const css = `a{b:url(data:image/png;base64,AA==);c:url("data:image/svg+xml,<svg url(x.png)>")}
      d{e:url(#f);content:"url(g.png)"} /* url(h.png) */ i{j:myurl(k.png)}`;
    expect(rewriteCss(css, base, state())).toBe(css);
  });

  it("keeps the fragment of a URL", () => {
    expect(rewriteCss(`url(f.svg#glyph)`, base, state())).toBe(
      `url([https://x.test/css/deep/f.svg]#glyph)`,
    );
  });

  it("stops adding once the budget is spent", () => {
    const s = state({ lookup: () => "x".repeat(20), left: 20 });
    expect(rewriteCss(`url(a) url(b)`, base, s)).toBe(`url(${"x".repeat(20)}) url(b)`);
    expect(s.overBudget).toBe(1);
  });

  it("reads hostile input in one pass", () => {
    const started = performance.now();
    for (const piece of ["url(", "url( ", 'url("', "/*", "@import ", "url(a "]) {
      scanCssUrls(piece.repeat(200_000));
    }
    styleBlocks("<style>".repeat(200_000));
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
