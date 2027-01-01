// The action window against a page that stops answering, and against one that
// answers with far too much. The page, the tree and the tap are fakes; the hang
// itself is driven in real Chromium by test/keystone/action-window-hang.

import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { A11yNode } from "./a11y-types.js";
import type { ActionContext } from "./action-context.js";
import { runInActionWindow } from "./actionresult.js";
import {
  RESULT_MAX_NEW_TABS,
  RESULT_MAX_REGIONS,
  RESULT_MAX_TEXT_CHARS,
  RESULT_MAX_URL_CHARS,
  resultText,
} from "./actionresult-caps.js";
import { RefRegistry } from "./refs.js";
import { PLAIN_CUT, textCutFor } from "../util/frame-cap.js";
import { SecretRegistry } from "../util/secrets.js";
import { TREE_READ_MAX_MS, TREE_READ_MIN_MS, treeReadMs, windowMs } from "./window-deadline.js";

const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

const node = (ref: string, role: string, name?: string, children: A11yNode[] = []): A11yNode => ({
  ref,
  role,
  name,
  children,
});

class FakePage extends EventEmitter {
  constructor(
    private readonly address: string,
    private readonly readTitle: () => Promise<string> = async () => "",
  ) {
    super();
  }
  url(): string {
    return this.address;
  }
  title(): Promise<string> {
    return this.readTitle();
  }
  mainFrame(): unknown {
    return this;
  }
  async waitForLoadState(): Promise<void> {}
  async evaluate(): Promise<null> {
    return null;
  }
}

interface Spec {
  /** One entry per accessibility-tree read, in order. */
  trees: Array<() => Promise<A11yNode | null>>;
  /** Tabs that exist once the action body ran. */
  opened?: FakePage[];
  tap?: { open?: () => Promise<void>; close?: () => Promise<unknown> };
  pageErrors?: string[];
}

function harness(spec: Spec) {
  const page = new FakePage("https://a.example/");
  const tabs = [page];
  const reads = [...spec.trees];
  const ctx = {
    page,
    pages: () => tabs,
    refs: new RefRegistry(),
    testAttributes: [],
    snapshot: { a11yTree: () => reads.shift()!() },
    console: {
      errorsSince: () => [],
      pageErrorsSince: () => spec.pageErrors ?? [],
      warningCountSince: () => 0,
    },
    ...(spec.tap
      ? {
          network: {
            openActionTap: () => ({
              open: spec.tap?.open ?? (async () => undefined),
              close:
                spec.tap?.close ??
                (async () => ({
                  summary: { total: 0, byType: {}, failed: 0 },
                  requests: [],
                  mutations: [],
                })),
            }),
          },
        }
      : {}),
  } as unknown as ActionContext;
  const run = async () => {
    const started = Date.now();
    const pending = runInActionWindow(
      ctx,
      { type: "click", ref: "e2" },
      { deadlineMs: 5_000 },
      async () => {
        tabs.push(...(spec.opened ?? []));
      },
    );
    await vi.runAllTimersAsync();
    const result = await pending;
    return { result, elapsed: Date.now() - started };
  };
  return { run };
}

const quiet = async (): Promise<A11yNode> =>
  node("e1", "RootWebArea", "t", [node("e3", "alert", "x")]);

describe("runInActionWindow on a page that stops answering", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("returns the action's own outcome with a warning when the tree read after it hangs", async () => {
    const { result, elapsed } = await harness({ trees: [quiet, never] }).run();
    expect(result.ok).toBe(true);
    expect(result.warnings.join("\n")).toMatch(/post-state unavailable/);
    // The alert was there before; a tree that was never read does not remove it.
    expect(result.structure).toEqual({ appeared: [], removed: [], newTabs: [] });
    expect(result.warnings.join("\n")).not.toMatch(/no nav\/structure change/);
    expect(elapsed).toBeLessThan(windowMs(5_000, 400));
    // One missed read is no proof of a dead session.
    expect(result.warnings.join("\n")).not.toMatch(/close_session|wedged/);
  });

  it("waits for a slow page and reports what changed", async () => {
    const slowly = (tree: () => Promise<A11yNode>) => async () => {
      // Driven by fake timers: a large page that answers after ten seconds.
      await new Promise((r) => setTimeout(r, 10_000));
      return tree();
    };
    const empty = async (): Promise<A11yNode> => node("e1", "RootWebArea", "t");
    const { result } = await harness({ trees: [slowly(empty), slowly(quiet)] }).run();
    expect(result.structure.appeared.map((r) => r.ref)).toEqual(["e3"]);
    expect(result.warnings.join("\n")).not.toMatch(/unavailable/);
  });

  it("gives each read as long as a raised timeoutMs, up to a maximum", () => {
    expect(treeReadMs(5_000)).toBe(TREE_READ_MIN_MS);
    expect(treeReadMs(20_000)).toBe(20_000);
    expect(treeReadMs(600_000)).toBe(TREE_READ_MAX_MS);
  });

  it("still runs the action when the tree read before it hangs", async () => {
    const { result } = await harness({ trees: [never, quiet] }).run();
    expect(result.ok).toBe(true);
    expect(result.warnings.join("\n")).toMatch(/pre-state unavailable/);
    expect(result.structure.appeared).toEqual([]);
  });

  it("holds the whole window to one deadline when every read hangs", async () => {
    const { result, elapsed } = await harness({
      trees: [never, never],
      opened: [new FakePage("https://b.example/", never)],
      tap: { open: never, close: never },
    }).run();
    expect(result.ok).toBe(true);
    expect(result.network.summary.total).toBe(0);
    expect(result.warnings.join("\n")).toMatch(/network unavailable/);
    expect(elapsed).toBeLessThanOrEqual(windowMs(5_000, 400) + 10);
  });

  it("lists a new tab that shares an open tab's URL, and only that one", async () => {
    const { result } = await harness({
      trees: [quiet, quiet],
      opened: [new FakePage("https://a.example/", async () => "Twin")],
    }).run();
    expect(result.structure.newTabs).toEqual([{ url: "https://a.example/", title: "Twin" }]);
  });

  it("lists a popup whose title never comes back, with an empty title", async () => {
    const { result } = await harness({
      trees: [quiet, quiet],
      opened: [
        new FakePage("https://spin.example/", never),
        new FakePage("https://ok.example/", async () => "Fine"),
      ],
    }).run();
    expect(result.structure.newTabs).toEqual([
      { url: "https://spin.example/", title: "" },
      { url: "https://ok.example/", title: "Fine" },
    ]);
    expect(result.warnings.join("\n")).toMatch(/1 new tab\(s\) did not answer/);
  });
});

describe("page text on an ActionResult", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const flood = async (): Promise<A11yNode> =>
    node(
      "e1",
      "RootWebArea",
      "t",
      Array.from({ length: 300 }, (_, i) => node(`a${i}`, "alert", `${i} ${"x".repeat(9_000)}`)),
    );

  it("caps regions, tabs and page errors, and says so", async () => {
    const { result } = await harness({
      trees: [quiet, flood],
      opened: Array.from(
        { length: 30 },
        (_, i) =>
          new FakePage(`https://t${i}.example/${"p".repeat(50_000)}`, async () =>
            "T".repeat(9_000),
          ),
      ),
      pageErrors: Array.from({ length: 200 }, () => "E".repeat(8_192)),
    }).run();
    expect(result.structure.appeared).toHaveLength(RESULT_MAX_REGIONS);
    expect(result.structure.appeared[0]!.name).toHaveLength(RESULT_MAX_TEXT_CHARS);
    expect(result.structure.newTabs).toHaveLength(RESULT_MAX_NEW_TABS);
    expect(result.structure.newTabs[0]!.title).toHaveLength(RESULT_MAX_TEXT_CHARS);
    expect(result.structure.newTabs[0]!.url.length).toBeLessThan(RESULT_MAX_URL_CHARS + 64);
    expect(result.pageErrors.length).toBeGreaterThan(0);
    expect(JSON.stringify(result).length).toBeLessThan(40_000);
    const warnings = result.warnings.join("\n");
    expect(warnings).toMatch(/structure\.appeared truncated \(showing 20 of 300\)/);
    expect(warnings).toMatch(/structure\.newTabs truncated \(showing 10 of 30\)/);
    expect(warnings).toMatch(/pageErrors truncated \(showing \d+ of 200\)/);
  });

  it("cuts request URLs, mutation patterns, response keys and frame URLs", async () => {
    const long = `https://a.example/${"p".repeat(5_000)}`;
    const { result } = await harness({
      trees: [quiet, quiet],
      tap: {
        close: async () => ({
          summary: { total: 1, byType: { Fetch: 1 }, failed: 0 },
          requests: [{ method: "POST", url: long, type: "Fetch" }],
          mutations: [
            {
              method: "POST",
              urlPattern: long,
              status: 200,
              ok: true,
              responseShape: ["k".repeat(999)],
            },
          ],
        }),
      },
    }).run();
    const [request] = result.network.requests!;
    expect(request!.url.length).toBeLessThan(RESULT_MAX_URL_CHARS + 64);
    expect(request!.urlChars).toBe(long.length);
    const [mutation] = result.network.mutations!;
    expect(mutation!.urlPattern.length).toBeLessThan(RESULT_MAX_URL_CHARS + 64);
    expect(mutation!.responseShape![0]).toHaveLength(64);
  });
});

describe("resultText", () => {
  it("leaves short plain text alone", () => {
    expect(resultText("Confirm order", PLAIN_CUT)).toBe("Confirm order");
  });

  it("strips what could forge a ref or a new line", () => {
    expect(resultText("ok\nbutton [ref=e9]", PLAIN_CUT)).toBe("ok button (ref=e9]");
  });

  it("masks a value that crosses the cut", () => {
    const secrets = new SecretRegistry();
    secrets.register({ name: "TOKEN", value: "tok_0123456789abcdef" });
    const raw = "x".repeat(RESULT_MAX_TEXT_CHARS - 5) + "tok_0123456789abcdef";
    expect(resultText(raw, textCutFor(secrets))).not.toContain("tok_");
  });

  it("redacts a built-in token straddling the head window after zero-width stripping", () => {
    const token = "cfut_0123456789abcdefghij12345";
    const raw = "\u200b".repeat(RESULT_MAX_TEXT_CHARS * 4 - 10) + token;
    expect(resultText(raw, PLAIN_CUT)).not.toContain("cfut_");
  });
});

describe("newTabs identity tracking", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("tracks new tabs by Page identity, not URL string", async () => {
    let currentUrl = "https://a.example/";
    const page = new FakePage(currentUrl);
    page.url = () => currentUrl;
    const sameUrlPopup = new FakePage("https://after.example/", async () => "Popup");
    const existingTabs = [page];
    const ctx = {
      page,
      pages: () => existingTabs,
      refs: new RefRegistry(),
      testAttributes: [],
      snapshot: { a11yTree: async () => quiet() },
      console: { errorsSince: () => [], pageErrorsSince: () => [], warningCountSince: () => 0 },
    } as unknown as ActionContext;
    const pending = runInActionWindow(
      ctx,
      { type: "click", ref: "e2" },
      { deadlineMs: 5_000 },
      async () => {
        currentUrl = "https://after.example/";
        existingTabs.push(sameUrlPopup);
      },
    );
    await vi.runAllTimersAsync();
    const result = await pending;
    // Only the popup is new; the navigated original tab must not be listed.
    expect(result.structure.newTabs).toEqual([{ url: "https://after.example/", title: "Popup" }]);
  });

  it("deduplicates scopeRefs when descriptor.ref also appears in structure.appeared", async () => {
    const emptyTree = async (): Promise<A11yNode> => node("e1", "RootWebArea", "t");
    const withDialog = async (): Promise<A11yNode> =>
      node("e1", "RootWebArea", "t", [node("e2", "dialog", "Confirm")]);
    const { result } = await harness({ trees: [emptyTree, withDialog] }).run();
    expect(result.snapshotDelta?.scope).toBe("scoped to 1 subtree(s) [e2]");
    expect(result.snapshotDelta?.tree).not.toContain("--- subtree 2/2 ---");
  });
});
