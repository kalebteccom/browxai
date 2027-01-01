// The player-side end of a sandboxed panel (RFC 0007 phase 4), against a fake
// DOM: what the host puts in the frame, what it sends over the channel, and what
// it does with what comes back. The frame itself, a real sandbox and a real
// policy, is the replay player keystone's job.

import { describe, expect, it } from "vitest";
import { parsePanelManifest, type PanelManifest } from "./panel-manifest.js";
import type { PanelApi } from "./player/panels/panel-host.js";
import { PANEL_CHANNEL, PANEL_SANDBOX } from "./player/panels/panel-sandbox.js";
import { SEEK_LIMIT, sandboxedPanel } from "./player/panels/sandbox-panel.js";
import type { ReplayEvent } from "./schema.js";

class FakeNode {
  className = "";
  textContent = "";
  srcdoc = "";
  title = "";
  hidden = false;
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  children: FakeNode[] = [];
  listeners = new Map<string, Array<() => void>>();
  sent: Array<{ message: Record<string, unknown>; target: string }> = [];
  classes = new Set<string>();
  classList = { add: (name: string): void => void this.classes.add(name) };
  contentWindow: {
    postMessage: (message: Record<string, unknown>, target: string) => void;
  } | null = {
    postMessage: (message: Record<string, unknown>, target: string): void => {
      this.sent.push({ message, target });
    },
  };
  constructor(readonly tag: string) {}
  append(...nodes: FakeNode[]): void {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: FakeNode[]): void {
    this.children = [...nodes];
  }
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }
  addEventListener(type: string, fn: () => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  fire(type: string): void {
    for (const fn of this.listeners.get(type) ?? []) fn();
  }
  removed = false;
  remove(): void {
    this.removed = true;
  }
}

type MessageHandler = (ev: { source: unknown; origin?: string; data: unknown }) => void;

function withDom<T>(run: (messages: MessageHandler[]) => T): T {
  const g = globalThis as Record<string, unknown>;
  const saved = { document: g.document, window: g.window };
  const handlers: MessageHandler[] = [];
  g.document = { createElement: (tag: string) => new FakeNode(tag) };
  g.window = {
    addEventListener: (type: string, fn: MessageHandler) => {
      if (type === "message") handlers.push(fn);
    },
    removeEventListener: (type: string, fn: MessageHandler) => {
      const at = handlers.indexOf(fn);
      if (type === "message" && at >= 0) handlers.splice(at, 1);
    },
  };
  try {
    return run(handlers);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete g[key];
      else g[key] = value;
    }
  }
}

function manifest(extensionPoints: string[], minTier = "actions"): PanelManifest {
  const result = parsePanelManifest({
    manifestVersion: 1,
    id: "probe",
    title: "Probe",
    version: "1.0.0",
    data: { eventTypes: ["console/message"], minTier },
    extensionPoints,
    entry: { script: "registerPanel({ mount() {} });" },
  });
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.manifest;
}

interface Harness {
  api: PanelApi;
  seeks: number[];
  seekHandlers: Array<(t: number) => void>;
}

function harness(tier: PanelApi["tier"]): Harness {
  const seeks: number[] = [];
  const seekHandlers: Array<(t: number) => void> = [];
  const log: ReplayEvent[] = [
    { t: 10, type: "console/message", v: 1, payload: { text: "a" } },
    { t: 20, type: "console/message", v: 1, payload: { text: "b" } },
  ];
  const api: PanelApi = {
    duration: 500,
    ...(tier !== undefined ? { tier } : {}),
    playhead: () => 123,
    seekTo: (t) => seeks.push(t),
    onSeek: (handler) => seekHandlers.push(handler),
    events: (type) => (type === "console/message" ? log : []),
  };
  return { api, seeks, seekHandlers };
}

function mount(m: PanelManifest, h: Harness): { section: FakeNode; frame: FakeNode } {
  const section = new FakeNode("section");
  sandboxedPanel(m).mount(section as unknown as HTMLElement, h.api);
  return { section, frame: section.children[0] as FakeNode };
}

const msg = (extra: Record<string, unknown>): Record<string, unknown> => ({
  browxPanel: PANEL_CHANNEL,
  ...extra,
});

describe("sandboxedPanel", () => {
  it("is a panel def over exactly the event types the manifest declares", () => {
    const def = sandboxedPanel(manifest(["list"]));
    expect(def).toMatchObject({ id: "probe", title: "Probe", eventTypes: ["console/message"] });
  });

  it("mounts one frame with allow-scripts only, a policy document and no src", () => {
    withDom(() => {
      const { section, frame } = mount(manifest(["list"]), harness("replay"));
      expect(section.children).toHaveLength(1);
      expect(frame.tag).toBe("iframe");
      expect(frame.attrs.sandbox).toBe(PANEL_SANDBOX);
      expect(frame.attrs.sandbox).not.toContain("allow-same-origin");
      expect(frame.attrs.referrerpolicy).toBe("no-referrer");
      expect(frame.attrs.allow).toBe("");
      expect(frame.attrs.src).toBeUndefined();
      expect(frame.srcdoc).toContain('http-equiv="Content-Security-Policy"');
      expect(frame.srcdoc).toMatch(
        /script-src 'sha256-[A-Za-z0-9+/]{43}=' 'sha256-[A-Za-z0-9+/]{43}='/,
      );
      expect(frame.srcdoc).not.toMatch(/nonce=|'nonce-/i);
      expect(section.dataset.sandboxed).toBe("true");
    });
  });

  it("never starts a panel over an artifact below its tier, and says why", () => {
    withDom(() => {
      const { section } = mount(manifest(["list"], "reexecutable"), harness("replay"));
      expect(section.children[0]?.tag).toBe("div");
      expect(section.children.some((c) => c.tag === "iframe")).toBe(false);
      const text = JSON.stringify(section.children);
      expect(text).toContain("Not captured at this tier");
      expect(text).toContain("reexecutable");
      expect(text).toContain("replay");
    });
  });

  it("answers ready with the declared events, duration, tier and playhead, to its own frame only", () => {
    withDom((handlers) => {
      const { frame } = mount(manifest(["list"]), harness("replay"));
      const stranger = {};
      for (const fn of handlers) {
        fn({ source: stranger, origin: "null", data: msg({ kind: "ready" }) });
      }
      expect(frame.sent).toHaveLength(0);
      for (const fn of handlers) {
        fn({ source: frame.contentWindow, origin: "null", data: msg({ kind: "ready" }) });
      }
      const [init, seek] = frame.sent.map((s) => s.message);
      expect(init).toMatchObject({
        browxPanel: PANEL_CHANNEL,
        kind: "init",
        duration: 500,
        tier: "replay",
        playhead: 123,
      });
      expect((init?.events as Record<string, unknown[]>)["console/message"]).toHaveLength(2);
      expect(Object.keys(init?.events as object)).toEqual(["console/message"]);
      expect(seek).toMatchObject({ kind: "seek", t: 123 });
      expect(frame.sent.every((s) => s.target === "*")).toBe(true);
    });
  });

  it("ignores a message without the channel or from a frame that is not its own", () => {
    withDom((handlers) => {
      const h = harness("replay");
      const { frame } = mount(manifest(["list", "seek-on-select"]), h);
      for (const fn of handlers) {
        fn({ source: frame.contentWindow, origin: "null", data: { kind: "seek-to", t: 5 } });
        fn({ source: frame.contentWindow, origin: "null", data: null });
        fn({ source: {}, origin: "null", data: msg({ kind: "seek-to", t: 6 }) });
        fn({
          source: frame.contentWindow,
          origin: "https://evil.example",
          data: msg({ kind: "seek-to", t: 7 }),
        });
        fn({ source: frame.contentWindow, data: msg({ kind: "seek-to", t: 8 }) });
      }
      expect(h.seeks).toEqual([]);
    });
  });

  it("ignores messages with a non-opaque origin or a null source when contentWindow is null", () => {
    withDom((handlers) => {
      const h = harness("replay");
      const { frame } = mount(manifest(["list", "seek-on-select"]), h);
      const saved = frame.contentWindow;
      for (const fn of handlers) {
        fn({
          source: frame.contentWindow,
          origin: "https://evil.example",
          data: msg({ kind: "ready" }),
        });
        fn({ source: frame.contentWindow, data: msg({ kind: "ready" }) });
      }
      expect(frame.sent).toHaveLength(0);
      frame.contentWindow = null;
      for (const fn of handlers) {
        fn({ source: null, origin: "null", data: msg({ kind: "seek-to", t: 10 }) });
        fn({ source: null, origin: "null", data: msg({ kind: "ready" }) });
      }
      frame.contentWindow = saved;
      expect(h.seeks).toEqual([]);
      expect(frame.sent).toHaveLength(0);
    });
  });

  it("moves the playhead on seek-to only when seek-on-select was declared, and only to a finite time", () => {
    withDom((handlers) => {
      const yes = harness("replay");
      const a = mount(manifest(["list", "seek-on-select"]), yes);
      const no = harness("replay");
      const b = mount(manifest(["list"]), no);
      for (const fn of handlers) {
        fn({
          source: a.frame.contentWindow,
          origin: "null",
          data: msg({ kind: "seek-to", t: 40 }),
        });
        fn({
          source: a.frame.contentWindow,
          origin: "null",
          data: msg({ kind: "seek-to", t: "NaN" }),
        });
        fn({
          source: a.frame.contentWindow,
          origin: "null",
          data: msg({ kind: "seek-to", t: Infinity }),
        });
        for (const bad of [null, "", false, [], [42]]) {
          fn({
            source: a.frame.contentWindow,
            origin: "null",
            data: msg({ kind: "seek-to", t: bad }),
          });
        }
        fn({
          source: b.frame.contentWindow,
          origin: "null",
          data: msg({ kind: "seek-to", t: 50 }),
        });
      }
      expect(yes.seeks).toEqual([40]);
      expect(no.seeks).toEqual([]);
    });
  });

  it("forwards the playhead to the frame only when playhead-marker was declared", () => {
    withDom(() => {
      const marked = harness("replay");
      const a = mount(manifest(["list", "playhead-marker"]), marked);
      const plain = harness("replay");
      mount(manifest(["list"]), plain);
      expect(plain.seekHandlers).toHaveLength(0);
      marked.seekHandlers[0]?.(321);
      expect(a.frame.sent.at(-1)?.message).toMatchObject({ kind: "seek", t: 321 });
    });
  });

  it("replaces the frame with the panel's error, trimmed, and keeps the rest of the player alone", () => {
    withDom((handlers) => {
      const { section, frame } = mount(manifest(["list"]), harness("replay"));
      const long = "x".repeat(1000);
      for (const fn of handlers) {
        fn({
          source: frame.contentWindow,
          origin: "null",
          data: msg({ kind: "error", what: "open", message: long }),
        });
      }
      expect(section.dataset.failed).toBe("run");
      expect(section.children.some((c) => c.tag === "iframe")).toBe(false);
      const text = JSON.stringify(section.children);
      expect(text).toContain("This panel could not open.");
      expect(text).toContain(`${"x".repeat(300)}…`);
      expect(text).not.toContain("x".repeat(301));
    });
  });

  it("stops a panel whose frame loads a second time, which means it navigated itself", () => {
    withDom(() => {
      const { section, frame } = mount(manifest(["list"]), harness("replay"));
      frame.fire("load");
      expect(section.children[0]?.tag).toBe("iframe");
      frame.fire("load");
      expect(section.children.some((c) => c.tag === "iframe")).toBe(false);
      expect(JSON.stringify(section.children)).toContain("moved its frame");
    });
  });
});

describe("sandboxedPanel hygiene", () => {
  function open(
    m: PanelManifest,
    h: Harness,
    now: () => number = () => 0,
  ): { def: ReturnType<typeof sandboxedPanel>; section: FakeNode; frame: FakeNode } {
    const def = sandboxedPanel(m, { now });
    const section = new FakeNode("section");
    def.mount(section as unknown as HTMLElement, h.api);
    return { def, section, frame: section.children[0] as FakeNode };
  }

  it("copies the log into the frame once, however often the frame says ready", () => {
    withDom((handlers) => {
      const { frame } = open(manifest(["list"]), harness("replay"));
      for (let i = 0; i < 50; i++) {
        for (const fn of handlers)
          fn({ source: frame.contentWindow, origin: "null", data: msg({ kind: "ready" }) });
      }
      expect(frame.sent.filter((s) => s.message.kind === "init")).toHaveLength(1);
      expect(frame.sent).toHaveLength(2);
    });
  });

  it("drops seek requests over the rate limit and starts a fresh window after it", () => {
    withDom((handlers) => {
      let clock = 0;
      const h = harness("replay");
      const { frame } = open(manifest(["list", "seek-on-select"]), h, () => clock);
      const seek = (t: number): void => {
        for (const fn of handlers) {
          fn({ source: frame.contentWindow, origin: "null", data: msg({ kind: "seek-to", t }) });
        }
      };
      for (let i = 0; i < SEEK_LIMIT.perWindow + 30; i++) seek(i);
      expect(h.seeks).toHaveLength(SEEK_LIMIT.perWindow);
      clock += SEEK_LIMIT.windowMs;
      seek(999);
      expect(h.seeks.at(-1)).toBe(999);
      expect(h.seeks).toHaveLength(SEEK_LIMIT.perWindow + 1);
    });
  });

  it("only puts a known verb in the error title, whatever the panel sent", () => {
    withDom((handlers) => {
      const { section, frame } = open(manifest(["list"]), harness("replay"));
      for (const fn of handlers) {
        fn({
          source: frame.contentWindow,
          origin: "null",
          data: msg({ kind: "error", what: "<img src=x> then more text", message: "m" }),
        });
      }
      const text = JSON.stringify(section.children);
      expect(text).toContain("This panel could not run.");
      expect(text).not.toContain("<img");
    });
  });

  it("removes its listener and its frame on dispose", () => {
    withDom((handlers) => {
      const { def, frame } = open(manifest(["list"]), harness("replay"));
      expect(handlers).toHaveLength(1);
      def.dispose?.();
      expect(handlers).toHaveLength(0);
      expect(frame.removed).toBe(true);
      def.dispose?.();
    });
  });

  it("removes the listener of a panel that failed", () => {
    withDom((handlers) => {
      const { frame } = open(manifest(["list"]), harness("replay"));
      for (const fn of handlers) {
        fn({
          source: frame.contentWindow,
          origin: "null",
          data: msg({ kind: "error", what: "run", message: "x" }),
        });
      }
      expect(handlers).toHaveLength(0);
    });
  });
});
