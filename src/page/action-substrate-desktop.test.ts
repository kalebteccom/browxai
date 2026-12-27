// Unit tests for DesktopActionSubstrate (RFC 0016):
// - click (AX press + non-guard fallback to pointer, coords, right-click, direct refusal)
// - fill (AX setValue + non-guard fallback to click+text, AXSecureTextField refusal,
//   nativeAliasRefusal with 0 helper calls when secrets is enabled, literal pass when off)
// - press (chords, target focus, nativeAliasRefusal with 0 helper calls)
// - hover, scroll (scrollToVisible + wheel deltas), select / chooseOption, waitFor
// - doubleClick, drag (preflight + linear steps), mouse (down/move/up)
// - ActionResult.structure region diffs (appeared/disappeared + read failure warning)
// - All guard-rail refusals propagating cleanly without fallback

import { describe, expect, it } from "vitest";
import { DesktopHelperClient } from "../engine/adapters/desktop/desktop-client.js";
import { SessionWindowLock } from "../engine/adapters/desktop/desktop-lease.js";
import {
  defaultDesktop,
  fakeHelper,
  node,
  type FakeDesktop,
} from "../engine/adapters/desktop/__fixtures__/fake-helper.js";
import {
  DesktopError,
  DESKTOP_CODES,
  DESKTOP_ENGINE_FOR,
  type DesktopNode,
  type DesktopPlatform,
  type DesktopSessionHandle,
} from "../engine/index.js";
import { DesktopActionSubstrate } from "./action-substrate-desktop.js";
import { DesktopScreen } from "./desktop-screen.js";
import { RefRegistry } from "./refs.js";

function fixtureTree(extraChildren: DesktopNode[] = []): DesktopNode {
  return node({
    role: "AXWindow",
    label: "Fixture",
    rect: { x: 200, y: 100, width: 420, height: 300 },
    children: [
      node({
        role: "AXGroup",
        rect: { x: 200, y: 100, width: 420, height: 300 },
        children: [
          node({
            role: "AXButton",
            label: "Save Changes",
            identifier: "btn-save",
            rect: { x: 220, y: 140, width: 120, height: 32 },
          }),
          node({
            role: "AXTextField",
            label: "Display Name",
            identifier: "input-name",
            value: "Ada",
            rect: { x: 220, y: 190, width: 200, height: 28 },
          }),
          node({
            role: "AXSecureTextField",
            label: "Password",
            identifier: "input-password",
            secure: true,
            value: "should-never-surface",
            rect: { x: 220, y: 230, width: 200, height: 28 },
          }),
          node({
            role: "AXPopUpButton",
            label: "Theme",
            identifier: "select-theme",
            rect: { x: 220, y: 270, width: 140, height: 28 },
          }),
          ...extraChildren,
        ],
      }),
    ],
  });
}

function makeHarness(
  opts: {
    tree?: DesktopNode;
    desktopOver?: Partial<FakeDesktop>;
    secrets?: string[];
    env?: NodeJS.ProcessEnv;
    rateLimitError?: DesktopError;
    platform?: DesktopPlatform;
  } = {},
) {
  const tree = opts.tree ?? fixtureTree();
  const desktop = defaultDesktop({
    hello: {
      protocol: 1,
      helperVersion: "0.1.0-fake",
      platform: "macos",
      osVersion: "14.5",
      permissions: { accessibility: true, screenRecording: true },
      stopped: false,
    },
    apps: [{ identity: "com.example.fixture", pid: 100, name: "Fixture", frontmost: true }],
    windows: [
      {
        windowId: "w1",
        pid: 100,
        title: "Fixture",
        frame: { x: 200, y: 100, width: 420, height: 300 },
        onScreen: true,
        focused: true,
        minimized: false,
        tree,
      },
    ],
    frontmost: { pid: 100, identity: "com.example.fixture", focusedWindowId: "w1" },
    hit: { pid: 100, windowId: "w1" },
    idleMs: 60_000,
    ...opts.desktopOver,
  });
  const { helper, transport } = fakeHelper(desktop);
  const driver = new DesktopHelperClient(transport);
  const platform = opts.platform ?? "macos";
  const handle: DesktopSessionHandle = {
    engine: DESKTOP_ENGINE_FOR[platform],
    platform,
    target: { identity: "com.example.fixture", pid: 100, name: "Fixture", launched: false },
    driver,
    guard: {
      canonical: (s) => s,
      listed: (id) => id === "com.example.fixture",
      verdict: (_v, id) => ({ kind: "allow", identity: id }),
      take: () => {
        if (opts.rateLimitError) throw opts.rateLimitError;
      },
    },
    windowLock: new SessionWindowLock(),
    close: () => driver.close(),
  };
  const screen = new DesktopScreen(handle);
  const refs = new RefRegistry();
  const secretRegistry = opts.secrets ? { names: () => opts.secrets! } : undefined;
  const actions = new DesktopActionSubstrate(handle, screen, refs, secretRegistry, opts.env ?? {});
  return { actions, helper, desktop, handle, screen, refs };
}

describe("DesktopActionSubstrate: click, fill, press", () => {
  it("clicks an element via AX press first and falls back to pointer only on action-unsupported", async () => {
    const { actions, helper } = makeHarness();
    const ok = await actions.click({ target: { selector: '[identifier="btn-save"]' } });
    expect(ok.ok).toBe(true);
    expect(helper.calls.some((c) => c.method === "act")).toBe(true);
    expect(helper.calls.some((c) => c.method === "pointer")).toBe(false);

    // The element does not list AXPress: fall back to a fenced pointer click.
    helper.calls.length = 0;
    helper.refuse("act", "desktop-action-unsupported", "button does not list AXPress");
    const fallback = await actions.click({ target: { selector: '[identifier="btn-save"]' } });
    expect(fallback.ok).toBe(true);
    expect(helper.calls.some((c) => c.method === "hitTest")).toBe(true);
    const ptr = helper.calls.find((c) => c.method === "pointer");
    expect(ptr?.params).toMatchObject({
      target: { pid: 100, windowId: "w1" },
      event: { kind: "click", at: { x: 280, y: 156 }, button: "left" },
    });
  });

  it("on macOS, a failed AX call (busy app) is returned as it is, with no pointer or key event", async () => {
    const { actions, helper } = makeHarness();
    helper.refuse("act", "desktop-action-failed", "AXError -25204");
    const click = await actions.click({ target: { selector: '[identifier="btn-save"]' } });
    expect(click.ok).toBe(false);
    expect(click.error).toMatch(/^desktop-action-failed: /);

    helper.refuse("setValue", "desktop-action-failed", "AXError -25204");
    const fill = await actions.fill({
      target: { selector: '[identifier="input-name"]' },
      value: "Grace",
    });
    expect(fill.ok).toBe(false);
    expect(fill.error).toMatch(/^desktop-action-failed: /);

    helper.refuse("act", "desktop-action-failed", "AXError -25204");
    const press = await actions.press({
      target: { selector: '[identifier="input-name"]' },
      key: "Enter",
    });
    expect(press.ok).toBe(false);
    expect(press.error).toMatch(/^desktop-action-failed: /);

    for (const sent of ["pointer", "text", "keys"]) {
      expect(helper.calls.some((c) => c.method === sent)).toBe(false);
    }
  });

  it("on Windows, desktop-action-failed (a missing UIA pattern) still falls back to the pointer", async () => {
    const { actions, helper } = makeHarness({ platform: "windows" });
    helper.refuse("act", "desktop-action-failed", "element does not support InvokePattern");
    const click = await actions.click({ target: { selector: '[identifier="btn-save"]' } });
    expect(click.ok).toBe(true);
    expect(helper.calls.some((c) => c.method === "pointer")).toBe(true);
  });

  it("refuses dispatch: direct and supports fenced window-relative coords and right-click", async () => {
    const { actions, helper } = makeHarness();
    const direct = await actions.click({
      target: { selector: '[identifier="btn-save"]' },
      dispatch: "direct",
    });
    expect(direct.ok).toBe(false);
    expect(direct.error).toMatch(/direct/i);

    const coordsClick = await actions.click({
      target: { coords: { x: 40, y: 50 } },
      button: "right",
    });
    expect(coordsClick.ok).toBe(true);
    const ptr = helper.calls.find((c) => c.method === "pointer");
    expect(ptr?.params).toMatchObject({
      event: { kind: "click", at: { x: 240, y: 150 }, button: "right" },
    });
  });

  it("fills via setValue and falls back to click + text when setValue is unsupported", async () => {
    const { actions, helper } = makeHarness();
    const direct = await actions.fill({
      target: { selector: '[identifier="input-name"]' },
      value: "Grace",
    });
    expect(direct.ok).toBe(true);
    expect(helper.calls.some((c) => c.method === "setValue")).toBe(true);
    expect(helper.calls.some((c) => c.method === "text")).toBe(false);

    helper.calls.length = 0;
    helper.refuse("setValue", "desktop-action-unsupported", "not settable");
    const typed = await actions.fill({
      target: { selector: '[identifier="input-name"]' },
      value: "Hopper",
    });
    expect(typed.ok).toBe(true);
    expect(helper.calls.some((c) => c.method === "pointer")).toBe(true);
    const textCall = helper.calls.find((c) => c.method === "text");
    expect(textCall?.params).toMatchObject({ text: "Hopper" });
  });

  it("refuses writing into AXSecureTextField before calling setValue or text", async () => {
    const { actions, helper } = makeHarness();
    const res = await actions.fill({
      target: { selector: '[identifier="input-password"]' },
      value: "hunter2",
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/^desktop-secure-field: /);
    expect(helper.calls.some((c) => c.method === "setValue")).toBe(false);
    expect(helper.calls.some((c) => c.method === "text")).toBe(false);
  });

  it("refuses press targeting a secure password field before focus or keys", async () => {
    const { actions, helper } = makeHarness();
    const res = await actions.press({
      target: { selector: '[identifier="input-password"]' },
      key: "Enter",
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/^desktop-secure-field: /);
    expect(helper.calls.some((c) => c.method === "act")).toBe(false);
    expect(helper.calls.some((c) => c.method === "keys")).toBe(false);
  });

  it("refuses <SECRET> aliases in fill and press BEFORE any tree read or helper call", async () => {
    const { actions, helper } = makeHarness({ secrets: ["API_TOKEN"] });

    const fillRes = await actions.fill({
      target: { selector: '[identifier="input-name"]' },
      value: "<API_TOKEN>",
    });
    expect(fillRes.ok).toBe(false);
    expect(fillRes.error).toMatch(/^native-secret-unsupported:/);
    expect(fillRes.error).toMatch(/API_TOKEN/);
    expect(fillRes.error).toMatch(/macos-app/);
    expect(helper.calls).toHaveLength(0);

    const unregisteredRes = await actions.fill({
      target: { selector: '[identifier="input-name"]' },
      value: "<UNREGISTERED_SECRET>",
    });
    expect(unregisteredRes.ok).toBe(false);
    expect(unregisteredRes.error).toMatch(/UNREGISTERED_SECRET/);
    expect(helper.calls).toHaveLength(0);

    const pressRes = await actions.press({ key: "<API_TOKEN>" });
    expect(pressRes.ok).toBe(false);
    expect(pressRes.error).toMatch(/^native-secret-unsupported:/);
    expect(pressRes.error).toMatch(/API_TOKEN/);
    expect(helper.calls).toHaveLength(0);
  });

  it("passes literal <UNREGISTERED> text cleanly when secrets capability is off", async () => {
    const { actions, helper } = makeHarness();
    const res = await actions.fill({
      target: { selector: '[identifier="input-name"]' },
      value: "<LITERAL>",
    });
    expect(res.ok).toBe(true);
    const setVal = helper.calls.find((c) => c.method === "setValue");
    expect(setVal?.params).toMatchObject({ text: "<LITERAL>" });
  });

  it("press dispatches parsed chords and optionally focuses target element", async () => {
    const { actions, helper } = makeHarness();
    const res = await actions.press({
      target: { selector: '[identifier="input-name"]' },
      key: "Meta+Shift+K",
    });
    expect(res.ok).toBe(true);
    expect(helper.calls.some((c) => c.method === "act")).toBe(true);
    const keysCall = helper.calls.find((c) => c.method === "keys");
    expect(keysCall?.params).toMatchObject({
      chord: { key: "K", modifiers: ["meta", "shift"] },
    });
  });
});

describe("DesktopActionSubstrate: hover, scroll, select, waitFor, doubleClick, drag, mouse", () => {
  it("hover moves pointer to element centre and scroll supports intoView and wheel deltas", async () => {
    const { actions, helper } = makeHarness();
    const hovered = await actions.hover({ target: { selector: '[identifier="btn-save"]' } });
    expect(hovered.ok).toBe(true);
    expect(helper.calls.find((c) => c.method === "pointer")?.params).toMatchObject({
      event: { kind: "move", at: { x: 280, y: 156 } },
    });

    helper.calls.length = 0;
    const intoView = await actions.scroll({ target: { selector: '[identifier="btn-save"]' } });
    expect(intoView.ok).toBe(true);
    expect(helper.calls.find((c) => c.method === "act")?.params).toMatchObject({
      action: "scrollToVisible",
    });

    helper.calls.length = 0;
    const wheel = await actions.scroll({ by: { x: 0, y: 240 } });
    expect(wheel.ok).toBe(true);
    expect(helper.calls.find((c) => c.method === "scroll")?.params).toMatchObject({
      at: { x: 410, y: 250 },
      dx: 0,
      dy: 240,
    });
  });

  it("select and chooseOption open the menu and press the matching option", async () => {
    const { actions, desktop, helper } = makeHarness();
    // Simulate the menu items appearing once the popup menu opens.
    const origWindows = desktop.windows[0]!;
    origWindows.tree = fixtureTree([
      node({
        role: "AXMenu",
        children: [
          node({
            role: "AXMenuItem",
            label: "Dark Mode",
            identifier: "opt-dark",
            rect: { x: 230, y: 310, width: 120, height: 24 },
          }),
        ],
      }),
    ]);

    const res = await actions.chooseOption({
      target: { selector: '[identifier="select-theme"]' },
      option: "Dark",
      exact: false,
    });
    expect(res.ok).toBe(true);
    const actCalls = helper.calls.filter((c) => c.method === "act");
    expect(actCalls.map((c) => (c.params as { action: string }).action)).toEqual([
      "showMenu",
      "press",
    ]);
  });

  it("waitFor matches visible text and never matches masked secure field values", async () => {
    const { actions } = makeHarness();
    const hit = await actions.waitFor({ text: "Save Changes", timeoutMs: 250 });
    expect(hit.ok).toBe(true);

    const secretMiss = await actions.waitFor({ text: "should-never-surface", timeoutMs: 120 });
    expect(secretMiss.ok).toBe(false);
    expect(secretMiss.error).toMatch(/timed out/);
  });

  it("doubleClick, drag (preflight and linear move), and mouse dispatch fenced pointer events", async () => {
    const { actions, helper } = makeHarness();
    const dbl = await actions.doubleClick({ coords: { x: 50, y: 60 } });
    expect(dbl).toEqual({ ok: true, point: { x: 250, y: 160 } });
    expect(helper.calls.find((c) => c.method === "pointer")?.params).toMatchObject({
      event: { kind: "doubleClick", at: { x: 250, y: 160 } },
    });

    helper.calls.length = 0;
    const pre = await actions.drag({
      from: { coords: { x: 20, y: 20 } },
      to: { coords: { x: 120, y: 20 } },
      preflight: true,
    });
    expect(pre.ok).toBe(true);
    expect(pre.preflight?.point).toEqual({ x: 220, y: 120 });
    expect(helper.calls.some((c) => c.method === "pointer")).toBe(false);

    helper.calls.length = 0;
    const dragged = await actions.drag({
      from: { coords: { x: 20, y: 20 } },
      to: { coords: { x: 120, y: 20 } },
      steps: 3,
    });
    expect(dragged).toMatchObject({
      ok: true,
      from: { x: 220, y: 120 },
      to: { x: 320, y: 120 },
      steps: 3,
    });
    const ptrKinds = helper.calls
      .filter((c) => c.method === "pointer")
      .map((c) => (c.params as { event: { kind: string } }).event.kind);
    expect(ptrKinds).toEqual(["down", "move", "move", "move", "up"]);

    helper.calls.length = 0;
    expect(await actions.mouse("move", { x: 80, y: 90 })).toMatchObject({
      ok: true,
      action: "move",
    });
    expect(await actions.mouse("down")).toMatchObject({ ok: true, action: "down" });
    expect(await actions.mouse("up")).toMatchObject({ ok: true, action: "up" });
  });
});

describe("DesktopActionSubstrate: fill where the value cannot be set", () => {
  const FIELD = { selector: '[identifier="input-notes"]' };

  function prefilled(focused: boolean): DesktopNode {
    return fixtureTree([
      node({
        role: "AXTextField",
        label: "Notes",
        identifier: "input-notes",
        value: "old text",
        focused,
        rect: { x: 220, y: 320, width: 200, height: 28 },
      }),
    ]);
  }

  const SELECT_ALL = ["meta+ArrowUp", "meta+shift+ArrowDown"];

  function typing(focused = true) {
    const harness = makeHarness({ tree: prefilled(focused) });
    harness.helper.refuse("setValue", "desktop-action-unsupported", "not settable");
    const input = () =>
      harness.helper.calls
        .filter((c) => c.method === "keys" || c.method === "text")
        .map((c) => {
          const p = c.params as { chord?: { key: string; modifiers: string[] }; text?: string };
          return p.chord ? [...p.chord.modifiers, p.chord.key].join("+") : `text:${p.text}`;
        });
    return { ...harness, input };
  }

  it("selects all before typing over a prefilled field", async () => {
    const { actions, input } = typing();
    const res = await actions.fill({ target: FIELD, value: "new" });
    expect(res.ok).toBe(true);
    expect(input()).toEqual([...SELECT_ALL, "text:new"]);
  });

  it("does the same for a coords target", async () => {
    const { actions, input } = typing();
    const res = await actions.fill({ target: { coords: { x: 40, y: 230 } }, value: "new" });
    expect(res.ok).toBe(true);
    expect(input()).toEqual([...SELECT_ALL, "text:new"]);
  });

  it("selects all and deletes for an empty value", async () => {
    const { actions, input } = typing();
    await actions.fill({ target: FIELD, value: "" });
    expect(input()).toEqual([...SELECT_ALL, "Backspace"]);
  });

  it("never sends a letter with a modifier on macOS", async () => {
    const { actions, helper } = typing();
    await actions.fill({ target: FIELD, value: "new" });
    await actions.fill({ target: { coords: { x: 40, y: 230 } }, value: "" });
    const chords = helper.calls
      .filter((c) => c.method === "keys")
      .map((c) => (c.params as { chord: { key: string; modifiers: string[] } }).chord);
    expect(chords.length).toBeGreaterThan(0);
    expect(chords.filter((c) => c.modifiers.length > 0 && c.key.length === 1)).toEqual([]);
  });

  it("only types, and warns, when focus on the field is not confirmed", async () => {
    const { actions, input } = typing(false);
    const res = await actions.fill({ target: FIELD, value: "new" });
    expect(res.ok).toBe(true);
    expect(input()).toEqual(["text:new"]);
    expect(res.warnings.join(" ")).toMatch(/may remain/);
  });

  it("reports an empty value it could not clear as a failure", async () => {
    const { actions, input } = typing(false);
    const res = await actions.fill({ target: FIELD, value: "" });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/was not cleared/);
    expect(input()).toEqual([]);
  });

  it("does not press the chord in a terminal", async () => {
    const { actions, handle, input } = typing();
    handle.target.identity = "com.apple.Terminal";
    await actions.fill({ target: { coords: { x: 40, y: 230 } }, value: "ls" });
    expect(input()).toEqual(["text:ls"]);
  });
});

describe("DesktopActionSubstrate: a drag that fails part way", () => {
  const args = { from: { coords: { x: 20, y: 20 } }, to: { coords: { x: 120, y: 20 } }, steps: 4 };

  /** Record every pointer event, and throw for the ones `fail` names. */
  function failingPointer(
    handle: DesktopSessionHandle,
    fail: (kind: string, moves: number) => boolean,
  ) {
    const sent: Array<{ kind: string; at: { x: number; y: number } }> = [];
    let moves = 0;
    handle.driver.pointer = async (_target, event) => {
      sent.push({ kind: event.kind, at: event.at });
      if (event.kind === "move") moves += 1;
      if (fail(event.kind, moves)) throw new Error(`${event.kind} failed`);
    };
    return sent;
  }

  it("releases the button at the last point reached and reports the move error", async () => {
    const { actions, handle } = makeHarness();
    const sent = failingPointer(handle, (kind, moves) => kind === "move" && moves === 2);
    await expect(actions.drag(args)).rejects.toThrow(
      /^move failed .*released.*may have clicked or dropped/,
    );
    expect(sent.map((e) => e.kind)).toEqual(["down", "move", "move", "up"]);
    expect(sent.at(-1)?.at).toEqual({ x: 245, y: 120 });
  });

  it("says the button may still be held when the release fails too", async () => {
    const { actions, handle } = makeHarness();
    const sent = failingPointer(handle, (kind) => kind !== "down");
    await expect(actions.drag(args)).rejects.toThrow(
      /^move failed .*may still be held down.*`mouse_up`.*up failed/,
    );
    expect(sent.filter((e) => e.kind === "up")).toHaveLength(1);
  });
});

describe("DesktopActionSubstrate: ActionResult.structure and guard-rail propagation", () => {
  it("populates ActionResult.structure.appeared when an action opens a dialog", async () => {
    const { actions, desktop, handle } = makeHarness();
    const origAct = handle.driver.act.bind(handle.driver);
    handle.driver.act = async (el, act) => {
      await origAct(el, act);
      desktop.windows[0]!.tree = fixtureTree([
        node({
          role: "AXSheet",
          label: "Confirm Save",
          rect: { x: 240, y: 140, width: 300, height: 160 },
        }),
      ]);
    };

    const res = await actions.click({ target: { selector: '[identifier="btn-save"]' } });
    expect(res.ok).toBe(true);
    expect(res.structure.appeared).toEqual([
      expect.objectContaining({ role: "dialog", name: "Confirm Save" }),
    ]);
  });

  it("never degrades guard-rail refusals (stopped, human-active, focus-moved, rate-limit) to fallback", async () => {
    // Operator stopped during act -> no pointer fallback.
    const h1 = makeHarness();
    h1.helper.refuse("act", DESKTOP_CODES.stopped, "operator pressed Stop");
    const r1 = await h1.actions.click({ target: { selector: '[identifier="btn-save"]' } });
    expect(r1.ok).toBe(false);
    expect(r1.error).toMatch(/^desktop-stopped-by-operator: /);
    expect(h1.helper.calls.some((c) => c.method === "pointer")).toBe(false);

    // Human active blocks before act or pointer.
    const h2 = makeHarness({ desktopOver: { idleMs: 400 } });
    const r2 = await h2.actions.click({ target: { selector: '[identifier="btn-save"]' } });
    expect(r2.ok).toBe(false);
    expect(r2.error).toMatch(/^desktop-human-active: /);
    expect(h2.helper.calls.some((c) => c.method === "act")).toBe(false);

    // Focus moved mid-chunk during text fallback propagates verbatim.
    const h3 = makeHarness();
    h3.helper.refuse("setValue", "desktop-action-unsupported", "not settable");
    h3.helper.refuse("text", DESKTOP_CODES.focusMoved, "focus moved after 32 chars", { sent: 32 });
    const r3 = await h3.actions.fill({
      target: { selector: '[identifier="input-name"]' },
      value: "a".repeat(64),
    });
    expect(r3.ok).toBe(false);
    expect(r3.error).toMatch(/^desktop-focus-moved: /);

    // Rate limit refuses before calling helper act/pointer.
    const h4 = makeHarness({
      rateLimitError: new DesktopError(DESKTOP_CODES.rateLimit, "input limit reached"),
    });
    const r4 = await h4.actions.click({ target: { selector: '[identifier="btn-save"]' } });
    expect(r4.ok).toBe(false);
    expect(r4.error).toMatch(/^desktop-rate-limit: /);
    expect(h4.helper.calls.some((c) => c.method === "act")).toBe(false);
  });
});

describe("DesktopActionSubstrate: shortcut", () => {
  type Helper = ReturnType<typeof makeHarness>["helper"];
  const sentChords = (helper: Helper) =>
    helper.calls
      .filter((c) => c.method === "keys")
      .map((c) => (c.params as { chord: unknown }).chord);
  const count = (helper: Helper, method: string) =>
    helper.methods().filter((m) => m === method).length;

  it("sends a chord sequence after one human-first check, one fence and one charge", async () => {
    let charges = 0;
    const h = makeHarness();
    h.handle.guard.take = () => {
      charges += 1;
    };
    const keys = ["Meta+A", "Cmd+C", "Control+Shift+K"];
    const res = await h.actions.shortcut({ keys });
    expect(res).toMatchObject({ ok: true, sent: 3, keys });
    expect(charges).toBe(1);
    expect(count(h.helper, "humanIdleMs")).toBe(1);
    expect(count(h.helper, "frontmost")).toBe(1);
    expect(sentChords(h.helper)).toEqual([
      { key: "A", modifiers: ["meta"] },
      { key: "C", modifiers: ["meta"] },
      { key: "K", modifiers: ["control", "shift"] },
    ]);
    expect(res.clipboardNote).toMatch(/OS clipboard itself/);
    expect(res.note).toMatch(/cannot say whether the app handled them/);
  });

  it("omits the clipboard note when no chord is copy, cut or paste", async () => {
    const { actions } = makeHarness();
    const res = await actions.shortcut({ keys: ["Meta+T"] });
    expect(res.ok).toBe(true);
    expect(res.clipboardNote).toBeUndefined();
  });

  it("refuses an invalid chord anywhere in the list before any helper call", async () => {
    const { actions, helper } = makeHarness();
    const res = await actions.shortcut({ keys: ["Meta+T", "Hyper+X"] });
    expect(res).toMatchObject({ ok: false, sent: 0 });
    expect(res.error).toMatch(/^desktop-key-invalid: unknown modifier "Hyper"/);
    expect(helper.calls).toHaveLength(0);
  });

  it("refuses <SECRET> aliases and over-long sequences before any helper call", async () => {
    const { actions, helper } = makeHarness({ secrets: ["API_TOKEN"] });
    const alias = await actions.shortcut({ keys: ["Meta+A", "<API_TOKEN>"] });
    expect(alias.ok).toBe(false);
    expect(alias.error).toMatch(/^native-secret-unsupported:/);
    const long = await actions.shortcut({ keys: Array.from({ length: 9 }, () => "Tab") });
    expect(long.ok).toBe(false);
    expect(long.error).toMatch(/^desktop-shortcut-too-long: 9 chords/);
    expect(helper.calls).toHaveLength(0);
  });

  it("refuses while the person is active and sends no key", async () => {
    const { actions, helper } = makeHarness({ desktopOver: { idleMs: 400 } });
    const res = await actions.shortcut({ keys: ["Meta+T"] });
    expect(res).toMatchObject({ ok: false, sent: 0 });
    expect(res.error).toMatch(/^desktop-human-active: /);
    expect(helper.methods()).not.toContain("keys");
  });

  it("stops at the first failing chord and reports how many went out", async () => {
    const { actions, helper, handle } = makeHarness();
    const send = handle.driver.keys.bind(handle.driver);
    let attempts = 0;
    handle.driver.keys = async (target, chord) => {
      attempts += 1;
      if (attempts === 2) {
        throw new DesktopError(DESKTOP_CODES.humanActive, "human typed mid-sequence");
      }
      return send(target, chord);
    };
    const res = await actions.shortcut({ keys: ["Meta+A", "Meta+C", "Meta+V"] });
    expect(res).toMatchObject({ ok: false, sent: 1 });
    expect(res.error).toMatch(/^desktop-human-active: human typed mid-sequence/);
    expect(attempts).toBe(2);
    expect(sentChords(helper)).toEqual([{ key: "A", modifiers: ["meta"] }]);
  });

  it("focuses a target element first, and refuses a secure field before focus or keys", async () => {
    const h = makeHarness();
    const ok = await h.actions.shortcut({
      keys: ["Meta+A"],
      target: { selector: '[identifier="input-name"]' },
    });
    expect(ok.ok).toBe(true);
    expect(h.helper.methods().filter((m) => m === "act" || m === "keys")).toEqual(["act", "keys"]);

    const s = makeHarness();
    const secure = await s.actions.shortcut({
      keys: ["Meta+V"],
      target: { selector: '[identifier="input-password"]' },
    });
    expect(secure).toMatchObject({ ok: false, sent: 0 });
    expect(secure.error).toMatch(/^desktop-secure-field: /);
    expect(s.helper.methods()).not.toContain("act");
    expect(s.helper.methods()).not.toContain("keys");
  });
});
