/// <reference lib="dom" />
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  DOM_EXPORT_MAX_BYTES,
  domExport,
  defaultDomExportPath,
  type DomExportPage,
} from "./dom-export.js";

interface PageWalkResult {
  html?: string;
  nodes?: Array<Record<string, unknown>>;
  oversizeBytes?: number;
  nodeCount: number;
  shadowRootCount: number;
  hasCustomElements: boolean;
}

function fakePage(result: PageWalkResult, capture?: { args?: unknown }): DomExportPage {
  return {
    async evaluate<T, Arg>(_fn: (arg: Arg) => T | Promise<T>, a?: Arg): Promise<T> {
      if (capture) capture.args = a;
      return result as unknown as T;
    },
  };
}

let WS: string;
beforeEach(() => {
  WS = mkdtempSync(join(tmpdir(), "browx-domexp-"));
});
afterEach(() => {
  rmSync(WS, { recursive: true, force: true });
});

describe("defaultDomExportPath", () => {
  it("sanitises hostile sessionIds", () => {
    const p = defaultDomExportPath("../bad/id", "html");
    expect(p.startsWith("dom-dumps/")).toBe(true);
    expect(p.slice("dom-dumps/".length)).not.toMatch(/[\\/]/);
  });
});

describe("domExport — html mode", () => {
  it("writes documentElement.outerHTML to a workspace-rooted file", async () => {
    const page = fakePage({
      html: "<html><body>hello</body></html>",
      nodeCount: 3,
      shadowRootCount: 0,
      hasCustomElements: false,
    });
    const r = await domExport(page, WS, "s1", { path: "dump.html", format: "html" });
    expect(r.ok).toBe(true);
    expect(r.format).toBe("html");
    expect(r.path).toBe(join(WS, "dump.html"));
    expect(r.nodeCount).toBe(3);
    expect(r.shadowRootCount).toBe(0);
    expect(readFileSync(r.path, "utf8")).toContain("hello");
    expect(r.warnings.some((w) => w.toLowerCase().includes("unmasked"))).toBe(true);
  });

  it("surfaces the outerHTML-loses-shadow-DOM gap when shadow content is requested", async () => {
    const page = fakePage({
      html: "<html><body><my-widget></my-widget></body></html>",
      nodeCount: 4,
      shadowRootCount: 0,
      hasCustomElements: true,
    });
    const r = await domExport(page, WS, "s1", {
      path: "shadowed.html",
      format: "html",
      includeShadow: true,
    });
    expect(r.warnings.some((w) => w.toLowerCase().includes("shadow-dom"))).toBe(true);
    expect(r.warnings.some((w) => w.toLowerCase().includes("closed shadow roots"))).toBe(true);
  });
});

describe("domExport — jsonl mode", () => {
  it("writes one JSON object per line with tag/attrs/depth", async () => {
    const page = fakePage({
      nodes: [
        { tag: "html", attrs: {}, depth: 0 },
        { tag: "body", attrs: {}, depth: 1 },
        { tag: "button", attrs: { id: "go" }, depth: 2, role: "button", text: "Go" },
      ],
      nodeCount: 3,
      shadowRootCount: 0,
      hasCustomElements: false,
    });
    const r = await domExport(page, WS, "s1", { path: "tree.jsonl", format: "jsonl" });
    expect(r.format).toBe("jsonl");
    expect(r.nodeCount).toBe(3);

    const body = readFileSync(r.path, "utf8");
    const lines = body.trim().split("\n");
    expect(lines.length).toBe(3);
    const parsed = lines.map((l) => JSON.parse(l));
    expect(parsed[0].tag).toBe("html");
    expect(parsed[2].role).toBe("button");
    expect(parsed[2].text).toBe("Go");
    expect(parsed[2].attrs.id).toBe("go");
  });

  it("threads includeShadow through to the page-side walker arg", async () => {
    const captured: { args?: unknown } = {};
    const page = fakePage(
      { nodes: [], nodeCount: 0, shadowRootCount: 0, hasCustomElements: false },
      captured,
    );
    await domExport(page, WS, "s1", { path: "skip.jsonl", format: "jsonl", includeShadow: false });
    expect((captured.args as { includeShadow: boolean }).includeShadow).toBe(false);
  });

  it("defaults includeShadow:true", async () => {
    const captured: { args?: unknown } = {};
    const page = fakePage(
      { nodes: [], nodeCount: 0, shadowRootCount: 0, hasCustomElements: false },
      captured,
    );
    await domExport(page, WS, "s1", { path: "def.jsonl", format: "jsonl" });
    expect((captured.args as { includeShadow: boolean }).includeShadow).toBe(true);
  });
});

describe("domExport — workspace escape rejection", () => {
  it("rejects a path that escapes the workspace", async () => {
    const page = fakePage({ html: "", nodeCount: 0, shadowRootCount: 0, hasCustomElements: false });
    await expect(domExport(page, WS, "s1", { path: "../escape.html" })).rejects.toThrow(
      /\$BROWX_WORKSPACE/,
    );
  });
});

describe("domExport - host-side size caps", () => {
  it("exports a generous 16 MiB default cap", () => {
    expect(DOM_EXPORT_MAX_BYTES).toBe(16 * 1024 * 1024);
  });

  it("rejects html output over the cap without writing a file", async () => {
    const page = fakePage({
      html: "x".repeat(129),
      nodeCount: 1,
      shadowRootCount: 0,
      hasCustomElements: false,
    });
    const outPath = join(WS, "too-big.html");
    await expect(
      domExport(page, WS, "s1", { path: "too-big.html", format: "html" }, 128),
    ).rejects.toThrow(/exceeds the 128-byte host limit.*element_export/);
    expect(existsSync(outPath)).toBe(false);
  });

  it("rejects jsonl output over the cap without writing a file", async () => {
    const page = fakePage({
      nodes: [
        { tag: "div", attrs: { data: "a".repeat(80) }, depth: 0 },
        { tag: "div", attrs: { data: "b".repeat(80) }, depth: 0 },
      ],
      nodeCount: 2,
      shadowRootCount: 0,
      hasCustomElements: false,
    });
    const outPath = join(WS, "too-big.jsonl");
    await expect(
      domExport(page, WS, "s1", { path: "too-big.jsonl", format: "jsonl" }, 128),
    ).rejects.toThrow(/exceeds the 128-byte host limit/);
    expect(existsSync(outPath)).toBe(false);
  });

  it("rejects when the page walker aborts early with oversizeBytes", async () => {
    const page = fakePage({
      oversizeBytes: DOM_EXPORT_MAX_BYTES + 10,
      nodeCount: 50_000,
      shadowRootCount: 0,
      hasCustomElements: false,
    });
    const outPath = join(WS, "page-aborted.html");
    await expect(
      domExport(page, WS, "s1", { path: "page-aborted.html", format: "html" }),
    ).rejects.toThrow(/exceeds the \d+-byte host limit/);
    expect(existsSync(outPath)).toBe(false);
  });

  it("accepts html output right at the byte limit", async () => {
    const page = fakePage({
      html: "x".repeat(128),
      nodeCount: 1,
      shadowRootCount: 0,
      hasCustomElements: false,
    });
    const r = await domExport(page, WS, "s1", { path: "exact.html", format: "html" }, 128);
    expect(r.ok).toBe(true);
    expect(r.sizeBytes).toBe(128);
  });
});
