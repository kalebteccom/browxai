import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pageArchive, defaultArchivePath, type ArchivePage } from "./archive.js";
import { assetFilename, MAX_EXPORT_RESOURCES } from "./archive-assets.js";

/** In-memory page stand-in. The discovery script returns whatever HTML +
 *  resources are programmed; per-URL fetch results are mapped by URL. The
 *  stub never spawns a browser — the surface area we own is routing,
 *  budgeting, dropping + writing; the real fetch path is a Playwright/Chromium
 *  concern. */
function fakePage(opts: {
  html: string;
  resources: Array<{ url: string; kind: string; rawRef: string }>;
  responses: Record<
    string,
    { ok: boolean; base64?: string; contentType?: string; bytes?: number; error?: string }
  >;
}): ArchivePage {
  return {
    async evaluate(expr: string): Promise<unknown> {
      // Discovery script begins with `(() =>` and references documentElement.
      // Fetch script begins with `(async () =>` and contains JSON-quoted URL.
      if (expr.includes("document.documentElement")) {
        return {
          html: opts.html,
          baseUri: "https://example.test/",
          resources: opts.resources,
        };
      }
      // Match fetched URL by scanning for the JSON-stringified literal.
      for (const url of Object.keys(opts.responses)) {
        if (expr.includes(JSON.stringify(url))) {
          return opts.responses[url]!;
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
  WS = mkdtempSync(join(tmpdir(), "browx-archive-"));
});
afterEach(() => {
  rmSync(WS, { recursive: true, force: true });
});

describe("assetFilename", () => {
  it("writes a URL extension with Windows-illegal characters under underscores", () => {
    const name = assetFilename("https://x.test/a/file.a:b*c", "image", "image/png");
    expect(name).toMatch(/^file-[0-9a-f]{8}\.a_b_c$/);
  });
});

describe("defaultArchivePath", () => {
  it("sanitises hostile sessionIds for filesystem use", () => {
    const p = defaultArchivePath("../bad/id", "directory");
    expect(p.startsWith("archives/")).toBe(true);
    expect(p.slice("archives/".length)).not.toMatch(/[/\\]/);
  });
});

describe("pageArchive — resource count", () => {
  it("fetches up to the cap, and counts and names the rest", async () => {
    const page = fakePage({
      html: "<html></html>",
      resources: Array.from({ length: MAX_EXPORT_RESOURCES + 3 }, (_, i) => ({
        url: `https://x.test/${i}`,
        kind: "image",
        rawRef: `/${i}`,
      })),
      responses: {},
    });
    let fetches = 0;
    const counted: ArchivePage = {
      evaluate(expr) {
        if (!expr.includes("document.documentElement")) fetches++;
        return page.evaluate(expr);
      },
    };
    const r = await pageArchive(counted, WS, "s1", { path: "archives/many" });
    expect(fetches).toBe(MAX_EXPORT_RESOURCES);
    expect(r.droppedCount).toBe(MAX_EXPORT_RESOURCES + 3);
    expect(r.warnings.some((w) => w.includes("the other 3 keep their original URLs"))).toBe(true);
  });
});

describe("pageArchive — directory mode", () => {
  it("writes index.html + assets/ sidecar and rewrites refs", async () => {
    const html = `<!doctype html><html><head><link rel="stylesheet" href="https://example.test/site.css"></head><body><img src="https://example.test/hero.png"></body></html>`;
    const page = fakePage({
      html,
      resources: [
        {
          url: "https://example.test/site.css",
          kind: "stylesheet",
          rawRef: "https://example.test/site.css",
        },
        {
          url: "https://example.test/hero.png",
          kind: "image",
          rawRef: "https://example.test/hero.png",
        },
      ],
      responses: {
        "https://example.test/site.css": {
          ok: true,
          base64: Buffer.from("body{}").toString("base64"),
          contentType: "text/css",
          bytes: 6,
        },
        "https://example.test/hero.png": {
          ok: true,
          base64: TINY_PNG_B64,
          contentType: "image/png",
          bytes: Buffer.from(TINY_PNG_B64, "base64").length,
        },
      },
    });

    const r = await pageArchive(page, WS, "s1", { path: "archive-1", format: "directory" });
    expect(r.ok).toBe(true);
    expect(r.format).toBe("directory");
    expect(r.resourceCount).toBe(2);
    expect(r.droppedCount).toBe(0);
    expect(r.path).toBe(join(WS, "archive-1"));

    const indexPath = join(r.path, "index.html");
    expect(existsSync(indexPath)).toBe(true);
    const written = readFileSync(indexPath, "utf8");
    // Original absolute refs are rewritten to relative sidecar paths.
    expect(written).not.toContain("https://example.test/site.css");
    expect(written).not.toContain("https://example.test/hero.png");
    expect(written).toContain("assets/styles/");
    expect(written).toContain("assets/images/");

    // sidecar files actually exist.
    const stylesDir = join(r.path, "assets", "styles");
    const imagesDir = join(r.path, "assets", "images");
    expect(readdirSync(stylesDir).length).toBe(1);
    expect(readdirSync(imagesDir).length).toBe(1);

    // warnings always carry the secrets-masking caveat.
    expect(r.warnings.some((w) => w.toLowerCase().includes("unmasked"))).toBe(true);
  });
});

describe("pageArchive — single-file mode", () => {
  it("inlines resources as data: URIs in one HTML file", async () => {
    const html = `<!doctype html><html><body><img src="https://example.test/hero.png"></body></html>`;
    const page = fakePage({
      html,
      resources: [
        {
          url: "https://example.test/hero.png",
          kind: "image",
          rawRef: "https://example.test/hero.png",
        },
      ],
      responses: {
        "https://example.test/hero.png": {
          ok: true,
          base64: TINY_PNG_B64,
          contentType: "image/png",
          bytes: Buffer.from(TINY_PNG_B64, "base64").length,
        },
      },
    });

    const r = await pageArchive(page, WS, "s1", { path: "archive.html", format: "single-file" });
    expect(r.ok).toBe(true);
    expect(r.format).toBe("single-file");
    expect(r.resourceCount).toBe(1);
    expect(r.path).toBe(join(WS, "archive.html"));

    const written = readFileSync(r.path, "utf8");
    expect(written).toContain("data:image/png;base64,");
    expect(written).not.toContain("https://example.test/hero.png");
  });
});

describe("pageArchive — workspace escape rejection", () => {
  it("rejects a `path` that escapes the workspace", async () => {
    const page = fakePage({ html: "", resources: [], responses: {} });
    await expect(pageArchive(page, WS, "s1", { path: "../escape" })).rejects.toThrow(
      /\$BROWX_WORKSPACE/,
    );
  });
});

describe("pageArchive — maxSize enforcement", () => {
  it("drops resources past the byte budget and reports the cap warning", async () => {
    // Tiny cap → first resource fits, second is dropped.
    const big = "A".repeat(1024); // ~1KB raw
    const b64 = Buffer.from(big).toString("base64");
    const page = fakePage({
      html: `<html><body><img src="https://a.test/1.png"><img src="https://a.test/2.png"></body></html>`,
      resources: [
        { url: "https://a.test/1.png", kind: "image", rawRef: "https://a.test/1.png" },
        { url: "https://a.test/2.png", kind: "image", rawRef: "https://a.test/2.png" },
      ],
      responses: {
        "https://a.test/1.png": { ok: true, base64: b64, contentType: "image/png", bytes: 1024 },
        "https://a.test/2.png": { ok: true, base64: b64, contentType: "image/png", bytes: 1024 },
      },
    });

    // 1.5 KB cap, in MB: 0.0015
    const r = await pageArchive(page, WS, "s1", {
      path: "small",
      format: "directory",
      maxSizeMb: 0.0015,
    });
    expect(r.resourceCount).toBe(1);
    expect(r.droppedCount).toBe(1);
    expect(r.warnings.some((w) => w.includes("maxSizeMb"))).toBe(true);
  });

  it("measures each resource from its base64, so a page reporting bytes: 0 cannot pass the budget", async () => {
    // The fetch script runs in the page's main world; a page that replaces
    // fetch or btoa decides the reported `bytes`.
    const b64 = Buffer.from("A".repeat(1024)).toString("base64");
    const urls = ["https://a.test/1.png", "https://a.test/2.png", "https://a.test/3.png"];
    const page = fakePage({
      html: `<html><body>${urls.map((u) => `<img src="${u}">`).join("")}</body></html>`,
      resources: urls.map((url) => ({ url, kind: "image", rawRef: url })),
      responses: Object.fromEntries(
        urls.map((u, i) => [
          u,
          { ok: true, base64: b64, contentType: "image/png", bytes: i === 2 ? -1e9 : 0 },
        ]),
      ),
    });
    const r = await pageArchive(page, WS, "s1", {
      path: "lying",
      format: "directory",
      maxSizeMb: 0.0015,
    });
    expect(r.resourceCount).toBe(1);
    expect(r.droppedCount).toBe(2);
  });

  it("drops a successful fetch result that carries no base64 string", async () => {
    const page = fakePage({
      html: `<html><body><img src="https://a.test/1.png"></body></html>`,
      resources: [{ url: "https://a.test/1.png", kind: "image", rawRef: "https://a.test/1.png" }],
      responses: { "https://a.test/1.png": { ok: true, contentType: "image/png", bytes: 4 } },
    });
    const r = await pageArchive(page, WS, "s1", { path: "nob64", format: "directory" });
    expect(r.resourceCount).toBe(0);
    expect(r.droppedCount).toBe(1);
  });

  it("keeps a single-file archive inside maxSizeMb when the page reports a huge contentType", async () => {
    // The page decides `contentType`, which lands in each data: URL.
    const b64 = Buffer.from("A".repeat(512)).toString("base64");
    const urls = ["https://a.test/1.png", "https://a.test/2.png"];
    const page = fakePage({
      html: `<html><body>${urls.map((u) => `<img src="${u}">`).join("")}</body></html>`,
      resources: urls.map((url) => ({ url, kind: "image", rawRef: url })),
      responses: Object.fromEntries(
        urls.map((u) => [
          u,
          { ok: true, base64: b64, contentType: `image/${"x".repeat(2_000_000)}` },
        ]),
      ),
    });
    const r = await pageArchive(page, WS, "s1", {
      path: "ct.html",
      format: "single-file",
      maxSizeMb: 0.5,
    });
    expect(r.resourceCount).toBe(2);
    expect(r.sizeBytes).toBeLessThan(0.5 * 1024 * 1024);
  });

  it("counts the inlined data: URL toward maxSizeMb in single-file mode", async () => {
    const b64 = Buffer.from("A".repeat(600)).toString("base64"); // 800 chars, 600 bytes
    const urls = ["https://a.test/1.png", "https://a.test/2.png"];
    const page = fakePage({
      html: `<html><body>${urls.map((u) => `<img src="${u}">`).join("")}</body></html>`,
      resources: urls.map((url) => ({ url, kind: "image", rawRef: url })),
      responses: Object.fromEntries(
        urls.map((u) => [u, { ok: true, base64: b64, contentType: "image/png" }]),
      ),
    });
    // 1,300 bytes fits both decoded bodies (1,200) but not both data: URLs.
    const r = await pageArchive(page, WS, "s1", {
      path: "inline.html",
      format: "single-file",
      maxSizeMb: 1300 / 1024 / 1024,
    });
    expect(r.resourceCount).toBe(1);
  });

  it("keeps a single-file archive inside maxSizeMb when one resource is referenced 5,000 times", async () => {
    const b64 = Buffer.from("A".repeat(3000)).toString("base64"); // 4,000 chars
    const url = "https://a.test/1.png";
    const page = fakePage({
      html: `<html><body>${`<img src="${url}">`.repeat(5000)}</body></html>`,
      resources: [{ url, kind: "image", rawRef: url }],
      responses: { [url]: { ok: true, base64: b64, contentType: "image/png" } },
    });
    const r = await pageArchive(page, WS, "s1", {
      path: "repeat.html",
      format: "single-file",
      maxSizeMb: 1,
    });
    // Counted once the resource fits; inlined 5,000 times it would be 20 MB.
    expect(r.sizeBytes).toBeLessThanOrEqual(1024 * 1024);
    expect(r.resourceCount).toBe(0);
    expect(r.droppedCount).toBe(1);
    expect(r.warnings.some((w) => w.includes("left as remote references"))).toBe(true);
  });

  it("drops a single-file resource whose base64 is not base64 text", async () => {
    const page = fakePage({
      html: `<html><body><img src="https://a.test/1.png"></body></html>`,
      resources: [{ url: "https://a.test/1.png", kind: "image", rawRef: "https://a.test/1.png" }],
      responses: {
        "https://a.test/1.png": {
          ok: true,
          base64: '"><script>x</script>',
          contentType: "image/png",
        },
      },
    });
    const r = await pageArchive(page, WS, "s1", { path: "bad.html", format: "single-file" });
    expect(r.resourceCount).toBe(0);
    expect(r.droppedCount).toBe(1);
  });

  it("rejects a non-positive or absurd maxSizeMb up-front", async () => {
    const page = fakePage({ html: "", resources: [], responses: {} });
    await expect(pageArchive(page, WS, "s1", { path: "x", maxSizeMb: 0 })).rejects.toThrow(
      /maxSizeMb/,
    );
    await expect(pageArchive(page, WS, "s1", { path: "x", maxSizeMb: 100_000 })).rejects.toThrow(
      /maxSizeMb/,
    );
  });
});

describe("pageArchive — fetch-failure tolerance", () => {
  it("tolerates fetch failures and counts them under droppedCount", async () => {
    const page = fakePage({
      html: `<html><body><img src="https://ok.test/a.png"><img src="https://blocked.test/b.png"></body></html>`,
      resources: [
        { url: "https://ok.test/a.png", kind: "image", rawRef: "https://ok.test/a.png" },
        { url: "https://blocked.test/b.png", kind: "image", rawRef: "https://blocked.test/b.png" },
      ],
      responses: {
        "https://ok.test/a.png": {
          ok: true,
          base64: TINY_PNG_B64,
          contentType: "image/png",
          bytes: 70,
        },
        "https://blocked.test/b.png": {
          ok: false,
          error:
            "Refused to connect because it violates the document's Content Security Policy connect-src directive",
        },
      },
    });
    const r = await pageArchive(page, WS, "s1", { path: "mixed", format: "directory" });
    expect(r.resourceCount).toBe(1);
    expect(r.droppedCount).toBe(1);
    expect(r.warnings.some((w) => w.toLowerCase().includes("content-security-policy"))).toBe(true);
  });

  it("handles a page-side exception during fetch as a drop, not a crash", async () => {
    const page: ArchivePage = {
      async evaluate(expr: string): Promise<unknown> {
        if (expr.includes("document.documentElement")) {
          return {
            html: `<html><body><img src="https://x.test/a.png"></body></html>`,
            baseUri: "https://x.test/",
            resources: [
              { url: "https://x.test/a.png", kind: "image", rawRef: "https://x.test/a.png" },
            ],
          };
        }
        throw new Error("simulated page crash mid-fetch");
      },
    };
    const r = await pageArchive(page, WS, "s1", { path: "crash", format: "directory" });
    expect(r.resourceCount).toBe(0);
    expect(r.droppedCount).toBe(1);
  });
});

describe("pageArchive with a reference over the rewrite cap", () => {
  it.each(["directory", "single-file"] as const)("warns in %s mode", async (format) => {
    const ref = `https://example.test/a.png#${"x".repeat(10_000)}`;
    const page = fakePage({
      html: `<img src="${ref}">`,
      resources: [{ url: ref, kind: "image", rawRef: ref }],
      responses: { [ref]: { ok: true, base64: TINY_PNG_B64, contentType: "image/png", bytes: 68 } },
    });
    const r = await pageArchive(page, WS, "s1", { path: "capped.html", format });
    expect(r.warnings).toContainEqual(expect.stringContaining("were not rewritten"));
    const file = format === "directory" ? join(r.path, "index.html") : r.path;
    expect(readFileSync(file, "utf8")).toContain(ref);
    // Directory mode saved the file. Single-file mode left it out.
    const saved = format === "directory" ? 1 : 0;
    expect([r.resourceCount, r.droppedCount]).toEqual([saved, 1 - saved]);
  });

  it("does not blame maxSizeMb for a resource the HTML does not reference", async () => {
    const url = "https://example.test/bg.png";
    const page = fakePage({
      html: `<p>${"x".repeat(5_000)}</p>`,
      resources: [{ url, kind: "image", rawRef: url }],
      responses: { [url]: { ok: true, base64: TINY_PNG_B64, contentType: "image/png" } },
    });
    const r = await pageArchive(page, WS, "s1", {
      path: "absent.html",
      format: "single-file",
      maxSizeMb: 1000 / 1024 / 1024,
    });
    expect([r.resourceCount, r.droppedCount]).toEqual([0, 1]);
    expect(r.warnings.some((w) => w.includes("left as remote references"))).toBe(false);
    expect(r.warnings).toContainEqual(expect.stringContaining("fetched but not inlined"));
  });
});
