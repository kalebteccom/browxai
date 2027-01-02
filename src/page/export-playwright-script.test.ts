import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import {
  lowerTraceToSpec,
  lowerStep,
  locatorExprFromHint,
  parseCheck,
} from "./export-playwright-script.js";
import { Recorder } from "./recording.js";
import type { RecordedReadStep } from "./recording.js";
import { resolveWorkspacePath } from "../session/storage.js";
import { registerCaptureReportDiagnosticsTools } from "../tools/capture-report-diagnostics-tools.js";
import { SecretRegistry } from "../util/secrets.js";
import { EgressSanitiser } from "../util/egress-sanitiser.js";
import type { ToolHost } from "../tools/host.js";

describe("export_playwright_script — lowering", () => {
  it("emits a complete spec shell for an empty recording", () => {
    const r = lowerTraceToSpec("empty-flow", []);
    expect(r.stats.steps).toBe(0);
    expect(r.source).toContain(`import { test, expect } from "@playwright/test"`);
    expect(r.source).toContain(`test("empty-flow", async ({ page }) =>`);
    expect(r.source).toContain("// No steps recorded.");
    expect(parseCheck(r.source).ok).toBe(true);
  });

  it("lowers navigate / click / fill into runnable Playwright calls", () => {
    const steps = [
      {
        id: "open-1",
        kind: "action" as const,
        action: { type: "navigate", url: "https://app.example.com/login" },
        url: "https://app.example.com/login",
        ts: 0,
      },
      {
        id: "fill-1",
        kind: "action" as const,
        action: { type: "fill", ref: "e1", value: "alice" },
        url: "https://app.example.com/login",
        selectorHint: '[data-testid="username"]',
        stability: "high" as const,
        ts: 0,
      },
      {
        id: "click-1",
        kind: "action" as const,
        action: { type: "click", ref: "e2" },
        url: "https://app.example.com/",
        selectorHint: 'role=button[name="Sign in"]',
        stability: "medium" as const,
        ts: 0,
      },
    ];
    const r = lowerTraceToSpec("login-flow", steps);
    expect(r.stats.steps).toBe(3);
    expect(r.stats.handled).toBe(3);
    expect(r.stats.unhandled).toBe(0);
    expect(r.source).toContain(`await page.goto("https://app.example.com/login");`);
    expect(r.source).toContain(
      `await page.locator("[data-testid=\\"username\\"]").first().fill("alice");`,
    );
    expect(r.source).toContain(
      `await page.getByRole("button", { name: "Sign in" }).first().click();`,
    );
    expect(parseCheck(r.source).ok).toBe(true);
  });

  it("inserts a fragile-selector TODO when stability is low", () => {
    const r = lowerTraceToSpec("fragile-flow", [
      {
        id: "click-1",
        kind: "action" as const,
        action: { type: "click", ref: "e1" },
        url: "https://x.example.com",
        selectorHint: "role=button",
        stability: "low" as const,
        ts: 0,
      },
    ]);
    expect(r.stats.fragile).toBe(1);
    expect(r.source).toContain("// TODO: fragile selector");
    expect(r.source).toContain(`await page.getByRole("button").first().click();`);
    expect(parseCheck(r.source).ok).toBe(true);
  });

  it("lowers role+name, attribute, and role-only locators correctly", () => {
    expect(locatorExprFromHint('[data-testid="x"]')).toBe(
      `page.locator("[data-testid=\\"x\\"]").first()`,
    );
    expect(locatorExprFromHint('role=button[name="OK"]')).toBe(
      `page.getByRole("button", { name: "OK" }).first()`,
    );
    expect(locatorExprFromHint("role=textbox")).toBe(`page.getByRole("textbox").first()`);
    expect(locatorExprFromHint('role=image[name="Logo"]')).toBe(
      `page.getByRole("img", { name: "Logo" }).first()`,
    );
    expect(locatorExprFromHint("role=image")).toBe(`page.getByRole("img").first()`);
    // Fall-through — anything else is wrapped as a raw locator.
    expect(locatorExprFromHint(".some-class")).toBe(`page.locator(".some-class").first()`);
  });

  it("lowers select, press (with + without target), and waitFor", () => {
    const pressNoTarget = lowerStep({
      id: "press-1",
      kind: "action" as const,
      action: { type: "press", value: "Enter" },
      url: "u",
      ts: 0,
    });
    expect(pressNoTarget.lines).toEqual([`await page.keyboard.press("Enter");`]);
    expect(pressNoTarget.handled).toBe(true);

    const pressTargeted = lowerStep({
      id: "press-2",
      kind: "action" as const,
      action: { type: "press", ref: "e1", value: "Enter" },
      url: "u",
      selectorHint: '[data-testid="search"]',
      stability: "high",
      ts: 0,
    });
    expect(pressTargeted.lines).toEqual([
      `await page.locator("[data-testid=\\"search\\"]").first().press("Enter");`,
    ]);

    const sel = lowerStep({
      id: "select-1",
      kind: "action" as const,
      action: { type: "select", ref: "e1", value: "a, b" },
      url: "u",
      selectorHint: '[data-testid="picker"]',
      stability: "high",
      ts: 0,
    });
    expect(sel.lines).toEqual([
      `await page.locator("[data-testid=\\"picker\\"]").first().selectOption(["a", "b"]);`,
    ]);

    const waitText = lowerStep({
      id: "wait-1",
      kind: "action" as const,
      action: { type: "waitFor", value: "text:Done" },
      url: "u",
      ts: 0,
    });
    expect(waitText.lines).toEqual([
      `await page.getByText("Done").filter({ visible: true }).first().waitFor({ state: "visible" });`,
    ]);

    const waitTarget = lowerStep({
      id: "wait-2",
      kind: "action" as const,
      action: { type: "waitFor", ref: "e1" },
      url: "u",
      selectorHint: 'role=alert[name="Saved"]',
      stability: "medium",
      ts: 0,
    });
    expect(waitTarget.lines).toEqual([
      `await page.getByRole("alert", { name: "Saved" }).first().waitFor({ state: "visible" });`,
    ]);
  });

  it("integrates with the Recorder via `inspect()` for mid-recording export", () => {
    const rec = new Recorder();
    rec.start("integration");
    rec.record({ type: "navigate", url: "https://a.example.com" }, "https://a.example.com");
    rec.record({ type: "click", ref: "e1" }, "https://a.example.com", {
      selectorHint: '[data-testid="go"]',
      stability: "high",
    });
    const snap = rec.inspect();
    expect(snap).not.toBeNull();
    const r = lowerTraceToSpec(snap!.name, snap!.steps);
    expect(r.stats.steps).toBe(2);
    expect(r.source).toContain(`await page.goto("https://a.example.com");`);
    expect(r.source).toContain(`await page.locator("[data-testid=\\"go\\"]").first().click();`);
    // The recording is still active after inspect() — caller didn't end it.
    expect(rec.active()).toBe(true);
  });
});

describe("export_playwright_script — recorded reads", () => {
  const readStep = (
    id: string,
    read: RecordedReadStep["read"],
    rest: Partial<RecordedReadStep> = {},
  ) =>
    ({
      id,
      kind: "read",
      read,
      url: "https://m.example.com/t/1",
      ts: 0,
      ...rest,
    }) as RecordedReadStep;

  it("lowers `find` to a named locator and references it", () => {
    const r = lowerTraceToSpec("find-flow", [
      readStep(
        "find-1",
        { type: "find", query: "the reply button" },
        {
          selectorHint: 'role=button[name="Reply"]',
          stability: "medium",
        },
      ),
    ]);
    expect(r.stats).toEqual({ steps: 1, handled: 1, unhandled: 0, fragile: 0 });
    expect(r.source).toContain(`// find("the reply button")`);
    expect(r.source).toContain(
      `const button_reply = page.getByRole("button", { name: "Reply" }).first();`,
    );
    expect(r.source).toContain(`void [button_reply];`);
    expect(parseCheck(r.source).ok).toBe(true);
  });

  it("suffixes a second `find` that resolves to the same locator name", () => {
    const hint = { selectorHint: '[data-testid="row"]', stability: "high" as const };
    const r = lowerTraceToSpec("dup-flow", [
      readStep("find-1", { type: "find", query: "the row" }, hint),
      readStep("find-2", { type: "find", query: "the row again" }, hint),
    ]);
    expect(r.source).toContain(`const row = page.locator("[data-testid=\\"row\\"]").first();`);
    expect(r.source).toContain(`const row_2 = page.locator("[data-testid=\\"row\\"]").first();`);
    expect(parseCheck(r.source).ok).toBe(true);
  });

  it("lowers `extract` to a live per-field read and logs the result", () => {
    const r = lowerTraceToSpec("extract-flow", [
      readStep("extract-1", {
        type: "extract",
        schema: {
          type: "object",
          properties: {
            sender: { type: "string", "x-browx-source": { selector: "[data-testid=sender]" } },
            link: { type: "string", "x-browx-source": { selector: "a.rt", attr: "href" } },
            draft: { type: "string", "x-browx-source": { selector: "textarea", value: true } },
          },
        },
        scope: ".thread",
      }),
    ]);
    expect(r.stats).toEqual({ steps: 1, handled: 1, unhandled: 0, fragile: 0 });
    expect(r.source).toContain("const extract_1 = {");
    expect(r.source).toContain(
      `sender: (await page.locator(".thread").locator("[data-testid=sender]").first().innerText()).trim(),`,
    );
    expect(r.source).toContain(
      `link: await page.locator(".thread").locator("a.rt").first().getAttribute("href"),`,
    );
    expect(r.source).toContain(
      `draft: await page.locator(".thread").locator("textarea").first().inputValue(),`,
    );
    expect(r.source).toContain(`console.log(JSON.stringify({ extract_1 }, null, 2));`);
    expect(parseCheck(r.source).ok).toBe(true);
  });

  it("flags a ref-scoped `extract` — refs are session-local", () => {
    const r = lowerTraceToSpec("ref-extract", [
      readStep("extract-1", {
        type: "extract",
        schema: {
          type: "object",
          properties: { sender: { type: "string", "x-browx-source": { selector: ".s" } } },
        },
        scope: "e12",
      }),
    ]);
    expect(r.source).toContain(`// TODO: the recorded scope was ref "e12"`);
    expect(r.source).toContain(`sender: (await page.locator(".s").first().innerText()).trim(),`);
  });

  it.each([
    {
      name: "an unhandled action type",
      steps: [
        {
          id: "mystery-1",
          kind: "action" as const,
          action: { type: "mysteryAction", value: "?" },
          url: "u",
          ts: 0,
        },
      ],
      stats: { handled: 0, unhandled: 1 },
      has: [`// TODO: unhandled action type "mysteryAction"`],
      lacks: [],
      parses: true,
    },
    {
      name: "a `find` that resolved no candidate",
      steps: [readStep("find-1", { type: "find", query: "ghost" })],
      stats: { unhandled: 1 },
      has: [`// TODO: find("ghost") resolved no candidate`],
      lacks: [],
      parses: false,
    },
    {
      name: "an `extract` field with no recorded selector",
      steps: [
        readStep("extract-1", {
          type: "extract",
          schema: { type: "object", properties: { body: { type: "string" } } },
        }),
      ],
      stats: { handled: 0, unhandled: 1 },
      has: ["body: null, // TODO: no selector recorded"],
      lacks: [],
      parses: true,
    },
    {
      name: "a `snapshot` (lowered to a comment)",
      steps: [readStep("snapshot-1", { type: "snapshot", scope: "e4" })],
      stats: { steps: 1, handled: 0, unhandled: 1, fragile: 0 },
      has: ["// snapshot (scope: e4) — agent orientation read"],
      lacks: ["await page"],
      parses: true,
    },
  ])("counts $name as unhandled", ({ steps, stats, has, lacks, parses }) => {
    const r = lowerTraceToSpec("unhandled-flow", steps);
    expect(r.stats).toMatchObject(stats);
    for (const h of has) expect(r.source).toContain(h);
    for (const l of lacks) expect(r.source).not.toContain(l);
    if (parses) expect(parseCheck(r.source).ok).toBe(true);
  });

  it("lowers `eval_js` and states the capability provenance in the header", () => {
    const r = lowerTraceToSpec("eval-flow", [
      readStep("eval_js-1", { type: "eval_js", expr: "document.title" }),
    ]);
    expect(r.stats.handled).toBe(1);
    expect(r.source).toContain(`const eval_js_1 = await page.evaluate("document.title");`);
    expect(r.source).toContain("off-by-default `eval` capability");
    expect(r.source).toContain(`console.log(JSON.stringify({ eval_js_1 }, null, 2));`);
    expect(parseCheck(r.source).ok).toBe(true);
  });

  it("omits the eval-capability header note when no eval_js was recorded", () => {
    const r = lowerTraceToSpec("no-eval", [readStep("snapshot-1", { type: "snapshot" })]);
    expect(r.source).not.toContain("off-by-default `eval` capability");
  });
});

describe("export_playwright_script — workspace path", () => {
  let workspace: string;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "browxai-export-"));
  });
  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  it("writes to a workspace-rooted path and rejects escape", () => {
    // Happy path — `resolveWorkspacePath` returns a path inside the workspace
    // root that we can write to ourselves; mirrors how `dump_storage_state`
    // composes its writer + path validator.
    const target = resolveWorkspacePath(
      workspace,
      "scripts/login.spec.ts",
      "export_playwright_script",
    );
    expect(target.startsWith(workspace)).toBe(true);

    const r = lowerTraceToSpec("write-flow", [
      {
        id: "open-1",
        kind: "action" as const,
        action: { type: "navigate", url: "https://x.example.com" },
        url: "https://x.example.com",
        ts: 0,
      },
    ]);
    mkdirSync(join(workspace, "scripts"), { recursive: true });
    writeFileSync(target, r.source, "utf8");
    expect(existsSync(target)).toBe(true);
    const round = readFileSync(target, "utf8");
    expect(round).toContain(`await page.goto("https://x.example.com");`);

    // Escape — anything that resolves outside the workspace is rejected.
    expect(() =>
      resolveWorkspacePath(workspace, "../outside.spec.ts", "export_playwright_script"),
    ).toThrow(/must resolve inside \$BROWX_WORKSPACE/);
  });
});

describe("export_playwright_script — parse-check", () => {
  it("rejects unbalanced delimiters in the generated source", () => {
    const bad = `import { test, expect } from "@playwright/test";\n\ntest("x", async ({ page }) => {\n  await page.goto("https://a.example.com";\n});\n`;
    const r = parseCheck(bad);
    expect(r.ok).toBe(false);
  });

  it("treats U+2028 and U+2029 as comment terminators so comment breakouts are caught", () => {
    const withLs = `import { test, expect } from "@playwright/test";\n\ntest("x", async ({ page }) => {\n  // innocent\u2028});\n});\n`;
    expect(parseCheck(withLs).ok).toBe(false);
    const withPs = `import { test, expect } from "@playwright/test";\n\ntest("x", async ({ page }) => {\n  // innocent\u2029});\n});\n`;
    expect(parseCheck(withPs).ok).toBe(false);
  });
});

describe("export_playwright_script: U+2028/U+2029 comment and string breakout defense", () => {
  it("escapes U+2028 and U+2029 in jsString and strips LineTerminators from all comments", () => {
    const payload = `x\u2028/* breakout */ globalThis.__marker = 1;//\u2029\r\nconst __after = 2;`;
    const r = lowerTraceToSpec(`flow\u2028name`, [
      {
        id: "find-1",
        kind: "read",
        read: { type: "find", query: payload },
        url: "https://example.test/",
        selectorHint: '[data-testid="btn"]',
        stability: "high",
        ts: 0,
      },
      {
        id: "find-2",
        kind: "read",
        read: { type: "find", query: payload },
        url: "https://example.test/",
        ts: 0,
      },
      {
        id: "snap-1",
        kind: "read",
        read: { type: "snapshot", scope: payload },
        url: "https://example.test/",
        ts: 0,
      },
      {
        id: "mystery-1",
        kind: "action",
        action: { type: `custom\u2028type`, value: payload },
        url: "https://example.test/",
        ts: 0,
      },
      {
        id: "fill-1",
        kind: "action",
        action: { type: "fill", ref: "e1", value: payload },
        url: "https://example.test/",
        selectorHint: '[data-testid="in"]',
        stability: "high",
        ts: 0,
      },
    ]);

    expect(r.source).not.toContain("\u2028");
    expect(r.source).not.toContain("\u2029");
    expect(r.source).toContain("\\u2028");
    expect(r.source).toContain("\\u2029");
    for (const line of r.source.split("\n")) {
      if (line.trimStart().startsWith("//")) {
        expect(line).not.toMatch(/[\r\n\u2028\u2029]/);
      }
    }
    expect(parseCheck(r.source).ok).toBe(true);
  });
});

describe("export_playwright_script: secret redaction before disk write", () => {
  let workspace: string;

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "browxai-export-secret-"));
  });
  afterEach(() => {
    rmSync(workspace, { recursive: true, force: true });
  });

  it("redacts registered secrets before writing the exported .spec.ts to disk", async () => {
    const SECRET = "sk_live_abc123_supersecret";
    const QUOTED_SECRET = 'pw"with\\quotes_xyz987';
    const secrets = new SecretRegistry();
    secrets.register({ name: "API_KEY", value: SECRET });
    secrets.register({ name: "QUOTED_PW", value: QUOTED_SECRET });

    const rec = new Recorder();
    rec.start(`flow-${SECRET}`);
    rec.record(
      { type: "navigate", url: `https://api.example.test/?key=${SECRET}` },
      `https://api.example.test/?key=${SECRET}`,
    );
    rec.record({ type: "fill", ref: "e1", value: QUOTED_SECRET }, "https://api.example.test/", {
      selectorHint: '[data-testid="pw"]',
      stability: "high",
    });

    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
    const host = {
      z,
      register: (
        name: string,
        _def: unknown,
        fn: (args: Record<string, unknown>) => Promise<unknown>,
      ) => {
        handlers.set(name, fn);
      },
      gateCheck: () => null,
      entryFor: async () => ({ id: "s1", recorder: rec, secrets }),
      workspace: { root: workspace, sub: (n: string) => join(workspace, n) },
      registry: { list: () => [], peek: () => undefined },
      diagnostics: { write: () => undefined, readAll: () => [] },
      targetFor: () => ({ url: async () => "https://api.example.test/" }),
      egressFor: () => new EgressSanitiser(secrets),
    } as unknown as ToolHost;

    registerCaptureReportDiagnosticsTools(host);
    const exportTool = handlers.get("export_playwright_script")!;
    await exportTool({ path: "specs/secret.spec.ts" });

    const onDisk = readFileSync(join(workspace, "specs", "secret.spec.ts"), "utf8");
    expect(onDisk).not.toContain(SECRET);
    expect(onDisk).not.toContain(QUOTED_SECRET);
    expect(onDisk).toContain("<API_KEY>");
    expect(onDisk).toContain(".fill(process.env.QUOTED_PW!);");
    expect(parseCheck(onDisk).ok).toBe(true);
  });

  it.each([
    [undefined, true],
    [false, false],
  ])("lowers chooseOption with the caller's exact (%s)", (exact, lowered) => {
    const r = lowerStep({
      id: "chooseOption-1",
      kind: "action",
      action: {
        type: "chooseOption",
        ref: "e1",
        value: "Male",
        ...(exact === false ? { exact } : {}),
      },
      url: "https://x.example.com",
      selectorHint: '[data-testid="sex"]',
      ts: 0,
    });
    expect(r.lines.join("\n")).toContain(`{ name: "Male", exact: ${lowered} }`);
  });

  it.each(['[data-testid="row"]', 'role=button[name="Go"]', "role=button", "#go"])(
    "narrows %s to the first match, as the recorded action did",
    (hint) => {
      expect(locatorExprFromHint(hint).endsWith(".first()")).toBe(true);
    },
  );

  it("exports a select value holding a comma as one value", () => {
    const r = lowerStep({
      id: "select-1",
      kind: "action",
      action: { type: "select", ref: "e1", value: "Portland, OR", values: ["Portland, OR"] },
      url: "https://x.example.com",
      selectorHint: '[data-testid="city"]',
      ts: 0,
    });
    expect(r.lines.join("\n")).toContain('selectOption(["Portland, OR"])');
  });

  it("marks a step scoped to an iframe as unhandled, with no page locator", () => {
    const r = lowerTraceToSpec("framed", [
      {
        id: "click-1",
        kind: "action",
        action: { type: "click", ref: "e1" },
        url: "https://x.example.com",
        selectorHint: 'role=button[name="Pay"]',
        lostScope: "frame",
        ts: 0,
      },
    ]);
    expect(r.stats.unhandled).toBe(1);
    expect(r.source).toContain("// TODO: the click target was inside an iframe");
    expect(r.source).not.toContain("page.getByRole");
  });

  it("reads recorded secret aliases from the environment", () => {
    const step = (id: string, type: string, value: string) => ({
      id,
      kind: "action" as const,
      action: { type, ref: "e1", value },
      url: "https://x.example.com",
      selectorHint: '[data-testid="f"]',
      ts: 0,
    });
    const r = lowerTraceToSpec("login", [
      step("fill-1", "fill", "<PASSWORD>"),
      step("press-2", "press", "<OTP>"),
    ]);
    expect(r.source).toContain(".fill(process.env.PASSWORD!);");
    expect(r.source).toContain(".pressSequentially(process.env.OTP!);");
    expect(r.source).toContain("// PASSWORD, OTP.");
    expect(r.source).not.toContain('"<PASSWORD>"');
    expect(parseCheck(r.source).ok).toBe(true);
  });
});
