import { describe, expect, it } from "vitest";
import { rewriteHtml as archiveRewrite } from "../page/archive-assets.js";
import { rewriteHtml as exportRewrite } from "../page/element-export-discovery.js";
import {
  MAX_HITS,
  MAX_REF_CHARS,
  MAX_TOTAL_REF_CHARS,
  rewriteHtml as rewrite,
  rewriteHtmlWithin,
  type Replacement,
} from "./rewrite-refs.js";

describe.each([
  ["page_archive", archiveRewrite],
  ["element_export", exportRewrite],
])("%s rewriteHtml", (_tool, rewriteWithWarnings) => {
  const rewriteHtml = (html: string, replacements: Replacement[]): string => {
    const warnings: string[] = [];
    const out = rewriteWithWarnings(html, replacements, warnings);
    expect(warnings).toEqual([]);
    return out;
  };

  it("does not match inside a data: URI it just inlined", () => {
    const out = rewriteHtml(`<img src="/photo.png"><img src="/abc">`, [
      { rawRef: "/photo.png", replacement: "data:image/png;base64,AA/abcAA" },
      { rawRef: "/abc", replacement: "data:image/png;base64,BBBB" },
    ]);
    expect(out).toBe(
      `<img src="data:image/png;base64,AA/abcAA"><img src="data:image/png;base64,BBBB">`,
    );
  });

  it("does not match inside an asset path it just wrote", () => {
    const out = rewriteHtml(`<a href="logo"></a>`, [
      { rawRef: "logo", replacement: "assets/other/logo-1.bin" },
    ]);
    expect(out).toBe(`<a href="assets/other/logo-1.bin"></a>`);
  });

  it("leaves the payload of a data: URI already in the page alone", () => {
    const html = `<img src="data:image/png;base64,AA/abcAA"><img src="/abc">`;
    expect(rewriteHtml(html, [{ rawRef: "/abc", replacement: "x.png" }])).toBe(
      `<img src="data:image/png;base64,AA/abcAA"><img src="x.png">`,
    );
  });

  it("prefers the longer reference where two overlap", () => {
    const out = rewriteHtml(`url(/a b) "/a b"`, [
      { rawRef: "/a b", replacement: "L" },
      { rawRef: "/a b".slice(0, 2) + " ", replacement: "S" },
    ]);
    expect(out).toBe(`url(L) "L"`);
  });

  it("leaves a longer URL that only starts or ends with the reference", () => {
    const html = `<a href="https://x.test/page/2"></a><a href="/r?u=https://x.test/page"></a>`;
    expect(rewriteHtml(html, [{ rawRef: "https://x.test/page", replacement: "a" }])).toBe(html);
  });

  it("rewrites a reference at every kind of delimiter", () => {
    const html = `"/a.png" '/a.png' url(/a.png) url(&quot;/a.png&quot;) "/a.png 1x,/a.png 2x"`;
    expect(rewriteHtml(html, [{ rawRef: "/a.png", replacement: "A" }])).toBe(
      `"A" 'A' url(A) url(&quot;A&quot;) "A 1x,A 2x"`,
    );
  });

  it("matches a reference under 4 characters only between quotes", () => {
    const out = rewriteHtml(`a.b "a.b" 'a.b' "" `, [
      { rawRef: "a.b", replacement: "R" },
      { rawRef: "", replacement: "never" },
    ]);
    expect(out).toBe(`a.b "R" 'R' "" `);
  });

  it("rewrites a reference that ends inside a base64 payload", () => {
    const ref = "https://cdn.test/i;base64,AAAA";
    const html = `<img src="${ref}">`;
    expect(rewriteHtml(html, [{ rawRef: ref, replacement: "a.png" }])).toBe(`<img src="a.png">`);
  });

  it("rewrites a reference that outerHTML escaped", () => {
    const out = rewriteHtml(`<img src="/i?a=1&amp;b=&quot;2&quot;"><img src="/s?x=<y>&amp;z">`, [
      { rawRef: `/i?a=1&b="2"`, replacement: "one.png" },
      { rawRef: "/s?x=<y>&z", replacement: "two.png" },
    ]);
    expect(out).toBe(`<img src="one.png"><img src="two.png">`);
  });

  it("uses the first replacement of a repeated reference", () => {
    const out = rewriteHtml(`"/x.svg"`, [
      { rawRef: "/x.svg", replacement: "one" },
      { rawRef: "/x.svg", replacement: "two" },
    ]);
    expect(out).toBe(`"one"`);
  });
});

describe("rewriteHtml caps", () => {
  it("skips a multi-megabyte reference and rewrites the others", () => {
    const huge = `/huge.png#${"x".repeat(20_000_000)}`;
    const warnings: string[] = [];
    const out = rewrite(
      `<img src="${huge}"><img src="/ok.png">`,
      [
        { rawRef: huge, replacement: "never" },
        { rawRef: "/ok.png", replacement: "ok" },
      ],
      warnings,
    );
    expect(out === `<img src="${huge}"><img src="ok">`).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^1 resource reference\(s\) were not rewritten/);
  });

  it("rewrites a reference at the length cap and skips one past it", () => {
    const atCap = "/".padEnd(MAX_REF_CHARS, "a");
    const pastCap = "!".padEnd(MAX_REF_CHARS + 1, "b");
    const warnings: string[] = [];
    const out = rewrite(
      `${atCap} ${pastCap}`,
      [
        { rawRef: atCap, replacement: "R" },
        { rawRef: pastCap, replacement: "never" },
      ],
      warnings,
    );
    expect(out === `R ${pastCap}`).toBe(true);
    expect(warnings).toHaveLength(1);
  });

  it("skips references past the total cap in discovery order", () => {
    const fits = MAX_TOTAL_REF_CHARS / MAX_REF_CHARS;
    const refs = Array.from({ length: fits + 3 }, (_, i) =>
      `/${i}/`.padEnd(MAX_REF_CHARS, String.fromCharCode(0x100 + i)),
    );
    const warnings: string[] = [];
    const out = rewrite(
      refs.join(" "),
      refs.map((rawRef, i) => ({ rawRef, replacement: `R${i}` })),
      warnings,
    );
    const expected = refs.map((ref, i) => (i < fits ? `R${i}` : ref)).join(" ");
    expect(out === expected).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^3 resource reference\(s\)/);
  });

  it("stops at the match cap when references are suffixes of each other", () => {
    const longest = 1_000;
    const refs = Array.from({ length: longest - 3 }, (_, i) => ({
      rawRef: "a".repeat(i + 4),
      replacement: "s",
    }));
    const html = "a".repeat(5_000_000);
    const warnings: string[] = [];
    const started = performance.now();
    const out = rewrite(html, refs, warnings);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(out === html).toBe(true);
    expect(warnings).toEqual([expect.stringContaining(`stopped after ${MAX_HITS} matches`)]);
  });

  it("rewrites nested suffixes under the caps with the longest one", () => {
    const refs = Array.from({ length: 50 }, (_, i) => ({
      rawRef: "/a".repeat(i + 2),
      replacement: `<${i + 2}>`,
    }));
    const warnings: string[] = [];
    expect(rewrite(`${"/a".repeat(51)} ${"/a".repeat(7)}`, refs, warnings)).toBe("<51> <7>");
    expect(warnings).toEqual([]);
  });
});

describe("rewriteHtmlWithin", () => {
  it("leaves a reference that would pass maxChars at every place, and rewrites the rest", () => {
    const html = `"/big.png" "/big.png" "/ok.png"`;
    const refs = [
      { rawRef: "/big.png", replacement: "B".repeat(100) },
      { rawRef: "/ok.png", replacement: "ok" },
    ];
    expect(rewriteHtmlWithin(html, refs, 150, [])).toEqual({
      html: `"/big.png" "/big.png" "ok"`,
      rewritten: ["/ok.png"],
      overBudget: ["/big.png"],
    });
    expect(rewriteHtmlWithin(html, refs, 250, []).overBudget).toEqual([]);
  });

  it("does not rewrite a shorter reference inside one left out for size", () => {
    const refs = [
      { rawRef: "/img/a.png", replacement: "B".repeat(100) },
      { rawRef: "/a.png", replacement: "A" },
    ];
    expect(rewriteHtmlWithin(`"/img/a.png" "/a.png"`, refs, 50, []).html).toBe(`"/img/a.png" "A"`);
  });

  it("counts both quoted forms of a short reference against maxChars", () => {
    const refs = [{ rawRef: "a.b", replacement: "R".repeat(20) }];
    expect(rewriteHtmlWithin(`"a.b" 'a.b'`, refs, 40, [])).toEqual({
      html: `"a.b" 'a.b'`,
      rewritten: [],
      overBudget: ["a.b"],
    });
  });

  it("reports a reference the HTML does not hold in neither list, even past maxChars", () => {
    const html = `"/a.png" ${"x".repeat(100)}`;
    const refs = [
      { rawRef: "/a.png", replacement: "A".repeat(50) },
      { rawRef: "/absent.png", replacement: "B" },
    ];
    expect(rewriteHtmlWithin(html, refs, 50, [])).toEqual({
      html,
      rewritten: [],
      overBudget: ["/a.png"],
    });
  });

  it("leaves a reference past a cap out of `rewritten`", () => {
    const long = "/".padEnd(MAX_REF_CHARS + 1, "a");
    const refs = [
      { rawRef: long, replacement: "L" },
      { rawRef: "/ok.png", replacement: "ok" },
    ];
    const out = rewriteHtmlWithin(`"${long}" "/ok.png"`, refs, 1_000_000, []);
    expect(out.rewritten).toEqual(["/ok.png"]);
    expect(out.overBudget).toEqual([]);
  });
});
