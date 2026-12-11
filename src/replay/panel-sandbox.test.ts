// The panel sandbox (RFC 0007 phase 4), unit half: the policy strings, the
// document layout, and the runtime that executes in the frame, driven in a node
// `vm` with a fake window. What a vm cannot prove, that a real browser enforces
// the policy and the sandbox, is the replay player keystone's job.

import { createContext, runInContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { parsePanelManifest, type PanelManifest } from "./panel-manifest.js";
import {
  buildPanelDocument,
  isValidNonce,
  makeNonce,
  PANEL_CHANNEL,
  PANEL_SANDBOX,
  panelCsp,
  PLAYER_FRAME_POLICY,
  tierSatisfies,
} from "./player/panels/panel-sandbox.js";

const NONCE = "AAAAAAAAAAAAAAAAAAAAAA";

function manifest(overrides: Record<string, unknown> = {}): PanelManifest {
  const result = parsePanelManifest({
    manifestVersion: 1,
    id: "probe",
    title: "Probe",
    version: "1.0.0",
    data: { eventTypes: ["console/message"], minTier: "actions" },
    extensionPoints: ["list", "playhead-marker", "seek-on-select"],
    entry: { script: "registerPanel({ id: 'probe', mount() {} });", style: ".x { color: red; }" },
    ...overrides,
  });
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.manifest;
}

function directives(csp: string): Map<string, string> {
  return new Map(
    csp.split(";").map((part) => {
      const [name = "", ...rest] = part.trim().split(/\s+/);
      return [name, rest.join(" ")] as const;
    }),
  );
}

describe("nonce", () => {
  it("is 128 random bits as base64url, and a fixed fill gives a fixed value", () => {
    const nonce = makeNonce((bytes) => bytes.fill(0));
    expect(nonce).toBe(NONCE);
    expect(isValidNonce(nonce)).toBe(true);
  });

  it("differs between calls with real randomness", () => {
    const fill = (bytes: Uint8Array): Uint8Array => globalThis.crypto.getRandomValues(bytes);
    expect(makeNonce(fill)).not.toBe(makeNonce(fill));
  });

  it("refuses a nonce that could break out of the attribute or the policy", () => {
    for (const bad of [
      "",
      "short",
      `${NONCE}"`,
      `${NONCE}' 'unsafe-inline`,
      `${NONCE};`,
      `${NONCE} x`,
    ]) {
      expect(isValidNonce(bad)).toBe(false);
      expect(() => panelCsp(bad)).toThrow(/nonce/);
    }
  });
});

describe("panel CSP", () => {
  const csp = directives(panelCsp(NONCE));

  it("allows scripts and styles by nonce only", () => {
    expect(csp.get("script-src")).toBe(`'nonce-${NONCE}'`);
    expect(csp.get("style-src")).toBe(`'nonce-${NONCE}'`);
  });

  it("denies everything else by default, including every network directive", () => {
    expect(csp.get("default-src")).toBe("'none'");
    for (const name of [
      "connect-src",
      "frame-src",
      "object-src",
      "worker-src",
      "manifest-src",
      "form-action",
      "base-uri",
    ]) {
      expect(csp.get(name), name).toBe("'none'");
    }
  });

  it("lets a panel draw with data: images, fonts and media and nothing remote", () => {
    expect(csp.get("img-src")).toBe("data:");
    expect(csp.get("font-src")).toBe("data:");
    expect(csp.get("media-src")).toBe("data:");
  });

  it("has no way to run string code or inline script", () => {
    const text = panelCsp(NONCE);
    for (const loose of [
      "unsafe-eval",
      "unsafe-inline",
      "wasm-unsafe-eval",
      "unsafe-hashes",
      "*",
      "http:",
      "https:",
      "blob:",
    ]) {
      expect(text, loose).not.toContain(loose);
    }
  });
});

describe("panel document", () => {
  const doc = buildPanelDocument({ manifest: manifest(), nonce: NONCE });

  it("carries the policy as the first element after the charset, ahead of every script and style", () => {
    const meta = doc.indexOf('http-equiv="Content-Security-Policy"');
    expect(meta).toBeGreaterThan(0);
    expect(doc).toContain(`content="${panelCsp(NONCE)}"`);
    expect(meta).toBeLessThan(doc.indexOf("<style"));
    expect(meta).toBeLessThan(doc.indexOf("<script"));
  });

  it("puts the nonce on every script and style, and has no other script or style element", () => {
    const tags = doc.match(/<(?:script|style)\b[^>]*>/g) ?? [];
    expect(tags).toHaveLength(4);
    for (const tag of tags) expect(tag).toContain(`nonce="${NONCE}"`);
  });

  it("has no src, href, import or inline event handler", () => {
    const markup = doc
      .replace(/<script[\s\S]*?<\/script>/g, "")
      .replace(/<style[\s\S]*?<\/style>/g, "");
    expect(markup).not.toMatch(/\s(?:src|href|srcset|action|formaction|on[a-z]+)\s*=/i);
  });

  it("runs the runtime before the panel script, and the panel script is the manifest's text", () => {
    const scripts = [...doc.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? "");
    expect(scripts).toHaveLength(2);
    expect(scripts[0]).toContain("registerPanel");
    expect(scripts[1]).toBe("registerPanel({ id: 'probe', mount() {} });");
  });

  it("escapes a title instead of letting it open a tag", () => {
    const html = buildPanelDocument({ manifest: manifest({ title: "a<b>&c" }), nonce: NONCE });
    expect(html).toContain("<title>a&lt;b&gt;&amp;c</title>");
  });

  it("neutralises an html comment opener in the script and the style", () => {
    const html = buildPanelDocument({
      manifest: manifest({
        entry: { script: "var a = '<!--';", style: "/* <!-- */ .x { color: red; }" },
      }),
      nonce: NONCE,
    });
    expect(html).not.toContain("<!--");
  });

  it("omits the panel style element body when the manifest has none", () => {
    const html = buildPanelDocument({
      manifest: manifest({ entry: { script: "registerPanel({});" } }),
      nonce: NONCE,
    });
    expect(html).toContain(`<style nonce="${NONCE}"></style>`);
  });

  it("passes the declared extension points to the runtime and nothing else", () => {
    const some = buildPanelDocument({
      manifest: manifest({ extensionPoints: ["list"] }),
      nonce: NONCE,
    });
    expect(some).toContain(`{"channel":${PANEL_CHANNEL},"seek":false,"marker":false}`);
    expect(doc).toContain(`{"channel":${PANEL_CHANNEL},"seek":true,"marker":true}`);
  });
});

describe("frame attributes and player policy", () => {
  it("gives the frame allow-scripts and no other sandbox token", () => {
    expect(PANEL_SANDBOX).toBe("allow-scripts");
  });

  it("restricts frame navigation to about: and form submission to nothing", () => {
    expect(PLAYER_FRAME_POLICY).toBe("frame-src about:; form-action 'none'");
  });
});

describe("tierSatisfies", () => {
  it("orders the tiers and treats an unknown artifact tier as satisfied", () => {
    expect(tierSatisfies("actions", "actions")).toBe(true);
    expect(tierSatisfies("actions", "replay")).toBe(false);
    expect(tierSatisfies("replay", "replay")).toBe(true);
    expect(tierSatisfies("replay", "reexecutable")).toBe(false);
    expect(tierSatisfies("reexecutable", "actions")).toBe(true);
    expect(tierSatisfies(undefined, "reexecutable")).toBe(true);
  });
});

// ── The runtime, executed ───────────────────────────────────────────────────

interface Posted {
  message: Record<string, unknown>;
  target: string;
}

class FakeElement {
  closestNode: FakeElement | null = null;
  dataset: Record<string, string> = {};
}

interface Frame {
  context: Record<string, unknown>;
  parent: { postMessage(message: Record<string, unknown>, target: string): void };
  posted: Posted[];
  windowHandlers: Map<string, Array<(ev: unknown) => void>>;
  documentHandlers: Map<string, Array<(ev: unknown) => void>>;
  send(data: unknown, source?: unknown): void;
  click(node: unknown): void;
}

/** The two inline scripts of a built document, run in a vm that stands in for
 *  the frame: a `window` with a parent, and just enough of a `document`. */
function runFrame(m: PanelManifest, root: unknown = { id: "root" }): Frame {
  const html = buildPanelDocument({ manifest: m, nonce: NONCE });
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((x) => x[1] ?? "");
  const posted: Posted[] = [];
  const parent = {
    postMessage(message: Record<string, unknown>, target: string): void {
      posted.push({ message, target });
    },
  };
  const windowHandlers = new Map<string, Array<(ev: unknown) => void>>();
  const documentHandlers = new Map<string, Array<(ev: unknown) => void>>();
  const on =
    (store: Map<string, Array<(ev: unknown) => void>>) =>
    (type: string, fn: (ev: unknown) => void) => {
      store.set(type, [...(store.get(type) ?? []), fn]);
    };
  const context: Record<string, unknown> = {
    parent,
    Element: FakeElement,
    document: {
      readyState: "complete",
      getElementById: (id: string) => (id === "root" ? root : null),
      addEventListener: on(documentHandlers),
    },
  };
  context.window = context;
  context.addEventListener = on(windowHandlers);
  createContext(context);
  for (const script of scripts) runInContext(script, context);
  return {
    context,
    parent,
    posted,
    windowHandlers,
    documentHandlers,
    send(data, source = parent) {
      for (const fn of windowHandlers.get("message") ?? []) fn({ data, source });
    },
    click(node) {
      for (const fn of documentHandlers.get("click") ?? []) fn({ target: node });
    },
  };
}

const msg = (extra: Record<string, unknown>): Record<string, unknown> => ({
  browxPanel: PANEL_CHANNEL,
  ...extra,
});

function mountingManifest(
  script: string,
  extensionPoints = ["list", "playhead-marker", "seek-on-select"],
): PanelManifest {
  return manifest({ extensionPoints, entry: { script } });
}

describe("the runtime in the frame", () => {
  it("announces itself once the document has loaded, to the parent, on the channel", () => {
    const frame = runFrame(mountingManifest("registerPanel({ mount() {} });"));
    expect(frame.posted).toHaveLength(1);
    expect(frame.posted[0]?.message).toEqual(msg({ kind: "ready" }));
  });

  it("mounts with only the events the host sent, filtered by range, and a frozen api", () => {
    const frame = runFrame(
      mountingManifest(`registerPanel({ mount(root, api) {
        root.seen = {
          all: api.events('console/message').map((e) => e.t),
          windowed: api.events('console/message', { from: 20, to: 30 }).map((e) => e.t),
          undeclared: api.events('net/response').length,
          frozen: Object.isFrozen(api),
          duration: api.duration,
          tier: api.tier,
          playhead: api.playhead(),
        };
      } });`),
    );
    frame.send(
      msg({
        kind: "init",
        events: { "console/message": [{ t: 10 }, { t: 20 }, { t: 30 }, { t: 40 }] },
        duration: 99,
        tier: "replay",
        playhead: 15,
      }),
    );
    const root = (
      frame.context.document as { getElementById(id: string): { seen?: unknown } }
    ).getElementById("root");
    expect(root.seen).toEqual({
      all: [10, 20, 30, 40],
      windowed: [20, 30],
      undeclared: 0,
      frozen: true,
      duration: 99,
      tier: "replay",
      playhead: 15,
    });
  });

  it("ignores a message from any window but its parent, and one without the channel", () => {
    const frame = runFrame(
      mountingManifest("registerPanel({ mount(root) { root.mounted = true; } });"),
    );
    frame.send(msg({ kind: "init", events: {}, duration: 1 }), { other: true });
    frame.send({ kind: "init", events: {}, duration: 1 });
    frame.send(null);
    const root = (
      frame.context.document as { getElementById(id: string): { mounted?: boolean } }
    ).getElementById("root");
    expect(root.mounted).toBeUndefined();
    frame.send(msg({ kind: "init", events: {}, duration: 1 }));
    expect(root.mounted).toBe(true);
  });

  it("delivers a seek to onSeek handlers when playhead-marker is declared", () => {
    const frame = runFrame(
      mountingManifest(
        "registerPanel({ mount(root, api) { root.t = []; api.onSeek((t) => root.t.push(t)); } });",
      ),
    );
    frame.send(msg({ kind: "init", events: {}, duration: 100 }));
    frame.send(msg({ kind: "seek", t: 12 }));
    frame.send(msg({ kind: "seek", t: 34 }));
    const root = (
      frame.context.document as { getElementById(id: string): { t?: number[] } }
    ).getElementById("root");
    expect(root.t).toEqual([12, 34]);
  });

  it("refuses onSeek and seekTo that the manifest did not declare, and reports the throw", () => {
    const frame = runFrame(
      mountingManifest("registerPanel({ mount(root, api) { api.onSeek(() => {}); } });", ["list"]),
    );
    frame.send(msg({ kind: "init", events: {}, duration: 1 }));
    const error = frame.posted.find((p) => p.message.kind === "error")?.message;
    expect(error?.what).toBe("open");
    expect(error?.message).toBe("this panel did not declare the playhead-marker extension point");

    const seeker = runFrame(
      mountingManifest("registerPanel({ mount(root, api) { api.seekTo(5); } });", ["list"]),
    );
    seeker.send(msg({ kind: "init", events: {}, duration: 1 }));
    expect(seeker.posted.find((p) => p.message.kind === "error")?.message.message).toBe(
      "this panel did not declare the seek-on-select extension point",
    );
  });

  it("asks the host to seek on seekTo and on a click on a [data-t] element, only when declared", () => {
    const frame = runFrame(
      mountingManifest("registerPanel({ mount(root, api) { root.api = api; } });"),
    );
    frame.send(msg({ kind: "init", events: {}, duration: 1 }));
    const root = (
      frame.context.document as {
        getElementById(id: string): { api?: { seekTo(t: number): void } };
      }
    ).getElementById("root");
    root.api?.seekTo(42);
    root.api?.seekTo(Number.NaN);
    const row = new FakeElement();
    row.dataset.t = "77";
    const child = new FakeElement();
    (child as unknown as { closest(sel: string): FakeElement | null }).closest = () => row;
    frame.click(child);
    const seeks = frame.posted.filter((p) => p.message.kind === "seek-to").map((p) => p.message.t);
    expect(seeks).toEqual([42, 77]);

    // Without seek-on-select there is no click listener at all.
    const quiet = runFrame(mountingManifest("registerPanel({ mount() {} });", ["list"]));
    expect(quiet.documentHandlers.get("click")).toBeUndefined();
  });

  it("reports a panel that never registered, and one whose mount throws", () => {
    const silent = runFrame(mountingManifest("var nothing = 1;"));
    silent.send(msg({ kind: "init", events: {}, duration: 1 }));
    expect(silent.posted.find((p) => p.message.kind === "error")?.message.message).toContain(
      "did not call registerPanel",
    );

    const throwing = runFrame(
      mountingManifest("registerPanel({ mount() { throw new Error('boom'); } });"),
    );
    throwing.send(msg({ kind: "init", events: {}, duration: 1 }));
    expect(throwing.posted.find((p) => p.message.kind === "error")?.message).toMatchObject({
      what: "open",
      message: "boom",
    });
  });

  it("keeps the first registerPanel and cannot be redefined by the panel script", () => {
    const frame = runFrame(
      mountingManifest(`
        registerPanel({ mount(root) { root.which = 'first'; } });
        registerPanel({ mount(root) { root.which = 'second'; } });
        try { Object.defineProperty(window, 'registerPanel', { value: () => {} }); } catch (e) { globalThis.redefineThrew = true; }
      `),
    );
    frame.send(msg({ kind: "init", events: {}, duration: 1 }));
    const root = (
      frame.context.document as { getElementById(id: string): { which?: string } }
    ).getElementById("root");
    expect(root.which).toBe("first");
    expect(frame.context.redefineThrew).toBe(true);
  });

  it("reports a script error and an unhandled rejection to the host", () => {
    const frame = runFrame(mountingManifest("registerPanel({ mount() {} });"));
    for (const fn of frame.windowHandlers.get("error") ?? [])
      fn({ error: runInContext("new Error('late')", frame.context), message: "late" });
    for (const fn of frame.windowHandlers.get("unhandledrejection") ?? []) fn({ reason: "nope" });
    const errors = frame.posted
      .filter((p) => p.message.kind === "error")
      .map((p) => p.message.message);
    expect(errors).toEqual(["late", "nope"]);
  });

  it("posts to the parent with a wildcard target, because the frame and a file page share no origin", () => {
    const frame = runFrame(mountingManifest("registerPanel({ mount() {} });"));
    expect(frame.posted.every((p) => p.target === "*")).toBe(true);
  });
});
