// Files that style sheets name, in both export tools and both formats.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pageArchive } from "./archive.js";
import { elementExport } from "./element-export.js";

let WS: string;
beforeEach(() => {
  WS = mkdtempSync(join(tmpdir(), "browx-archive-css-"));
});
afterEach(() => {
  rmSync(WS, { recursive: true, force: true });
});

const HOST = "https://x.test";
const PIXEL = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
const SITE_CSS =
  `@import "more/extra.css";.a{background:url(../img/a.png)}` +
  `.b{background:url("../img/b.png")}.c{background:url(${PIXEL})}`;
const FILES: Record<string, { body: string; type: string }> = {
  [`${HOST}/css/site.css`]: { body: SITE_CSS, type: "text/css" },
  [`${HOST}/css/more/extra.css`]: {
    body: `@font-face{src:url('../../fonts/f.woff2')}`,
    type: "text/css",
  },
  [`${HOST}/img/a.png`]: { body: "AAAA", type: "image/png" },
  [`${HOST}/img/b.png`]: { body: "BBBB", type: "image/png" },
  [`${HOST}/img/inline.png`]: { body: "IIII", type: "image/png" },
  [`${HOST}/fonts/f.woff2`]: { body: "FFFF", type: "font/woff2" },
};
const fetchAnswer = (expr: string): unknown => {
  const url = Object.keys(FILES).find((u) => expr.includes(JSON.stringify(u)));
  if (!url) return { ok: false, error: "no mock response" };
  const file = FILES[url]!;
  return { ok: true, base64: Buffer.from(file.body).toString("base64"), contentType: file.type };
};
const sheet = {
  url: `${HOST}/css/site.css`,
  kind: "stylesheet" as const,
  rawRef: "css/site.css",
};
const HTML = `<link rel="stylesheet" href="css/site.css"><style>p{background:url(img/inline.png)}</style>`;

const archivePage = {
  async evaluate(expr: string): Promise<unknown> {
    if (!expr.includes("document.documentElement")) return fetchAnswer(expr);
    return { html: HTML, baseUri: `${HOST}/`, resources: [sheet] };
  },
};

const fromDataUrl = (text: string): string =>
  Buffer.from(/data:text\/css;base64,([A-Za-z0-9+/=]+)/.exec(text)![1]!, "base64").toString();
const b64 = (body: string): string => Buffer.from(body).toString("base64");
const one = (dir: string): string => readdirSync(dir)[0]!;

describe("page_archive style sheet files", () => {
  it("saves them and points each sheet at them", async () => {
    const r = await pageArchive(archivePage, WS, "s", { path: "dir" });
    expect(r).toMatchObject({ resourceCount: 6, droppedCount: 0 });
    const assets = join(r.path, "assets");
    const styles = readdirSync(join(assets, "styles"));
    const read = (stem: string): string =>
      readFileSync(
        join(
          assets,
          "styles",
          styles.find((n) => n.startsWith(stem))!,
        ),
        "utf8",
      );
    expect(read("site-")).toMatch(
      /^@import "\.\.\/styles\/extra-\w+\.css";\.a\{background:url\(\.\.\/images\/a-\w+\.png\)\}\.b\{background:url\("\.\.\/images\/b-\w+\.png"\)\}/,
    );
    expect(read("site-")).toContain(`url(${PIXEL})`);
    expect(read("extra-")).toContain(`url('../fonts/${one(join(assets, "fonts"))}')`);
    const index = readFileSync(join(r.path, "index.html"), "utf8");
    expect(index).toMatch(/href="assets\/styles\/site-\w+\.css"/);
    expect(index).toMatch(/url\(assets\/images\/inline-\w+\.png\)/);
  });

  it("inlines them in one file", async () => {
    const r = await pageArchive(archivePage, WS, "s", { path: "a.html", format: "single-file" });
    expect(r).toMatchObject({ resourceCount: 6, droppedCount: 0 });
    const html = readFileSync(r.path, "utf8");
    expect(html).toContain(`url(data:image/png;base64,${b64("IIII")})`);
    const site = fromDataUrl(html);
    expect(site).toContain(`url(data:image/png;base64,${b64("AAAA")})`);
    expect(site).toContain(`url("data:image/png;base64,${b64("BBBB")}")`);
    expect(site).toContain(`url(${PIXEL})`);
    expect(fromDataUrl(site)).toContain(`url('data:font/woff2;base64,${b64("FFFF")}')`);
  });
});

describe("element_export style sheet files", () => {
  const locator = {
    count: async () => 1,
    evaluate: async <T>() =>
      ({
        html: `<div></div>`,
        css: "",
        sheets: [{ css: SITE_CSS, baseUrl: `${HOST}/css/site.css` }],
        baseUri: `${HOST}/`,
        unreadableStylesheets: 0,
        resources: [],
      }) as T,
  };
  const page = { evaluate: async (expr: string) => fetchAnswer(expr) };

  it("saves them and points element.html at them", async () => {
    const r = await elementExport(page, locator, WS, "s", { ref: "e1", intoDir: "el" });
    expect(r).toMatchObject({ resourceCount: 4, droppedCount: 0 });
    const html = readFileSync(join(r.path, "element.html"), "utf8");
    expect(html).toMatch(/@import "assets\/styles\/extra-\w+\.css"/);
    expect(html).toMatch(/url\(assets\/images\/a-\w+\.png\)/);
    expect(html).toMatch(/url\("assets\/images\/b-\w+\.png"\)/);
  });

  it("inlines them in one file", async () => {
    const r = await elementExport(page, locator, WS, "s", {
      ref: "e1",
      intoDir: "el.html",
      format: "single-file",
    });
    expect(r).toMatchObject({ resourceCount: 4, droppedCount: 0 });
    const html = readFileSync(r.path, "utf8");
    expect(html).toContain(`url(data:image/png;base64,${b64("AAAA")})`);
    expect(fromDataUrl(html)).toContain(`url('data:font/woff2;base64,${b64("FFFF")}')`);
  });
});
