import { EventEmitter } from "node:events";
import type { CDPSession } from "playwright-core";
import { describe, it, expect, vi } from "vitest";
import { DeadlineError } from "../util/deadline.js";
import {
  COVERAGE_ANSWER_MS,
  CoverageTrackerState,
  MAX_COVERAGE_ENTRIES,
  MAX_COVERAGE_URL_CHARS,
  MAX_CSS_HEADERS,
  parseJsCoverage,
  parseCssCoverage,
} from "./coverage.js";

describe("parseJsCoverage", () => {
  it("treats a count:1 function's nested 0-count blocks as dead", () => {
    // V8 shape: a function ran (count:1 root), with a sub-block that didn't
    // (count:0). Block-coverage semantics — the dead block is dead bytes.
    const r = parseJsCoverage([
      {
        url: "https://example/a.js",
        functions: [
          {
            isBlockCoverage: true,
            ranges: [
              { startOffset: 0, endOffset: 100, count: 1 },
              { startOffset: 50, endOffset: 80, count: 0 },
            ],
          },
        ],
      },
    ]);
    expect(r).toHaveLength(1);
    expect(r[0]!.url).toBe("https://example/a.js");
    expect(r[0]!.totalBytes).toBe(100);
    expect(r[0]!.usedBytes).toBe(70);
    expect(r[0]!.usagePercent).toBe(70);
    expect(r[0]!.deadRanges).toEqual([{ start: 50, end: 80 }]);
  });

  it("treats a count:0 function root as fully dead", () => {
    // V8 shape: wrapper script ran (count:1 over the whole file), and one
    // declared but never-called function. The dead function is dead bytes.
    const r = parseJsCoverage([
      {
        url: "https://example/b.js",
        functions: [
          // Outer anonymous wrapper — V8's synthetic top-level script
          // execution context. Tells us nothing about which bytes ran.
          { functionName: "", ranges: [{ startOffset: 0, endOffset: 100, count: 1 }] },
          // Declared-but-uncalled function.
          { functionName: "dead", ranges: [{ startOffset: 40, endOffset: 80, count: 0 }] },
        ],
      },
    ]);
    expect(r[0]!.totalBytes).toBe(100);
    expect(r[0]!.usedBytes).toBe(60);
    expect(r[0]!.usagePercent).toBe(60);
    expect(r[0]!.deadRanges).toEqual([{ start: 40, end: 80 }]);
  });

  it("treats totalBytes:0 as usagePercent:100", () => {
    const r = parseJsCoverage([{ url: "https://example/empty.js", functions: [] }]);
    expect(r[0]!.usagePercent).toBe(100);
  });

  it("skips entries without a url", () => {
    const r = parseJsCoverage([
      { url: "", functions: [{ ranges: [{ startOffset: 0, endOffset: 10, count: 1 }] }] },
    ]);
    expect(r).toHaveLength(0);
  });
});

describe("parseCssCoverage", () => {
  it("aggregates rule usage per stylesheet + emits deadRules", () => {
    const headers = new Map([
      ["s1", { styleSheetId: "s1", sourceURL: "https://example/a.css", length: 200 }],
    ]);
    const r = parseCssCoverage(
      [
        { styleSheetId: "s1", startOffset: 0, endOffset: 50, used: true },
        { styleSheetId: "s1", startOffset: 50, endOffset: 100, used: false },
        { styleSheetId: "s1", startOffset: 100, endOffset: 150, used: true },
        { styleSheetId: "s1", startOffset: 150, endOffset: 200, used: false },
      ],
      headers,
    );
    expect(r).toHaveLength(1);
    const e = r[0]!;
    expect(e.url).toBe("https://example/a.css");
    expect(e.totalBytes).toBe(200);
    expect(e.usedBytes).toBe(100);
    expect(e.usagePercent).toBe(50);
    expect(e.usedRules).toBe(2);
    expect(e.totalRules).toBe(4);
    expect(e.deadRules).toEqual([
      { start: 50, end: 100 },
      { start: 150, end: 200 },
    ]);
  });

  it("falls back to inline:<id> when no header URL", () => {
    const r = parseCssCoverage(
      [{ styleSheetId: "s2", startOffset: 0, endOffset: 30, used: true }],
      new Map(),
    );
    expect(r[0]!.url).toBe("inline:s2");
    expect(r[0]!.totalBytes).toBe(30);
  });
});

describe("CoverageTrackerState start that fails halfway", () => {
  it("stops the JS coverage it started and leaves no listener behind", async () => {
    const sent: string[] = [];
    const cdp = Object.assign(new EventEmitter(), {
      send: async (method: string) => {
        sent.push(method);
        if (method === "CSS.startRuleUsageTracking") throw new Error("CSS agent not enabled");
        return {};
      },
    });
    const state = new CoverageTrackerState();
    await expect(state.start(cdp as unknown as CDPSession)).rejects.toThrow("not enabled");
    expect(sent.at(-1)).toBe("Profiler.stopPreciseCoverage");
    expect(cdp.listenerCount("CSS.styleSheetAdded")).toBe(0);
    expect(state.isRunning()).toBe(false);
  });
});

describe("CoverageTrackerState over a page that stops answering", () => {
  it.each([
    { during: "start", stuck: "Profiler.startPreciseCoverage" },
    { during: "stop", stuck: "Profiler.takePreciseCoverage" },
  ])("$during fails at the limit and leaves nothing running", async ({ during, stuck }) => {
    vi.useFakeTimers();
    try {
      const cdp = Object.assign(new EventEmitter(), {
        send: (method: string) =>
          method === stuck ? new Promise(() => undefined) : Promise.resolve({}),
      }) as unknown as CDPSession & EventEmitter;
      const state = new CoverageTrackerState();
      if (during === "stop") await state.start(cdp);
      const call = during === "stop" ? state.stop(cdp) : state.start(cdp);
      const refused = expect(call).rejects.toBeInstanceOf(DeadlineError);
      await vi.advanceTimersByTimeAsync(COVERAGE_ANSWER_MS);
      await refused;
      expect(state.isRunning()).toBe(false);
      expect(cdp.eventNames()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("CoverageTrackerState: bounded map & report caps", () => {
  it("caps cssHeaders at MAX_CSS_HEADERS and removes entries on CSS.styleSheetRemoved", async () => {
    const cdp = Object.assign(new EventEmitter(), {
      send: async () => ({}),
    }) as unknown as CDPSession & EventEmitter;
    const state = new CoverageTrackerState();
    await state.start(cdp);

    for (let i = 0; i < MAX_CSS_HEADERS + 15_000; i++) {
      cdp.emit("CSS.styleSheetAdded", {
        header: { styleSheetId: `ss-${i}`, sourceURL: `https://a.test/${i}.css`, length: 10 },
      });
    }
    expect(state.trackedStyleSheetCount()).toBe(MAX_CSS_HEADERS);

    cdp.emit("CSS.styleSheetRemoved", { styleSheetId: "ss-0" });
    expect(state.trackedStyleSheetCount()).toBe(MAX_CSS_HEADERS - 1);

    cdp.emit("CSS.styleSheetAdded", {
      header: { styleSheetId: "ss-replacement", sourceURL: "https://a.test/rep.css", length: 10 },
    });
    expect(state.trackedStyleSheetCount()).toBe(MAX_CSS_HEADERS);

    await state.stop(cdp);
    expect(cdp.listenerCount("CSS.styleSheetAdded")).toBe(0);
    expect(cdp.listenerCount("CSS.styleSheetRemoved")).toBe(0);
  });

  it("caps JS and CSS report entries at MAX_COVERAGE_ENTRIES, reports truncated counts, and sanitizes/cuts URLs", async () => {
    const jsPayload = Array.from({ length: MAX_COVERAGE_ENTRIES + 50 }, (_, i) => ({
      url:
        i === 0
          ? `https://user:pass@a.test/${"x".repeat(MAX_COVERAGE_URL_CHARS + 500)}?token=secret` // trufflehog:ignore
          : `https://a.test/script-${i}.js?secret=1`,
      functions: [{ ranges: [{ startOffset: 0, endOffset: 100, count: 1 }] }],
    }));
    const cssPayload = Array.from({ length: MAX_COVERAGE_ENTRIES + 25 }, (_, i) => ({
      styleSheetId: `s-${i}`,
      startOffset: 0,
      endOffset: 50,
      used: true,
    }));
    const cdp = Object.assign(new EventEmitter(), {
      send: async (method: string) => {
        if (method === "Profiler.takePreciseCoverage") return { result: jsPayload };
        if (method === "CSS.stopRuleUsageTracking") return { ruleUsage: cssPayload };
        return {};
      },
    }) as unknown as CDPSession & EventEmitter;
    const state = new CoverageTrackerState();
    await state.start(cdp);
    const res = await state.stop(cdp);

    expect(res.jsCoverage).toHaveLength(MAX_COVERAGE_ENTRIES);
    expect(res.jsTruncated).toBe(50);
    expect(res.cssCoverage).toHaveLength(MAX_COVERAGE_ENTRIES);
    expect(res.cssTruncated).toBe(25);
    expect(res.jsCoverage[0]!.url.length).toBeLessThanOrEqual(MAX_COVERAGE_URL_CHARS);
    expect(res.jsCoverage[0]!.url).not.toContain("pass");
    expect(res.jsCoverage[0]!.url).not.toContain("token=secret");
    expect(res.jsCoverage[1]!.url).not.toContain("secret=1");
  });

  it("preserves hashed static asset bundle filenames while redacting path IDs, credentials, queries, and fragments", async () => {
    const jsScripts = [
      "https://user:pass@cdn.example.com/orgs/12345/chunk-a1b2c3d4e5f6.js?token=secret#line1", // trufflehog:ignore
      "https://cdn.example.com/assets/aB3xK9zQ1mN7pR2tV5wL/vendor-9f8e7d6c12345678.mjs?sig=abc",
      "https://cdn.example.com/assets/runtime.a1b2c3d4e5f67890.cjs",
      "https://cdn.example.com/assets/engine.1234567890abcdef.wasm",
      "https://cdn.example.com/assets/chunk-a1b2c3d4e5f6.js.map?key=secret",
      "https://cdn.example.com/api/aB3xK9zQ1mN7pR2tV5wL",
    ].map((url) => ({
      url,
      functions: [{ ranges: [{ startOffset: 0, endOffset: 100, count: 1 }] }],
    }));

    const jsParsed = parseJsCoverage(jsScripts);
    expect(jsParsed.map((e) => e.url)).toEqual([
      "https://cdn.example.com/orgs/:id/chunk-a1b2c3d4e5f6.js?…#…",
      "https://cdn.example.com/assets/:id/vendor-9f8e7d6c12345678.mjs?…",
      "https://cdn.example.com/assets/runtime.a1b2c3d4e5f67890.cjs",
      "https://cdn.example.com/assets/engine.1234567890abcdef.wasm",
      "https://cdn.example.com/assets/chunk-a1b2c3d4e5f6.js.map?…",
      "https://cdn.example.com/api/:id",
    ]);

    const cdp = Object.assign(new EventEmitter(), {
      send: async (method: string) => {
        if (method === "Profiler.takePreciseCoverage") return { result: [] };
        if (method === "CSS.stopRuleUsageTracking") {
          return {
            ruleUsage: [{ styleSheetId: "ss-1", startOffset: 0, endOffset: 50, used: true }],
          };
        }
        return {};
      },
    }) as unknown as CDPSession & EventEmitter;
    const state = new CoverageTrackerState();
    await state.start(cdp);
    cdp.emit("CSS.styleSheetAdded", {
      header: {
        styleSheetId: "ss-1",
        sourceURL:
          "https://user:pass@cdn.example.com/tenants/0a1b2c3d-1111-2222-3333-444455556666/main.9f8e7d6c12345678.css?token=secret#frag", // trufflehog:ignore
        length: 50,
      },
    });
    const res = await state.stop(cdp);
    expect(res.cssCoverage).toHaveLength(1);
    expect(res.cssCoverage[0]!.url).toBe(
      "https://cdn.example.com/tenants/:id/main.9f8e7d6c12345678.css?…#…",
    );
  });

  it("masks a registered value that crosses the URL cap before it cuts", async () => {
    const SECRET = "SEKRETvalue1";
    const secrets = {
      size: () => 1,
      maskSlack: () => SECRET.length - 1,
      applyMaskInText: (t: string) => t.split(SECRET).join("<S>"),
    };
    const head = "https://a.test/";
    const url = `${head}${"x".repeat(MAX_COVERAGE_URL_CHARS - head.length - 4)}${SECRET}.js`;
    const cdp = Object.assign(new EventEmitter(), {
      send: async (method: string) => {
        if (method === "Profiler.takePreciseCoverage")
          return {
            result: [
              { url, functions: [{ ranges: [{ startOffset: 0, endOffset: 1, count: 1 }] }] },
            ],
          };
        if (method === "CSS.stopRuleUsageTracking") return { ruleUsage: [] };
        return {};
      },
    }) as unknown as CDPSession & EventEmitter;
    const state = new CoverageTrackerState(secrets);
    await state.start(cdp);
    const res = await state.stop(cdp);

    const out = res.jsCoverage[0]!.url;
    expect(out.length).toBeLessThanOrEqual(MAX_COVERAGE_URL_CHARS);
    expect(out).not.toContain(SECRET.slice(0, 4));
  });
});

describe("CoverageTrackerState over stylesheets the page already has", () => {
  it("names them in every run, since each run turns the CSS domain on again", async () => {
    let cssOn = false;
    const cdp = Object.assign(new EventEmitter(), {
      // As Chromium: turning the domain on reports the sheets before it answers,
      // and a second enable reports nothing.
      send: async (method: string) => {
        if (method === "CSS.enable" && !cssOn) {
          cssOn = true;
          cdp.emit("CSS.styleSheetAdded", {
            header: { styleSheetId: "s1", sourceURL: "https://a.test/app.css", length: 400 },
          });
        }
        if (method === "CSS.disable") cssOn = false;
        if (method === "CSS.stopRuleUsageTracking") {
          return {
            ruleUsage: [{ styleSheetId: "s1", startOffset: 0, endOffset: 100, used: true }],
          };
        }
        return {};
      },
    });
    const state = new CoverageTrackerState();
    for (let run = 0; run < 2; run++) {
      await state.start(cdp as unknown as CDPSession);
      const { cssCoverage } = await state.stop(cdp as unknown as CDPSession);
      expect(cssCoverage).toMatchObject([
        { url: "https://a.test/app.css", totalBytes: 400, usagePercent: 25 },
      ]);
    }
  });
});
