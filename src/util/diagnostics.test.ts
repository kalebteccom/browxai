// Diagnostics — unit tests covering:
//   1. recorder OFF: zero file IO + zero allocations beyond the gate check
//   2. recorder ON: a call lands as a JSONL record with the expected shape
//   3. secrets-masking composability: a registered secret echoed in args
//      lands as the masked alias, never raw
//   4. eval_js taxonomy classifier — every bucket
//   5. retention sweep removes ancient session dirs, keeps fresh ones
//   6. workspace-escape rejection: sessionId of `../escape` is refused

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  utimesSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DiagnosticsRecorder,
  classifyEvalExpr,
  redactArgs,
  resolveRetentionDays,
  sweepRetention,
  buildEvalJsCapture,
  buildReportSummary,
} from "./diagnostics.js";
import { SecretRegistry } from "./secrets.js";

let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "browx-diag-"));
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe("DiagnosticsRecorder gate-OFF", () => {
  it("write() short-circuits to no-op when disabled — no file IO", () => {
    const rec = new DiagnosticsRecorder({ enabled: false, workspaceRoot: workspace });
    rec.write({
      kind: "call",
      ts: "2026-06-08T00:00:00.000Z",
      tool: "snapshot",
      sessionId: "default",
      argsRedacted: {},
      resultMeta: { ok: true, sizeBytes: 0, warningsCount: 0 },
      durationMs: 0,
      capabilityDenials: 0,
    });
    // workspace must remain empty — no `diagnostics/` subdir written
    expect(existsSync(join(workspace, "diagnostics"))).toBe(false);
  });
});

describe("DiagnosticsRecorder gate-ON", () => {
  it("writes a JSONL line under <workspace>/diagnostics/<sessionId>/<iso>.jsonl", () => {
    const rec = new DiagnosticsRecorder({
      enabled: true,
      workspaceRoot: workspace,
      serverStartIso: "2026-06-08T00-00-00-000Z",
    });
    rec.write({
      kind: "call",
      ts: "2026-06-08T00:00:01.000Z",
      tool: "snapshot",
      sessionId: "default",
      argsRedacted: { scope: "e1" },
      resultMeta: { ok: true, sizeBytes: 42, warningsCount: 0 },
      durationMs: 12,
      capabilityDenials: 0,
    });
    const dir = join(workspace, "diagnostics", "default");
    expect(existsSync(dir)).toBe(true);
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    const lines = readFileSync(join(dir, files[0]!), "utf8").split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    const obj = JSON.parse(lines[0]!);
    expect(obj.tool).toBe("snapshot");
    expect(obj.resultMeta.sizeBytes).toBe(42);
  });

  it("noteDenial() increments the counter", () => {
    const rec = new DiagnosticsRecorder({ enabled: true, workspaceRoot: workspace });
    rec.noteDenial();
    rec.noteDenial();
    expect(rec.denialsCount()).toBe(2);
  });
});

describe("secrets-masking composability", () => {
  it("end-to-end: enabled recorder + secret mask → JSONL does not carry raw value", () => {
    const rec = new DiagnosticsRecorder({
      enabled: true,
      workspaceRoot: workspace,
      serverStartIso: "2026-06-08T00-00-00-000Z",
    });
    const secrets = new SecretRegistry();
    secrets.register({ name: "OTP", value: "012345-real-otp" });
    const args = { key: "012345-real-otp" };
    const masked = secrets.applyMaskDeep(args);
    rec.write({
      kind: "call",
      ts: "2026-06-08T00:00:01.000Z",
      tool: "press",
      sessionId: "default",
      argsRedacted: redactArgs(masked),
      resultMeta: { ok: true, sizeBytes: 0, warningsCount: 0 },
      durationMs: 0,
      capabilityDenials: 0,
    });
    const dir = join(workspace, "diagnostics", "default");
    const files = readdirSync(dir);
    const content = readFileSync(join(dir, files[0]!), "utf8");
    expect(content).not.toContain("012345-real-otp");
    expect(content).toContain("<OTP>");
  });
});

describe("classifyEvalExpr taxonomy", () => {
  it.each([
    [
      "dom-query matches querySelector / getElementBy* / closest / matches",
      "dom-query",
      [
        "document.querySelector('.x')",
        "document.getElementById('foo')",
        "el.closest('div')",
        "el.matches('.bar')",
      ],
    ],
    [
      "storage-access matches localStorage / sessionStorage / indexedDB / caches / cookies",
      "storage-access",
      [
        "localStorage.getItem('x')",
        "sessionStorage.length",
        "indexedDB.open('app', 1)",
        "caches.keys()",
        "document.cookie",
      ],
    ],
    [
      "computed-style matches getComputedStyle / getBoundingClientRect / offset/client/scroll dims",
      "computed-style",
      ["getComputedStyle(el)", "el.getBoundingClientRect()", "el.offsetWidth", "el.scrollHeight"],
    ],
    [
      "callback-trigger matches .click()/.focus()/.blur()/.dispatchEvent/.submit()",
      "callback-trigger",
      [
        "btn.click()",
        "input.focus()",
        "input.blur()",
        "el.dispatchEvent(new Event('x'))",
        "form.submit()",
      ],
    ],
    [
      "feature-detect matches typeof window./navigator. and 'X' in window/navigator",
      "feature-detect",
      [
        "typeof window.ResizeObserver",
        "typeof navigator.bluetooth",
        "'serial' in navigator",
        "window.WebAssembly !== undefined",
      ],
    ],
    ["custom catches everything else", "custom", ["Math.random()", "1 + 1", "foo.bar(baz)"]],
  ] as const)("classifyEvalExpr: %s", (_label, bucket, exprs) => {
    for (const expr of exprs) expect(classifyEvalExpr(expr)).toBe(bucket);
  });
});

describe("redactArgs", () => {
  it("replaces large/sensitive payload fields with sha256 + byteLength", () => {
    // body of >=512 bytes triggers the BIG_BLOB redact path
    const out = redactArgs({ tool: "x", body: "very long body content".repeat(100) });
    expect(out.tool).toBe("x");
    const redacted = out.body as { __redacted: boolean; sha256: string; byteLength: number };
    expect(redacted.__redacted).toBe(true);
    expect(redacted.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(redacted.byteLength).toBeGreaterThan(0);
  });

  it("keeps small payload-field strings inline (debuggability)", () => {
    // small `value` (under the 512-byte threshold) passes through the
    // standard truncation path so a `<NAME>` alias remains readable in
    // the JSONL.
    const out = redactArgs({ value: "<PASSWORD>" });
    expect(out.value).toBe("<PASSWORD>");
  });

  it("truncates long strings with a length suffix", () => {
    const long = "x".repeat(500);
    const out = redactArgs({ selector: long });
    expect(typeof out.selector).toBe("string");
    expect((out.selector as string).endsWith("…[+244]")).toBe(true);
  });

  it("summarises arrays without inlining their contents", () => {
    const out = redactArgs({ items: [1, 2, 3, 4, 5] });
    expect(out.items).toEqual({ __array: true, length: 5 });
  });
});

describe("buildEvalJsCapture", () => {
  it("returns undefined for non-eval tools", () => {
    expect(buildEvalJsCapture("snapshot", { expr: "x" }, null)).toBeUndefined();
  });

  it("returns the SHA + head + taxonomy for eval_js calls", () => {
    const cap = buildEvalJsCapture(
      "eval_js",
      { expr: "document.querySelector('#foo')" },
      { ok: true, value: "<div>" },
    );
    expect(cap).toBeDefined();
    expect(cap!.taxonomy).toBe("dom-query");
    expect(cap!.exprSha).toMatch(/^[0-9a-f]{64}$/);
    expect(cap!.exprHead.startsWith("document.querySelector")).toBe(true);
    expect(cap!.returnType).toBe("string");
  });
});

describe("buildEvalJsCapture built-in token patterns", () => {
  it("redacts a token in the expression head, as the args record does", () => {
    const token = `ghp_${"A1b2".repeat(9)}`;
    const cap = buildEvalJsCapture("eval_js", { expr: `send("${token}")` }, null);
    expect(cap?.exprHead).toBe('send("[REDACTED:github-token]")');
  });
});

describe("redactArgs and buildEvalJsCapture mask before they cut", () => {
  const A = "alphaSecretValue0123456789abcd";
  const B = "bravoSecretValue0123456789wxyz";
  function registry(): SecretRegistry {
    const secrets = new SecretRegistry();
    secrets.register({ name: "A", value: A });
    secrets.register({ name: "B", value: B });
    return secrets;
  }

  it("masks a value that crosses the 256-character cut", () => {
    const secrets = registry();
    // B starts at 240 and crosses the cut at 256.
    const v = "x".repeat(240) + B + "y".repeat(100);
    const out = redactArgs({ selector: v }, (s) => secrets.applyMaskInText(s));
    const kept = out.selector as string;
    expect(kept).not.toContain(B.slice(0, 8));
    expect(kept).toContain("<B>");
  });

  it("keeps no head of a second value that the first one's mask pulls inside the cut", () => {
    const secrets = registry();
    // A shrinks to `<A>`, so B, which starts past the cut in the raw text,
    // sits across it in the masked text.
    const v = A + "x".repeat(220) + B + "y".repeat(100);
    const out = redactArgs({ nested: { selector: v } }, (s) => secrets.applyMaskInText(s));
    const kept = (out.nested as Record<string, unknown>).selector as string;
    expect(kept).not.toContain(A.slice(0, 8));
    expect(kept).not.toContain(B.slice(0, 8));
    expect(kept).toContain("<A>");
    expect(kept).toContain("<B>");
  });

  it("masks the eval_js expression head before cutting it", () => {
    const secrets = registry();
    const expr = A + "x".repeat(40) + B + ".length";
    const cap = buildEvalJsCapture("eval_js", { expr }, null, (s) => secrets.applyMaskInText(s));
    expect(cap?.exprHead).not.toContain(A.slice(0, 8));
    expect(cap?.exprHead).not.toContain(B.slice(0, 8));
    expect(cap?.exprHead).toBe(`<A>${"x".repeat(40)}<B>.length`);
  });

  it("redacts URL credentials and built-in API keys in eval_js exprHead and exprSha", () => {
    const fakeKey = `sk-ant-${"a1B2c3D4e5F6g7H8i9J0k1L2m3"}`;
    const creds = ["user", "pass"].join(":");
    const target = ["https://", creds, "@", "api.example.com/?token=secret"].join("");
    const expr = `fetch("${target}") // ${fakeKey}`;
    const cap = buildEvalJsCapture("eval_js", { expr }, null, null);
    expect(cap?.exprHead).not.toContain("pass");
    expect(cap?.exprHead).not.toContain("secret");
    expect(cap?.exprHead).not.toContain(fakeKey);
    const rawCap = buildEvalJsCapture(
      "eval_js",
      { expr: `fetch("https://api.example.com/?…")` },
      null,
      null,
    );
    expect(cap?.exprSha).not.toBe(rawCap?.exprSha);
  });

  it("redacts top-level strings, arrays, keys, and __proto__ without prototype mutation", () => {
    const secrets = registry();
    expect(redactArgs(A, (s) => secrets.applyMaskInText(s))).toEqual({
      __scalar: "string",
      __value: "<A>",
    });
    expect(redactArgs([A, B], (s) => secrets.applyMaskInText(s))).toEqual({
      __array: true,
      length: 2,
    });
    const parsed = JSON.parse(`{"__proto__":{"polluted":1},"${A}":"ok"}`) as Record<
      string,
      unknown
    >;
    const out = redactArgs(parsed, (s) => secrets.applyMaskInText(s));
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(out, "__proto__")).toBe(true);
    expect(out["<A>"]).toBe("ok");
    expect(Object.keys(out)).not.toContain(A);
  });
});

describe("retention sweep", () => {
  it("removes session dirs whose newest file is older than the window", () => {
    const root = join(workspace, "diagnostics");
    mkdirSync(join(root, "fresh"), { recursive: true });
    mkdirSync(join(root, "ancient"), { recursive: true });
    writeFileSync(join(root, "fresh", "a.jsonl"), "{}\n");
    writeFileSync(join(root, "ancient", "a.jsonl"), "{}\n");
    // backdate the ancient file by 40 days
    const past = Date.now() - 40 * 24 * 60 * 60 * 1000;
    utimesSync(join(root, "ancient", "a.jsonl"), past / 1000, past / 1000);
    const { removed, kept } = sweepRetention(workspace, 30);
    expect(removed).toContain("ancient");
    expect(kept).toContain("fresh");
    expect(existsSync(join(root, "ancient"))).toBe(false);
    expect(existsSync(join(root, "fresh"))).toBe(true);
  });

  it("is a no-op when retentionDays is 0 (sweep disabled)", () => {
    const root = join(workspace, "diagnostics");
    mkdirSync(join(root, "ancient"), { recursive: true });
    writeFileSync(join(root, "ancient", "a.jsonl"), "{}\n");
    const past = Date.now() - 1000 * 24 * 60 * 60 * 1000;
    utimesSync(join(root, "ancient", "a.jsonl"), past / 1000, past / 1000);
    const { removed } = sweepRetention(workspace, 0);
    expect(removed).toHaveLength(0);
    expect(existsSync(join(root, "ancient"))).toBe(true);
  });
});

describe("workspace-escape rejection", () => {
  it("a sessionId of `../escape` does NOT write outside the diagnostics subdir", () => {
    const rec = new DiagnosticsRecorder({
      enabled: true,
      workspaceRoot: workspace,
      serverStartIso: "2026-06-08T00-00-00-000Z",
    });
    // Snapshot the workspace contents BEFORE the call. We allow the
    // call to fall through silently (the contract is: the call still
    // runs, only the recording is skipped — see diagnostics.ts module
    // header). What we MUST verify is that nothing was written outside
    // the workspace.
    const before = readdirSync(workspace);
    rec.write({
      kind: "call",
      ts: "2026-06-08T00:00:01.000Z",
      tool: "snapshot",
      sessionId: "../escape",
      argsRedacted: {},
      resultMeta: { ok: true, sizeBytes: 0, warningsCount: 0 },
      durationMs: 0,
      capabilityDenials: 0,
    });
    const after = readdirSync(workspace);
    expect(after.sort()).toEqual(before.sort());
    // The parent of the workspace must not contain an "escape" dir
    // freshly written by the recorder.
    const parent = join(workspace, "..");
    const escapeDir = join(parent, "escape");
    expect(existsSync(escapeDir)).toBe(false);
  });
});

describe("resolveRetentionDays", () => {
  it.each([
    ["honours BROWX_DIAGNOSTICS_RETENTION_DAYS", { "7": 7, "0": 0 }],
    ["falls back to default on garbage input (no throw)", { garbage: 30, "-3": 30 }],
  ] as const)("resolveRetentionDays: %s", (_label, cases) => {
    for (const [raw, expected] of Object.entries(cases)) {
      expect(resolveRetentionDays({ BROWX_DIAGNOSTICS_RETENTION_DAYS: raw })).toBe(expected);
    }
  });
});

describe("buildReportSummary", () => {
  it("rolls up per-tool counts + p50/p95 + flags missing-primitive hypotheses", () => {
    const now = "2026-06-08T00:00:00.000Z";
    const records: import("./diagnostics.js").DiagnosticsRecord[] = [];
    // 3 snapshot calls (one error)
    for (let i = 0; i < 3; i++) {
      records.push({
        kind: "call",
        ts: now,
        tool: "snapshot",
        sessionId: "default",
        argsRedacted: {},
        resultMeta:
          i === 0
            ? { ok: false, sizeBytes: 10, warningsCount: 0, failureKind: "target-not-found" }
            : { ok: true, sizeBytes: 10, warningsCount: 0 },
        durationMs: 10 + i * 5,
        capabilityDenials: 0,
      });
    }
    // 4 eval_js dom-query patterns
    for (let i = 0; i < 4; i++) {
      records.push({
        kind: "call",
        ts: now,
        tool: "eval_js",
        sessionId: "default",
        argsRedacted: {},
        resultMeta: { ok: true, sizeBytes: 5, warningsCount: 0 },
        durationMs: 1,
        capabilityDenials: 0,
        evalJs: {
          exprSha: "a".repeat(64),
          exprHead: "document.querySelector('#x')",
          returnType: "string",
          returnSizeBytes: 3,
          taxonomy: "dom-query",
        },
      });
    }
    // 2 notes
    records.push({
      kind: "note",
      ts: now,
      sessionId: "default",
      insight: "miss",
      category: "missing-primitive",
      severity: "warn",
    });
    records.push({
      kind: "note",
      ts: now,
      sessionId: "default",
      insight: "wa",
      category: "workaround",
      severity: "info",
    });

    const summary = buildReportSummary(records);
    expect(summary.perTool.snapshot?.count).toBe(3);
    expect(summary.perTool.snapshot?.failureCount).toBe(1);
    expect(summary.perTool.eval_js?.count).toBe(4);
    expect(summary.topEvalJsPatterns).toHaveLength(1);
    expect(summary.topEvalJsPatterns[0]?.count).toBe(4);
    expect(summary.notesByCategory["missing-primitive"]).toBe(1);
    // dom-query has count 4 ≥ 3 → flagged
    expect(summary.missingPrimitiveHypotheses.some((h) => h.taxonomy === "dom-query")).toBe(true);
  });

  it("`since` filters records strictly", () => {
    const records: import("./diagnostics.js").DiagnosticsRecord[] = [
      {
        kind: "call",
        ts: "2026-06-01T00:00:00.000Z",
        tool: "snapshot",
        sessionId: "default",
        argsRedacted: {},
        resultMeta: { ok: true, sizeBytes: 0, warningsCount: 0 },
        durationMs: 0,
        capabilityDenials: 0,
      },
      {
        kind: "call",
        ts: "2026-06-10T00:00:00.000Z",
        tool: "find",
        sessionId: "default",
        argsRedacted: {},
        resultMeta: { ok: true, sizeBytes: 0, warningsCount: 0 },
        durationMs: 0,
        capabilityDenials: 0,
      },
    ];
    const summary = buildReportSummary(records, { since: "2026-06-05T00:00:00.000Z" });
    expect(summary.perTool.snapshot).toBeUndefined();
    expect(summary.perTool.find?.count).toBe(1);
  });
});

describe("DiagnosticsRecorder symlink and prototype safety", () => {
  it.skipIf(process.platform === "win32")(
    "skips symlinked session dirs and symlinked files in readAll and sweepRetention",
    () => {
      const outside = mkdtempSync(join(tmpdir(), "browx-diag-out-"));
      try {
        writeFileSync(
          join(outside, "leaked.jsonl"),
          JSON.stringify({
            kind: "note",
            ts: "2026-06-01T00:00:00.000Z",
            sessionId: "evil",
            insight: "outside-secret",
            category: "workaround",
            severity: "info",
          }) + "\n",
          "utf8",
        );
        const diagDir = join(workspace, "diagnostics");
        mkdirSync(join(diagDir, "ok"), { recursive: true });
        symlinkSync(outside, join(diagDir, "linked-dir"));
        symlinkSync(join(outside, "leaked.jsonl"), join(diagDir, "ok", "linked.jsonl"));
        const realFile = join(diagDir, "ok", "real.jsonl");
        writeFileSync(
          realFile,
          '{"kind":"note","ts":"2026-06-01T00:00:00.000Z","sessionId":"ok","insight":"clean","category":"workaround","severity":"info","__proto__":{"polluted":1}}\n',
          "utf8",
        );
        const old = new Date("2026-06-01T00:00:00.000Z");
        utimesSync(realFile, old, old);

        const rec = new DiagnosticsRecorder({ enabled: true, workspaceRoot: workspace });
        const all = rec.readAll();
        expect(all).toHaveLength(1);
        expect(all[0] && Object.prototype.hasOwnProperty.call(all[0], "__proto__")).toBe(false);

        const swept = sweepRetention(workspace, 1, Date.parse("2026-06-10T00:00:00.000Z"));
        expect(swept.removed).toContain("ok");
        expect(swept.removed).not.toContain("linked-dir");
        expect(existsSync(join(outside, "leaked.jsonl"))).toBe(true);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses to append through a symlinked JSONL target",
    () => {
      const outside = mkdtempSync(join(tmpdir(), "browx-diag-sym-"));
      try {
        const victim = join(outside, "victim.jsonl");
        writeFileSync(victim, "untouched\n", "utf8");
        const sessionDir = join(workspace, "diagnostics", "s1");
        mkdirSync(sessionDir, { recursive: true });
        symlinkSync(victim, join(sessionDir, "run.jsonl"));

        const rec = new DiagnosticsRecorder({
          enabled: true,
          workspaceRoot: workspace,
          serverStartIso: "run",
        });
        rec.write({
          kind: "note",
          ts: "2026-06-08T00:00:00.000Z",
          sessionId: "s1",
          insight: "should-not-write",
          category: "other",
          severity: "info",
        });
        expect(readFileSync(victim, "utf8")).toBe("untouched\n");
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "refuses to block or write when the JSONL target is a FIFO",
    () => {
      const sessionDir = join(workspace, "diagnostics", "s-fifo");
      mkdirSync(sessionDir, { recursive: true });
      const fifoPath = join(sessionDir, "run.jsonl");
      execFileSync("mkfifo", [fifoPath]);

      const rec = new DiagnosticsRecorder({
        enabled: true,
        workspaceRoot: workspace,
        serverStartIso: "run",
      });
      rec.write({
        kind: "note",
        ts: "2026-06-08T00:00:00.000Z",
        sessionId: "s-fifo",
        insight: "should-not-block-or-write",
        category: "other",
        severity: "info",
      });
      expect(existsSync(fifoPath)).toBe(true);
    },
  );
});
