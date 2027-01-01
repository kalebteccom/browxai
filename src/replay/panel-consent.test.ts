// The consent step before a third-party replay panel runs (RFC 0007 phase 4):
// what the confirmation says, how the dialog behaves (default focus on Cancel,
// Escape declines), and the intake flow around it, which must send nothing to a
// panel, and build no frame for it, until the reviewer has said yes.

import { describe, expect, it } from "vitest";
import {
  panelFingerprint,
  PANEL_LOAD_LIMITS,
  isFirstParty,
  panelFileSizeError,
  serializePanels,
} from "./panel-loader.js";
import { parsePanelManifest, PANEL_MANIFEST_LIMITS, type PanelManifest } from "./panel-manifest.js";
import { createPanelIntake, type IntakeFile } from "./player/panel-intake.js";
import {
  askConsent,
  CONSENT_TEXT,
  consentSummary,
  reviewPanels,
} from "./player/panels/panel-consent.js";
import type { PanelDef } from "./player/panels/panel-host.js";

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function manifest(id: string, overrides: Record<string, unknown> = {}): PanelManifest {
  const result = parsePanelManifest({
    manifestVersion: 1,
    id,
    title: `Panel ${id}`,
    version: "2.1.0",
    author: "Example Author",
    data: { eventTypes: ["net/response", "console/message"], minTier: "replay" },
    extensionPoints: ["list"],
    entry: { script: `registerPanel({ id: '${id}', mount() {} });` },
    ...overrides,
  });
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.manifest;
}

describe("the manifest author field", () => {
  it("is optional, one line and capped", () => {
    expect(manifest("aa", { author: undefined }).author).toBeUndefined();
    for (const bad of ["", "two\nlines", "x".repeat(PANEL_MANIFEST_LIMITS.authorMax + 1)]) {
      const result = parsePanelManifest({
        manifestVersion: 1,
        id: "bad-author",
        title: "T",
        version: "1.0.0",
        author: bad,
        data: { eventTypes: ["net/response"], minTier: "replay" },
        extensionPoints: ["list"],
        entry: { script: "registerPanel({});" },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors[0]).toMatch(/^author:/);
    }
  });

  it("is scanned like the other text fields", () => {
    const result = parsePanelManifest({
      ...manifest("xx"),
      author: "see https://example.test",
    });
    expect(result.ok).toBe(false);
  });
});

describe("first-party identity", () => {
  it("is a fingerprint of the whole manifest, so a changed script is another panel", () => {
    const original = manifest("trusted");
    const pinned = [panelFingerprint(original)];
    expect(isFirstParty(original, pinned)).toBe(true);
    expect(
      isFirstParty(
        manifest("trusted", { entry: { script: "registerPanel({ id: 'x' });" } }),
        pinned,
      ),
    ).toBe(false);
    expect(isFirstParty({ ...original, title: "Another title" }, pinned)).toBe(false);
    expect(
      isFirstParty({ ...original, data: { ...original.data, eventTypes: ["page/error"] } }, pinned),
    ).toBe(false);
  });

  it("does not depend on the key order of the file a panel came from", () => {
    const a = manifest("order");
    const reordered = JSON.parse(
      JSON.stringify(Object.fromEntries(Object.entries(a).reverse())),
    ) as unknown;
    const parsed = parsePanelManifest(reordered);
    expect(parsed.ok && panelFingerprint(parsed.manifest)).toBe(panelFingerprint(a));
  });

  it("is refused for a file over the size cap before the file is read", () => {
    expect(panelFileSizeError(PANEL_LOAD_LIMITS.manifestTextBytes)).toBeUndefined();
    expect(panelFileSizeError(PANEL_LOAD_LIMITS.manifestTextBytes + 1)).toContain("byte limit");
  });
});

describe("consentSummary", () => {
  const summary = consentSummary(manifest("probe"));

  it("names the panel, its author and version, what it reads and the tier it needs", () => {
    expect(summary.title).toBe('Run the panel "Panel probe"?');
    expect(summary.rows).toEqual([
      ["Author", "Example Author"],
      ["Version", "2.1.0"],
      ["Event types it reads", "net/response, console/message"],
      ["Capture tier it needs", "replay or higher"],
    ]);
  });

  it("says plainly what the panel can see, when it receives events, and the sandbox limits", () => {
    const text = summary.paragraphs.join(" ");
    expect(text).toContain("not part of browxai");
    expect(text).toContain("every recorded event of those types");
    expect(text).toContain("secrets already masked");
    expect(text).toContain("as soon as you select Run panel, for this replay only");
    expect(text).toContain("blocks network requests");
    expect(text).toContain("DNS lookups or WebRTC");
    expect(text).toContain("trust where it came from");
  });

  it("lists timeline capabilities when seek-on-select or playhead-marker are declared", () => {
    const both = consentSummary(
      manifest("both", { extensionPoints: ["list", "seek-on-select", "playhead-marker"] }),
    );
    expect(both.rows.at(-1)).toEqual([
      "Timeline actions",
      "Can jump the timeline playhead; Draws markers on the timeline",
    ]);
    const seekOnly = consentSummary(
      manifest("seek", { extensionPoints: ["list", "seek-on-select"] }),
    );
    expect(seekOnly.rows.at(-1)).toEqual(["Timeline actions", "Can jump the timeline playhead"]);
    const markerOnly = consentSummary(
      manifest("marker", { extensionPoints: ["list", "playhead-marker"] }),
    );
    expect(markerOnly.rows.at(-1)).toEqual(["Timeline actions", "Draws markers on the timeline"]);
  });

  it("says so when the manifest names no author, and has no dash or tracker id in its wording", () => {
    const anonymous = consentSummary(manifest("anon", { author: undefined }));
    expect(anonymous.rows[0]).toEqual(["Author", "not stated"]);
    const all = JSON.stringify([CONSENT_TEXT, summary]);
    expect(all).not.toMatch(new RegExp("[\\u2013\\u2014]"));
  });
});

// ── The dialog ──────────────────────────────────────────────────────────────

class FakeNode {
  className = "";
  textContent = "";
  id = "";
  type = "";
  tag: string;
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  children: FakeNode[] = [];
  handlers = new Map<string, Array<() => void>>();
  removed = false;
  modal = false;
  constructor(tag: string) {
    this.tag = tag;
  }
  append(...nodes: FakeNode[]): void {
    this.children.push(...nodes);
  }
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }
  addEventListener(type: string, fn: () => void): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), fn]);
  }
  fire(type: string): void {
    for (const fn of this.handlers.get(type) ?? []) fn();
  }
  showModal(): void {
    this.modal = true;
  }
  close(): void {
    this.fire("close");
  }
  remove(): void {
    this.removed = true;
  }
  focus(): void {
    focused = this.className;
  }
  find(className: string): FakeNode | undefined {
    if (this.className.split(" ").includes(className)) return this;
    for (const child of this.children) {
      const hit = child.find(className);
      if (hit) return hit;
    }
    return undefined;
  }
}

let focused: string | undefined;

function withDom<T>(run: (body: FakeNode) => T): T {
  const g = globalThis as Record<string, unknown>;
  const saved = g.document;
  const body = new FakeNode("body");
  focused = undefined;
  g.document = { createElement: (tag: string) => new FakeNode(tag), body };
  const restore = (): void => {
    if (saved === undefined) delete g.document;
    else g.document = saved;
  };
  let result: T;
  try {
    result = run(body);
  } catch (err) {
    restore();
    throw err;
  }
  // An async body keeps the fake document until it settles.
  if (result instanceof Promise) {
    return result.finally(restore) as T;
  }
  restore();
  return result;
}

describe("askConsent", () => {
  it("opens a modal dialog with the confirmation and puts the focus on Cancel", () => {
    withDom((body) => {
      void askConsent(manifest("probe"));
      const dialog = body.children[0] as FakeNode;
      expect(dialog.tag).toBe("dialog");
      expect(dialog.modal).toBe(true);
      expect(dialog.find("panel-consent-title")?.textContent).toBe('Run the panel "Panel probe"?');
      expect(dialog.attrs["aria-labelledby"]).toBe("panel-consent-title");
      const describedBy = (dialog.attrs["aria-describedby"] ?? "").split(" ");
      expect(describedBy).toHaveLength(3);
      const paragraphIds = dialog.children
        .filter((c) => c.className === "panel-consent-text")
        .map((c) => c.id);
      expect(describedBy).toEqual(paragraphIds);
      expect(focused).toBe(dialog.find("panel-consent-cancel")?.className);
      expect(dialog.find("panel-consent-cancel")?.textContent).toBe("Cancel");
      expect(dialog.find("panel-consent-run")?.textContent).toBe("Run panel");
    });
  });

  it("resolves true only for the Run button", async () => {
    await withDom(async (body) => {
      const answer = askConsent(manifest("probe"));
      const dialog = body.children[0] as FakeNode;
      dialog.find("panel-consent-run")?.fire("click");
      expect(await answer).toBe(true);
      expect(dialog.removed).toBe(true);
    });
  });

  it("resolves false for Cancel and for a dialog closed any other way, such as Escape", async () => {
    await withDom(async (body) => {
      const cancelled = askConsent(manifest("aa"));
      (body.children[0] as FakeNode).find("panel-consent-cancel")?.fire("click");
      expect(await cancelled).toBe(false);

      const escaped = askConsent(manifest("bb"));
      (body.children[1] as FakeNode).close();
      expect(await escaped).toBe(false);
    });
  });
});

describe("reviewPanels", () => {
  it("asks about each panel in turn, one at a time, and keeps the order", async () => {
    let open = 0;
    let overlap = false;
    const order: string[] = [];
    const outcome = await reviewPanels(
      [manifest("aa"), manifest("bb"), manifest("cc")],
      async (m) => {
        open += 1;
        if (open > 1) overlap = true;
        order.push(m.id);
        await Promise.resolve();
        open -= 1;
        return m.id !== "bb";
      },
    );
    expect(overlap).toBe(false);
    expect(order).toEqual(["aa", "bb", "cc"]);
    expect(outcome.approved.map((m) => m.id)).toEqual(["aa", "cc"]);
    expect(outcome.declined.map((m) => m.id)).toEqual(["bb"]);
  });

  it("counts a question that fails as a no", async () => {
    const outcome = await reviewPanels([manifest("aa")], () => Promise.reject(new Error("boom")));
    expect(outcome.approved).toEqual([]);
    expect(outcome.declined).toHaveLength(1);
  });
});

// ── The flow ────────────────────────────────────────────────────────────────

interface Rig {
  intake: ReturnType<typeof createPanelIntake>;
  asked: string[];
  defsMade: string[];
  added: string[];
  notices: Array<{ title: string; detail: string } | undefined>;
  progress: string[];
  answers: Map<string, boolean>;
  host: { add(def: PanelDef): void };
}

function rig(pinned: readonly string[] = []): Rig {
  const answers = new Map<string, boolean>();
  const r: Rig = {
    asked: [],
    defsMade: [],
    added: [],
    notices: [],
    progress: [],
    answers,
    host: { add: (def) => r.added.push(def.id) },
    intake: undefined as unknown as Rig["intake"],
  };
  r.intake = createPanelIntake({
    pinned,
    ask: async (m) => {
      r.asked.push(m.id);
      return answers.get(m.id) ?? false;
    },
    toDef: (m) => {
      r.defsMade.push(m.id);
      return { id: m.id, title: m.title, eventTypes: m.data.eventTypes, mount: () => undefined };
    },
    notice: (text) => r.notices.push(text),
    progress: (text) => r.progress.push(text),
  });
  return r;
}

function file(name: string, body: string, size = body.length): IntakeFile & { read: number } {
  const f = {
    name,
    size,
    read: 0,
    text: (): Promise<string> => {
      f.read += 1;
      return Promise.resolve(body);
    },
  };
  return f;
}

describe("panel intake", () => {
  it("mounts a first-party panel with no question, and asks about every other embedded panel", async () => {
    const trusted = manifest("trusted");
    const other = manifest("other");
    const r = rig([panelFingerprint(trusted)]);
    r.intake.loadEmbedded(serializePanels([trusted, other]));
    expect(r.intake.firstParty().map((m) => m.id)).toEqual(["trusted"]);

    r.answers.set("other", true);
    await r.intake.attach(r.host);
    expect(r.asked).toEqual(["other"]);
    expect(r.added).toEqual(["other"]);
  });

  it("builds nothing for a third-party panel before the reviewer answers", async () => {
    const r = rig();
    r.intake.loadEmbedded(serializePanels([manifest("other")]));
    expect(r.defsMade).toEqual([]);
    expect(r.intake.firstParty()).toEqual([]);

    let release: (yes: boolean) => void = () => undefined;
    const slow = createPanelIntake({
      pinned: [],
      ask: () => new Promise<boolean>((resolve) => (release = resolve)),
      toDef: (m) => {
        r.defsMade.push(m.id);
        return { id: m.id, title: m.title, eventTypes: [], mount: () => undefined };
      },
      notice: () => undefined,
      progress: () => undefined,
    });
    slow.loadEmbedded(serializePanels([manifest("other")]));
    const attached = slow.attach(r.host);
    await tick();
    expect(r.defsMade).toEqual([]);
    expect(r.added).toEqual([]);
    release(true);
    await attached;
    expect(r.defsMade).toEqual(["other"]);
    expect(r.added).toEqual(["other"]);
  });

  it("does not run a panel the reviewer declines, and says so on the page", async () => {
    const r = rig();
    r.intake.loadEmbedded(serializePanels([manifest("other")]));
    await r.intake.attach(r.host);
    expect(r.added).toEqual([]);
    expect(r.defsMade).toEqual([]);
    const notice = r.notices.at(-1);
    expect(notice?.title).toBe("Some panels were not run.");
    expect(notice?.detail).toContain('The panel "Panel other" was not run.');
  });

  it("treats a first-party script with a changed manifest as a third-party panel", async () => {
    const trusted = manifest("trusted");
    const r = rig([panelFingerprint(trusted)]);
    r.intake.loadEmbedded(
      serializePanels([
        manifest("trusted", { data: { eventTypes: ["page/error"], minTier: "actions" } }),
      ]),
    );
    expect(r.intake.firstParty()).toEqual([]);
    await r.intake.attach(r.host);
    expect(r.asked).toEqual(["trusted"]);
  });

  it("asks about a dropped panel when a session is open, and adds it only on a yes", async () => {
    const r = rig();
    await r.intake.attach(r.host);
    r.answers.set("dropped", true);
    await r.intake.takeFile(file("dropped.json", JSON.stringify(manifest("dropped"))));
    expect(r.asked).toEqual(["dropped"]);
    expect(r.added).toEqual(["dropped"]);
    expect(r.progress).toEqual(['Panel "Panel dropped" added.']);

    await r.intake.takeFile(file("no.json", JSON.stringify(manifest("refused-by-reviewer"))));
    expect(r.asked).toEqual(["dropped", "refused-by-reviewer"]);
    expect(r.added).toEqual(["dropped"]);
  });

  it("does not retain a declined dropped panel so it does not re-prompt or consume a slot", async () => {
    const r = rig();
    await r.intake.attach(r.host);
    await r.intake.takeFile(file("no.json", JSON.stringify(manifest("declined-drop"))));
    expect(r.asked).toEqual(["declined-drop"]);
    expect(r.added).toEqual([]);

    // Re-attaching a new host must not re-prompt for the declined dropped panel.
    r.intake.detach();
    r.asked.length = 0;
    await r.intake.attach(r.host);
    expect(r.asked).toEqual([]);

    // Dropping the same panel again prompts cleanly (it was not retained).
    r.answers.set("declined-drop", true);
    await r.intake.takeFile(file("no.json", JSON.stringify(manifest("declined-drop"))));
    expect(r.asked).toEqual(["declined-drop"]);
    expect(r.added).toEqual(["declined-drop"]);
  });

  it("holds a panel dropped before any artifact is open, and asks when one opens", async () => {
    const r = rig();
    await r.intake.takeFile(file("early.json", JSON.stringify(manifest("early"))));
    expect(r.asked).toEqual([]);
    expect(r.defsMade).toEqual([]);
    expect(r.progress).toEqual(['Panel "Panel early" is ready. Open a replay to use it.']);
    r.answers.set("early", true);
    await r.intake.attach(r.host);
    expect(r.asked).toEqual(["early"]);
    expect(r.added).toEqual(["early"]);
  });

  it("refuses an oversized file without reading it, and a malformed one with the reasons", async () => {
    const r = rig();
    await r.intake.attach(r.host);
    const big = file("big.json", "{}", PANEL_LOAD_LIMITS.manifestTextBytes + 1);
    await r.intake.takeFile(big);
    expect(big.read).toBe(0);
    expect(r.notices.at(-1)?.detail).toContain("big.json: manifest:");
    expect(r.notices.at(-1)?.detail).toContain("byte limit");

    await r.intake.takeFile(file("junk.json", "{ nope"));
    expect(r.notices.at(-1)?.detail).toContain("junk.json: manifest: not valid JSON");

    const bad = { ...manifest("evil"), entry: { script: "fetch('/x')" } };
    await r.intake.takeFile(file("evil.json", JSON.stringify(bad)));
    expect(r.notices.at(-1)?.detail).toContain("entry.script: calls fetch()");
    expect(r.asked).toEqual([]);
    expect(r.added).toEqual([]);
  });

  it("drops an answer that arrives after the artifact was replaced", async () => {
    const r = rig();
    let release: (yes: boolean) => void = () => undefined;
    const intake = createPanelIntake({
      pinned: [],
      ask: () => new Promise<boolean>((resolve) => (release = resolve)),
      toDef: (m) => ({ id: m.id, title: m.title, eventTypes: [], mount: () => undefined }),
      notice: () => undefined,
      progress: () => undefined,
    });
    intake.loadEmbedded(serializePanels([manifest("late")]));
    const attached = intake.attach(r.host);
    await tick();
    intake.detach();
    release(true);
    await attached;
    expect(r.added).toEqual([]);
  });

  it("does not ask at all when the artifact was replaced before the question came up", async () => {
    const r = rig();
    r.intake.loadEmbedded(serializePanels([manifest("never")]));
    const attached = r.intake.attach(r.host);
    r.intake.detach();
    await attached;
    expect(r.asked).toEqual([]);
  });

  it("never shows two questions at once when several panels arrive together", async () => {
    let open = 0;
    let overlap = false;
    const added: string[] = [];
    const intake = createPanelIntake({
      pinned: [],
      ask: async () => {
        open += 1;
        if (open > 1) overlap = true;
        await Promise.resolve();
        open -= 1;
        return true;
      },
      toDef: (m) => ({ id: m.id, title: m.title, eventTypes: [], mount: () => undefined }),
      notice: () => undefined,
      progress: () => undefined,
    });
    intake.loadEmbedded(serializePanels([manifest("one"), manifest("two")]));
    await Promise.all([
      intake.attach({ add: (d) => added.push(d.id) }),
      intake.takeFile(file("three.json", JSON.stringify(manifest("three")))),
    ]);
    expect(overlap).toBe(false);
    expect(added.sort()).toEqual(["one", "three", "two"]);
  });
});
