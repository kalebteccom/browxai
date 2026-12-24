// The example replay panels under examples/replay-panels/ (RFC 0007 phase 4):
// each assembles into a manifest the schema accepts, the default player carries
// the element panel, and each panel's script renders what it should over a log,
// run in a node `vm` against a small fake DOM. A real browser running the
// built player is covered by test/keystone/replay-player.keystone.test.ts.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { embedPanels, panelFingerprint, readPanels } from "../../src/replay/panel-loader.js";
import type { PanelManifest } from "../../src/replay/panel-manifest.js";
import {
  buildPlayerHtml,
  DEFAULT_PANEL_IDS,
  loadExamplePanels,
  loadPanelDirectory,
  PANELS_DIR,
} from "../../scripts/build-replay-player.js";

class FakeNode {
  className = "";
  type = "";
  tabIndex = -1;
  textContent = "";
  dataset: Record<string, string> = {};
  children: FakeNode[] = [];
  attrs = new Map<string, string>();
  handlers = new Map<string, Array<() => void>>();
  scrolled = 0;
  constructor(readonly tag: string) {}
  append(...nodes: FakeNode[]): void {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: FakeNode[]): void {
    this.children = [...nodes];
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  toggleAttribute(name: string, force: boolean): void {
    if (force) this.attrs.set(name, "");
    else this.attrs.delete(name);
  }
  addEventListener(type: string, fn: () => void): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn]);
  }
  scrollIntoView(): void {
    this.scrolled += 1;
  }
  click(): void {
    for (const fn of this.handlers.get("click") ?? []) fn();
  }
  all(className: string): FakeNode[] {
    const out: FakeNode[] = [];
    const walk = (n: FakeNode): void => {
      if (n.className.split(" ").includes(className)) out.push(n);
      n.children.forEach(walk);
    };
    walk(this);
    return out;
  }
}

interface PanelDef {
  eventTypes: string[];
  mount(root: FakeNode, api: unknown): void;
}

function load(manifest: PanelManifest): PanelDef {
  let def: PanelDef | undefined;
  const context = {
    registerPanel: (d: PanelDef) => {
      def = d;
    },
    document: { createElement: (tag: string) => new FakeNode(tag) },
  };
  createContext(context);
  runInContext(manifest.entry.script, context);
  if (!def) throw new Error(`${manifest.id} did not call registerPanel`);
  return def;
}

/** What the player hands a mounted panel: the events of the declared types, and
 *  a way to push the playhead at it. */
function harness(events: Record<string, unknown[]>): {
  api: unknown;
  seek: (t: number) => void;
  root: FakeNode;
} {
  const handlers: Array<(t: number) => void> = [];
  return {
    root: new FakeNode("div"),
    api: {
      events: (type: string) => events[type] ?? [],
      onSeek: (fn: (t: number) => void) => handlers.push(fn),
    },
    seek: (t) => handlers.forEach((fn) => fn(t)),
  };
}

describe("example panels", () => {
  it("assemble from their source directories into valid manifests", async () => {
    const panels = await loadExamplePanels();
    expect(panels.map((p) => p.id)).toEqual(["element-targets", "response-times"]);
    for (const p of panels) {
      expect(p.entry.script.length).toBeGreaterThan(0);
      expect(p.entry.style?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it("stop the build for a directory with no script", async () => {
    await expect(loadPanelDirectory(join(PANELS_DIR, "does-not-exist"))).rejects.toThrow(
      /needs a panel\.json and a panel\.js/,
    );
  });

  it("stop the build, with the reason, for a script the schema refuses", async () => {
    const dir = mkdtempSync(join(tmpdir(), "browx-panel-"));
    try {
      const good = readFileSync(join(PANELS_DIR, "response-times", "panel.json"), "utf8");
      writeFileSync(join(dir, "panel.json"), good);
      writeFileSync(join(dir, "panel.js"), "fetch('/leak');");
      await expect(loadPanelDirectory(dir)).rejects.toThrow(/entry\.script: calls fetch\(\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the default player", () => {
  it("carries the element panel, validated again on read, and not the other example", async () => {
    const html = await buildPlayerHtml();
    expect(html).not.toContain("__BROWX_");
    expect(html).not.toContain("__PLAYER_PANELS__");
    const slot = html.match(/id="browx-panels">([\s\S]*?)<\/script>/);
    const set = readPanels(slot?.[1] ?? "");
    expect(set.refused).toEqual([]);
    expect(set.panels.map((p) => p.id)).toEqual([...DEFAULT_PANEL_IDS]);
    expect(DEFAULT_PANEL_IDS).toEqual(["element-targets"]);
  });

  it("pins the fingerprint of the element panel, and only that one, into the bundle", async () => {
    const html = await buildPlayerHtml();
    expect(html).not.toContain("__FIRST_PARTY_FINGERPRINTS__");
    const examples = await loadExamplePanels();
    for (const panel of examples) {
      const pinned = html.includes(panelFingerprint(panel));
      expect(pinned, panel.id).toBe(DEFAULT_PANEL_IDS.includes(panel.id));
    }
  });

  it("does not pin a panel that is only embedded afterwards", async () => {
    const extra = (await loadExamplePanels()).find((p) => p.id === "response-times");
    if (!extra) throw new Error("the response-times example is missing");
    const first = await buildPlayerHtml();
    const embedded = embedPanels(first, [extra]);
    const slotless = embedded.replace(/id="browx-panels">[\s\S]*?<\/script>/, "");
    expect(slotless).not.toContain(panelFingerprint(extra));
  });

  it("adds a panel the caller passes, after the default", async () => {
    const extra = (await loadExamplePanels()).find((p) => p.id === "response-times");
    if (!extra) throw new Error("the response-times example is missing");
    const html = await buildPlayerHtml({ extraPanels: [extra] });
    const slot = html.match(/id="browx-panels">([\s\S]*?)<\/script>/);
    expect(readPanels(slot?.[1] ?? "").panels.map((p) => p.id)).toEqual([
      "element-targets",
      "response-times",
    ]);
  });

  it("keeps the player's own markup free of src and href", async () => {
    const html = await buildPlayerHtml();
    const markup = html
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      // The one allowed href: it names no resource.
      .replace('<base href="about:blank" />', "");
    expect(markup).not.toMatch(/\s(?:src|href)\s*=/);
  });
});

describe("element-targets panel", () => {
  const manifest = async (): Promise<PanelManifest> =>
    loadPanelDirectory(join(PANELS_DIR, "element-targets"));

  const call = (t: number, tool: string, target?: unknown): unknown => ({
    t,
    type: "action/call",
    v: 1,
    payload: { tool, args: {}, ...(target !== undefined ? { target } : {}) },
  });

  it("lists only actions that carry a target, in order, and marks the row at the playhead", async () => {
    const def = load(await manifest());
    const h = harness({
      "action/call": [
        call(100, "navigate"),
        call(1200, "click", { selector: '[data-testid="save"]', bbox: [10.4, 20, 80, 24] }),
        call(2500, "fill", { ref: "e7" }),
      ],
    });
    def.mount(h.root, h.api);
    const rows = h.root.all("target-row");
    expect(rows.map((r) => r.dataset.t)).toEqual(["1200", "2500"]);
    expect(rows[0]?.children.map((c) => c.textContent)).toEqual([
      "1.20 s",
      "click",
      '[data-testid="save"]',
    ]);
    expect(rows[1]?.children[2]?.textContent).toBe("e7");

    h.seek(0);
    expect(rows.every((r) => !r.attrs.has("data-past") && !r.attrs.has("aria-current"))).toBe(true);
    h.seek(1500);
    expect(rows[0]?.attrs.has("data-past")).toBe(true);
    expect(rows[0]?.attrs.get("aria-current")).toBe("true");
    expect(rows[1]?.attrs.has("data-past")).toBe(false);
    h.seek(3000);
    expect(rows[0]?.attrs.has("aria-current")).toBe(false);
    expect(rows[1]?.attrs.get("aria-current")).toBe("true");
  });

  it("shows the selected target in full in the details pane", async () => {
    const def = load(await manifest());
    const h = harness({
      "action/call": [
        call(1200, "click", { selector: "#save", ref: "e3", bbox: [10.4, 20, 80, 24] }),
      ],
    });
    def.mount(h.root, h.api);
    const row = h.root.all("target-row")[0];
    row?.click();
    expect(row?.attrs.get("aria-pressed")).toBe("true");
    const details = h.root.all("details")[0];
    const terms = details?.children.map((c) => c.textContent);
    expect(terms).toEqual([
      "Action",
      "click",
      "Time",
      "1.20 s",
      "Selector",
      "#save",
      "Ref",
      "e3",
      "Box (x, y, width, height)",
      "10, 20, 80, 24",
    ]);
  });

  it("says so when no action had a target, and renders nothing else", async () => {
    const def = load(await manifest());
    const h = harness({ "action/call": [call(100, "navigate")] });
    def.mount(h.root, h.api);
    expect(h.root.all("empty")[0]?.textContent).toBe(
      "No action in this artifact targeted an element.",
    );
    expect(h.root.all("target-row")).toHaveLength(0);
  });

  it("reads a target as text, never as markup", async () => {
    const def = load(await manifest());
    const hostile = '<img src=x onerror="alert(1)">';
    const h = harness({ "action/call": [call(10, "click", { selector: hostile })] });
    def.mount(h.root, h.api);
    expect(h.root.all("target-row")[0]?.children[2]?.textContent).toBe(hostile);
  });
});

describe("response-times panel", () => {
  it("lists responses with status and url and dims the ones already played", async () => {
    const def = load(await loadPanelDirectory(join(PANELS_DIR, "response-times")));
    const h = harness({
      "net/response": [
        { t: 500, payload: { response: { status: 200, url: "https://a.test/x" } } },
        { t: 1500, payload: { response: { status: 404, url: "https://a.test/y" } } },
        { t: 2500, payload: {} },
      ],
    });
    def.mount(h.root, h.api);
    const rows = h.root.all("response-row");
    expect(rows.map((r) => r.children.map((c) => c.textContent))).toEqual([
      ["0.50 s", "200", "https://a.test/x"],
      ["1.50 s", "404", "https://a.test/y"],
      ["2.50 s", "-", "(no url)"],
    ]);
    h.seek(1000);
    expect(rows.map((r) => r.attrs.has("data-past"))).toEqual([true, false, false]);
  });

  it("shows an empty state over a log with no responses", async () => {
    const def = load(await loadPanelDirectory(join(PANELS_DIR, "response-times")));
    const h = harness({});
    def.mount(h.root, h.api);
    expect(h.root.all("empty")[0]?.textContent).toBe("No responses in this artifact.");
  });
});

describe("the example sources", () => {
  it("carry no em or en dash", () => {
    for (const id of ["element-targets", "response-times"]) {
      for (const file of ["panel.json", "panel.js", "panel.css"]) {
        const text = readFileSync(join(PANELS_DIR, id, file), "utf8");
        expect(text, `${id}/${file}`).not.toMatch(new RegExp("[\\u2013\\u2014]"));
      }
    }
  });
});
