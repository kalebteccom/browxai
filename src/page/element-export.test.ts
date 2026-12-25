/// <reference lib="dom" />
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  elementExport,
  defaultElementExportPath,
  type ElementExportLocator,
  type ElementExportPage,
} from "./element-export.js";

/** In-memory stand-ins for the Playwright Locator + Page surfaces. The
 *  locator's `evaluate` always returns the configured subtree discovery
 *  result; the page's `evaluate` matches fetch requests by URL substring. */
function fakeLocator(opts: {
  count?: number;
  html: string;
  css: string;
  resources: Array<{ url: string; kind: string; rawRef: string }>;
  unreadableStylesheets?: number;
}): ElementExportLocator {
  return {
    async count(): Promise<number> {
      return opts.count ?? 1;
    },
    async evaluate<T>(_fn: (element: Element) => T | Promise<T>): Promise<T> {
      return {
        html: opts.html,
        css: opts.css,
        unreadableStylesheets: opts.unreadableStylesheets ?? 0,
        resources: opts.resources,
      } as unknown as T;
    },
  };
}

function fakePage(
  responses: Record<
    string,
    { ok: boolean; base64?: string; contentType?: string; bytes?: number; error?: string }
  >,
): ElementExportPage {
  return {
    async evaluate(expr: string): Promise<unknown> {
      for (const url of Object.keys(responses)) {
        if (expr.includes(JSON.stringify(url))) {
          return responses[url]!;
        }
      }
      return { ok: false, error: "no mock response" };
    },
  };
}

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgAAIAAAUAAarVyFEAAAAASUVORK5CYII=";

let WS: string;
beforeEach(() => {
  WS = mkdtempSync(join(tmpdir(), "browx-elexport-"));
});
afterEach(() => {
  rmSync(WS, { recursive: true, force: true });
});

describe("defaultElementExportPath", () => {
  it("sanitises hostile sessionIds + refs", () => {
    const p = defaultElementExportPath("../bad/id", "../e", "directory");
    expect(p.startsWith("elements/")).toBe(true);
    expect(p.slice("elements/".length)).not.toMatch(/[\\/]/);
  });
});

describe("elementExport — directory mode", () => {
  it("writes element.html + assets/ sidecar and rewrites refs", async () => {
    const html = `<div class="card"><img src="https://example.test/hero.png"><span>hello</span></div>`;
    const css = `.card { color: red; }`;
    const locator = fakeLocator({
      html,
      css,
      resources: [
        {
          url: "https://example.test/hero.png",
          kind: "image",
          rawRef: "https://example.test/hero.png",
        },
      ],
    });
    const page = fakePage({
      "https://example.test/hero.png": {
        ok: true,
        base64: TINY_PNG_B64,
        contentType: "image/png",
        bytes: Buffer.from(TINY_PNG_B64, "base64").length,
      },
    });

    const r = await elementExport(page, locator, WS, "s1", {
      ref: "e1",
      intoDir: "el-1",
      format: "directory",
    });
    expect(r.ok).toBe(true);
    expect(r.format).toBe("directory");
    expect(r.ref).toBe("e1");
    expect(r.resourceCount).toBe(1);
    expect(r.droppedCount).toBe(0);
    expect(r.path).toBe(join(WS, "el-1"));

    const indexPath = join(r.path, "element.html");
    expect(existsSync(indexPath)).toBe(true);
    const written = readFileSync(indexPath, "utf8");
    expect(written).toContain(".card { color: red; }");
    expect(written).toContain("hello");
    expect(written).not.toContain("https://example.test/hero.png");
    expect(written).toContain("assets/images/");

    const imagesDir = join(r.path, "assets", "images");
    expect(readdirSync(imagesDir).length).toBe(1);

    expect(r.warnings.some((w) => w.toLowerCase().includes("unmasked"))).toBe(true);
  });
});

describe("elementExport — single-file mode", () => {
  it("inlines resources as data: URIs in one HTML file", async () => {
    const html = `<div><img src="https://example.test/hero.png"></div>`;
    const locator = fakeLocator({
      html,
      css: "",
      resources: [
        {
          url: "https://example.test/hero.png",
          kind: "image",
          rawRef: "https://example.test/hero.png",
        },
      ],
    });
    const page = fakePage({
      "https://example.test/hero.png": {
        ok: true,
        base64: TINY_PNG_B64,
        contentType: "image/png",
        bytes: Buffer.from(TINY_PNG_B64, "base64").length,
      },
    });

    const r = await elementExport(page, locator, WS, "s1", {
      ref: "e1",
      intoDir: "el.html",
      format: "single-file",
    });
    expect(r.ok).toBe(true);
    expect(r.format).toBe("single-file");
    expect(r.resourceCount).toBe(1);
    expect(r.path).toBe(join(WS, "el.html"));

    const written = readFileSync(r.path, "utf8");
    expect(written).toContain("data:image/png;base64,");
    expect(written).not.toContain("https://example.test/hero.png");
  });

  it("keeps a single-file export inside maxSizeMb when one resource is referenced 5,000 times", async () => {
    const url = "https://example.test/r.png";
    const b64 = Buffer.from("B".repeat(3000)).toString("base64");
    const locator = fakeLocator({
      html: `<div>${`<img src="${url}">`.repeat(5000)}</div>`,
      css: "",
      resources: [{ url, kind: "image", rawRef: url }],
    });
    const page = fakePage({ [url]: { ok: true, base64: b64, contentType: "image/png" } });
    const r = await elementExport(page, locator, WS, "s1", {
      ref: "e1",
      intoDir: "rep.html",
      format: "single-file",
      maxSizeMb: 1,
    });
    expect(r.sizeBytes).toBeLessThanOrEqual(1024 * 1024);
    expect(r.droppedCount).toBe(1);
  });

  it("sanitizes the page's contentType and drops a base64 that is not base64 text", async () => {
    const urls = ["https://example.test/a.png", "https://example.test/b.png"];
    const locator = fakeLocator({
      html: `<div>${urls.map((u) => `<img src="${u}">`).join("")}</div>`,
      css: "",
      resources: urls.map((url) => ({ url, kind: "image", rawRef: url })),
    });
    const page = fakePage({
      [urls[0]!]: { ok: true, base64: TINY_PNG_B64, contentType: `image/${"x".repeat(100_000)}` },
      [urls[1]!]: { ok: true, base64: '"><script>x</script>', contentType: "image/png" },
    });
    const r = await elementExport(page, locator, WS, "s1", {
      ref: "e1",
      intoDir: "el2.html",
      format: "single-file",
    });
    expect(r.resourceCount).toBe(1);
    expect(r.droppedCount).toBe(1);
    const written = readFileSync(r.path, "utf8");
    expect(written).not.toContain("xxxxxxxx");
    expect(written).not.toContain("<script>x");
  });
});

describe("elementExport — workspace escape rejection", () => {
  it("rejects an intoDir that escapes the workspace", async () => {
    const locator = fakeLocator({ html: "", css: "", resources: [] });
    const page = fakePage({});
    await expect(
      elementExport(page, locator, WS, "s1", { ref: "e1", intoDir: "../escape" }),
    ).rejects.toThrow(/\$BROWX_WORKSPACE/);
  });
});

describe("elementExport — ref-not-found", () => {
  it("surfaces a count() failure as a structured error", async () => {
    const locator: ElementExportLocator = {
      async count() {
        throw new Error("locator dead");
      },
      async evaluate<T>(): Promise<T> {
        return {} as T;
      },
    };
    const page = fakePage({});
    await expect(
      elementExport(page, locator, WS, "s1", { ref: "ex", intoDir: "boom" }),
    ).rejects.toThrow(/did not resolve|locator dead/);
  });
});

describe("elementExport — maxSize enforcement", () => {
  it("drops resources past the byte budget and reports the cap warning", async () => {
    const big = "A".repeat(1024);
    const b64 = Buffer.from(big).toString("base64");
    const locator = fakeLocator({
      html: `<div><img src="https://a.test/1.png"><img src="https://a.test/2.png"></div>`,
      css: "",
      resources: [
        { url: "https://a.test/1.png", kind: "image", rawRef: "https://a.test/1.png" },
        { url: "https://a.test/2.png", kind: "image", rawRef: "https://a.test/2.png" },
      ],
    });
    const page = fakePage({
      "https://a.test/1.png": { ok: true, base64: b64, contentType: "image/png", bytes: 1024 },
      "https://a.test/2.png": { ok: true, base64: b64, contentType: "image/png", bytes: 1024 },
    });

    const r = await elementExport(page, locator, WS, "s1", {
      ref: "e1",
      intoDir: "small",
      format: "directory",
      maxSizeMb: 0.0015,
    });
    expect(r.resourceCount).toBe(1);
    expect(r.droppedCount).toBe(1);
    expect(r.warnings.some((w) => w.includes("maxSizeMb"))).toBe(true);
  });

  it("rejects a non-positive or absurd maxSizeMb up-front", async () => {
    const locator = fakeLocator({ html: "", css: "", resources: [] });
    const page = fakePage({});
    await expect(
      elementExport(page, locator, WS, "s1", { ref: "e1", intoDir: "x", maxSizeMb: 0 }),
    ).rejects.toThrow(/maxSizeMb/);
    await expect(
      elementExport(page, locator, WS, "s1", { ref: "e1", intoDir: "x", maxSizeMb: 100_000 }),
    ).rejects.toThrow(/maxSizeMb/);
  });
});

describe("elementExport — secrets-masking caveat always present", () => {
  it("surfaces the cross-origin stylesheet gap as a warning when detected", async () => {
    const locator = fakeLocator({
      html: "<div/>",
      css: "",
      resources: [],
      unreadableStylesheets: 2,
    });
    const page = fakePage({});
    const r = await elementExport(page, locator, WS, "s1", { ref: "e1", intoDir: "warn" });
    expect(r.warnings.some((w) => w.toLowerCase().includes("cross-origin"))).toBe(true);
  });
});

describe("elementExport with a reference over the rewrite cap", () => {
  it.each(["directory", "single-file"] as const)("warns in %s mode", async (format) => {
    const ref = `https://example.test/a.png#${"x".repeat(10_000)}`;
    const locator = fakeLocator({
      html: `<img src="${ref}">`,
      css: "",
      resources: [{ url: ref, kind: "image", rawRef: ref }],
    });
    const page = fakePage({
      [ref]: { ok: true, base64: TINY_PNG_B64, contentType: "image/png", bytes: 68 },
    });
    const r = await elementExport(page, locator, WS, "s1", {
      ref: "e1",
      intoDir: "capped.html",
      format,
    });
    expect(r.warnings).toContainEqual(expect.stringContaining("were not rewritten"));
    const file = format === "directory" ? join(r.path, "element.html") : r.path;
    expect(readFileSync(file, "utf8")).toContain(ref);
  });
});

describe("elementExport: pre-buffer size caps & single-file ceiling", () => {
  it("counts page-side tooLarge oversize rejections without buffering body bytes", async () => {
    const url = "https://cdn.test/120mb.bin";
    const locator = fakeLocator({
      html: `<img src="${url}">`,
      css: "",
      resources: [{ url, kind: "image", rawRef: url }],
    });
    const page: ElementExportPage = {
      async evaluate(): Promise<unknown> {
        return {
          ok: false,
          tooLarge: true,
          bytes: 120 * 1024 * 1024,
          error: "resource exceeded size cap",
        };
      },
    };
    const r = await elementExport(page, locator, WS, "s1", {
      ref: "e1",
      intoDir: "oversize",
      format: "directory",
    });
    expect(r.resourceCount).toBe(0);
    expect(r.droppedCount).toBe(1);
    expect(r.warnings.some((w) => w.includes("per-resource 50 MB cap"))).toBe(true);
  });

  it("rejects single-file maxSizeMb above 400 MB", async () => {
    const locator = fakeLocator({ html: "<div/>", css: "", resources: [] });
    const page = fakePage({});
    await expect(
      elementExport(page, locator, WS, "s1", {
        ref: "e1",
        intoDir: "huge.html",
        format: "single-file",
        maxSizeMb: 401,
      }),
    ).rejects.toThrow(/single-file/);
  });
});
