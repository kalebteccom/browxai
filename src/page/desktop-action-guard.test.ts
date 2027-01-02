// Unit tests for shared desktop action guard rails, key-chord parsing,
// coordinate projection, secure-field refusal, and fail-closed fallback checks.

import { describe, expect, it } from "vitest";
import { DesktopHelperClient } from "../engine/adapters/desktop/desktop-client.js";
import { SessionWindowLock } from "../engine/adapters/desktop/desktop-lease.js";
import {
  defaultDesktop,
  fakeHelper,
  node,
} from "../engine/adapters/desktop/__fixtures__/fake-helper.js";
import {
  DesktopError,
  DESKTOP_CODES,
  type DesktopSessionHandle,
  type DesktopWindow,
} from "../engine/index.js";
import {
  assertNotSecureField,
  isActionFallbackError,
  parseDesktopKeyChord,
  preflightDesktopInput,
  rectCenter,
  resolveDesktopElement,
  verifyPointerPoint,
  windowCoordsToScreen,
} from "./desktop-action-guard.js";
import { DesktopScreen } from "./desktop-screen.js";
import { DesktopElementSubstrate } from "./element-substrate-desktop.js";
import { find } from "./find.js";
import { RefRegistry } from "./refs.js";
import { DesktopSnapshotSubstrate } from "./snapshot-substrate-desktop.js";

const WINDOW: DesktopWindow = {
  windowId: "w1",
  pid: 100,
  title: "Fixture",
  frame: { x: 200, y: 100, width: 400, height: 300 },
  onScreen: true,
  focused: true,
  minimized: false,
};

function makeHandle(
  opts: {
    idleMs?: number;
    frontmostPid?: number;
    frontmostId?: string;
    listed?: (id: string) => boolean;
    hitPid?: number;
    hitWindowId?: string;
    rateLimitError?: DesktopError;
    tree?: ReturnType<typeof node>;
  } = {},
): { handle: DesktopSessionHandle; helper: ReturnType<typeof fakeHelper>["helper"] } {
  const desktop = defaultDesktop({
    windows: [{ ...WINDOW, tree: opts.tree ?? node({ role: "AXWindow", label: "Fixture" }) }],
    frontmost: {
      pid: opts.frontmostPid ?? 100,
      identity: opts.frontmostId ?? "exe:/usr/bin/fixture-app",
      focusedWindowId: "w1",
    },
    hit: { pid: opts.hitPid ?? 100, windowId: opts.hitWindowId ?? "w1" },
    idleMs: opts.idleMs ?? 60_000,
  });
  const { helper, transport } = fakeHelper(desktop);
  const driver = new DesktopHelperClient(transport);
  const handle: DesktopSessionHandle = {
    engine: "macos-app",
    platform: "macos",
    target: { identity: "exe:/usr/bin/fixture-app", pid: 100, name: "Fixture" },
    driver,
    guard: {
      canonical: (s) => s,
      listed: opts.listed ?? ((id) => id === "exe:/usr/bin/fixture-app"),
      verdict: (_v, id) => ({ kind: "allow", identity: id }),
      take: () => {
        if (opts.rateLimitError) throw opts.rateLimitError;
      },
    },
    windowLock: new SessionWindowLock(),
    close: () => driver.close(),
  };
  return { handle, helper };
}

describe("parseDesktopKeyChord", () => {
  it("parses single keys, modifier aliases, and literal plus", () => {
    expect(parseDesktopKeyChord("Enter")).toEqual({ key: "Enter", modifiers: [] });
    expect(parseDesktopKeyChord("+")).toEqual({ key: "+", modifiers: [] });
    expect(parseDesktopKeyChord("Control+Shift+A")).toEqual({
      key: "A",
      modifiers: ["control", "shift"],
    });
    expect(parseDesktopKeyChord("Cmd+Opt+Ctrl+S")).toEqual({
      key: "S",
      modifiers: ["meta", "alt", "control"],
    });
    expect(parseDesktopKeyChord("Meta+Command+k")).toEqual({
      key: "k",
      modifiers: ["meta"],
    });
  });

  it("parses a chord that ends in plus, and a space", () => {
    expect(parseDesktopKeyChord("Control++")).toEqual({ key: "+", modifiers: ["control"] });
    expect(parseDesktopKeyChord("Meta+Shift++")).toEqual({
      key: "+",
      modifiers: ["meta", "shift"],
    });
    expect(parseDesktopKeyChord(" ")).toEqual({ key: "Space", modifiers: [] });
    expect(parseDesktopKeyChord("Control+ ")).toEqual({ key: "Space", modifiers: ["control"] });
    expect(parseDesktopKeyChord(" Enter ")).toEqual({ key: "Enter", modifiers: [] });
  });

  it("refuses empty keys, trailing plus, and unknown modifiers", () => {
    expect(() => parseDesktopKeyChord("   ")).toThrow(/^desktop-key-invalid: /);
    expect(() => parseDesktopKeyChord("Control+")).toThrow(/^desktop-key-invalid: /);
    expect(() => parseDesktopKeyChord("Hyper+X")).toThrow(/^desktop-key-invalid: /);
  });
});

describe("isActionFallbackError", () => {
  const unsupported = new DesktopError("desktop-action-unsupported", "no AXPress");
  const failed = new DesktopError("desktop-action-failed", "AXError -25204");
  const linuxUnsupported = new DesktopError("linux-app-action-unsupported", "no act");

  it("macOS falls back only when the element lacks the action, never on a failed call", () => {
    expect(isActionFallbackError(unsupported, "macos")).toBe(true);
    // A busy app answers kAXErrorCannotComplete: the pointer must not stand in for it.
    expect(isActionFallbackError(failed, "macos")).toBe(false);
    expect(isActionFallbackError(linuxUnsupported, "macos")).toBe(false);
  });

  it("Windows keeps falling back on desktop-action-failed, its missing-pattern code", () => {
    expect(isActionFallbackError(failed, "windows")).toBe(true);
    expect(isActionFallbackError(unsupported, "windows")).toBe(true);
    expect(isActionFallbackError(linuxUnsupported, "windows")).toBe(false);
  });

  it("Linux keeps its earlier set", () => {
    expect(isActionFallbackError(linuxUnsupported, "linux")).toBe(true);
    expect(isActionFallbackError(unsupported, "linux")).toBe(true);
    expect(isActionFallbackError(failed, "linux")).toBe(true);
  });

  it.each(["macos", "windows", "linux"] as const)(
    "[%s] every guard refusal or transport error propagates without fallback",
    (platform) => {
      for (const code of [
        DESKTOP_CODES.notFrontmost,
        DESKTOP_CODES.windowNotFrontmost,
        DESKTOP_CODES.humanActive,
        DESKTOP_CODES.pointNotInTarget,
        DESKTOP_CODES.stopped,
        DESKTOP_CODES.secureField,
        DESKTOP_CODES.staleElement,
      ]) {
        expect(isActionFallbackError(new DesktopError(code, "guard"), platform)).toBe(false);
      }
      expect(isActionFallbackError(new Error("generic failure"), platform)).toBe(false);
    },
  );
});

describe("coordinate projection and bounds", () => {
  it("projects window-relative coordinates into screen space and rejects outside points", () => {
    expect(windowCoordsToScreen({ x: 25, y: 40 }, WINDOW)).toEqual({ x: 225, y: 140 });
    expect(() => windowCoordsToScreen({ x: -1, y: 10 }, WINDOW)).toThrow(
      /^desktop-point-not-in-target: /,
    );
    expect(() => windowCoordsToScreen({ x: 400, y: 10 }, WINDOW)).toThrow(
      /^desktop-point-not-in-target: /,
    );
  });

  it("computes rounded rect centre", () => {
    const n = node({ role: "AXButton", rect: { x: 210, y: 120, width: 101, height: 31 } });
    expect(rectCenter(n)).toEqual({ x: 261, y: 136 });
  });
});

describe("preflightDesktopInput", () => {
  it("passes when idle, frontmost, inside bounds, hit-tested, and under rate limits", async () => {
    const { handle, helper } = makeHandle();
    const target = await preflightDesktopInput(handle, WINDOW, {}, { point: { x: 250, y: 150 } });
    expect(target).toEqual({ pid: 100, windowId: "w1" });
    expect(helper.methods()).toEqual(["humanIdleMs", "frontmost", "hitTest"]);
  });

  it("refuses a window other than the session's granted one before calling the helper", async () => {
    const { handle, helper } = makeHandle();
    handle.windowLock.grant("w2");
    await expect(preflightDesktopInput(handle, WINDOW, {})).rejects.toThrow(
      /^desktop-target-window-not-frontmost: /,
    );
    expect(helper.methods()).toEqual([]);
  });

  it("binds an unbound lock to the first action's window, then refuses another window", async () => {
    const { handle, helper } = makeHandle();
    expect(handle.windowLock.windowId).toBeUndefined();
    await preflightDesktopInput(handle, WINDOW, {});
    expect(handle.windowLock.windowId).toBe("w1");
    const before = helper.methods().length;
    const other = { ...WINDOW, windowId: "w2" };
    await expect(preflightDesktopInput(handle, other, {})).rejects.toThrow(
      /^desktop-target-window-not-frontmost: /,
    );
    expect(helper.methods().length).toBe(before);
    expect(handle.windowLock.windowId).toBe("w1");
  });

  it("never binds a synthetic macOS window id and refuses input to it", async () => {
    const { handle, helper } = makeHandle();
    const synthetic = { ...WINDOW, windowId: "ax-100-0" };
    await expect(preflightDesktopInput(handle, synthetic, {})).rejects.toThrow(
      /^desktop-target-window-not-frontmost: .*move or resize one of the windows/,
    );
    expect(handle.windowLock.windowId).toBeUndefined();
    expect(helper.methods()).toEqual([]);
  });

  it("refuses when the key window is another window of the target app", async () => {
    const { handle, helper } = makeHandle();
    helper.desktop.frontmost = { pid: 100, focusedWindowId: "w9" };
    await expect(preflightDesktopInput(handle, WINDOW, {})).rejects.toThrow(
      /^desktop-target-window-not-frontmost: /,
    );
  });

  it("refuses inside-window violations before calling the helper", async () => {
    const { handle, helper } = makeHandle();
    await expect(
      preflightDesktopInput(handle, WINDOW, {}, { point: { x: 10, y: 10 } }),
    ).rejects.toThrow(/^desktop-point-not-in-target: /);
    expect(helper.methods()).toEqual([]);
  });

  it("refuses when human idle time is below default 1500 ms or custom BROWX_DESKTOP_HUMAN_IDLE_MS", async () => {
    const { handle } = makeHandle({ idleMs: 900 });
    await expect(preflightDesktopInput(handle, WINDOW, {})).rejects.toThrow(
      /^desktop-human-active: /,
    );
    // Raising custom idle threshold catches a 2000 ms idle reading.
    const { handle: h2 } = makeHandle({ idleMs: 2_000 });
    await expect(
      preflightDesktopInput(h2, WINDOW, { BROWX_DESKTOP_HUMAN_IDLE_MS: "5000" }),
    ).rejects.toThrow(/^desktop-human-active: /);
  });

  it("does not read the idle time when the pause is off", async () => {
    const { handle, helper } = makeHandle({ idleMs: 0 });
    await preflightDesktopInput(handle, WINDOW, { BROWX_DESKTOP_HUMAN_IDLE_MS: "0" });
    expect(helper.methods()).toEqual(["frontmost"]);
  });

  it("refuses non-frontmost target and redacts unlisted frontmost app identity", async () => {
    const { handle } = makeHandle({
      frontmostPid: 999,
      frontmostId: "com.secret.wallet",
      listed: (id) => id === "exe:/usr/bin/fixture-app",
    });
    const err = await preflightDesktopInput(handle, WINDOW, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DesktopError);
    expect((err as DesktopError).code).toBe(DESKTOP_CODES.notFrontmost);
    expect((err as DesktopError).message).not.toContain("com.secret.wallet");
    expect((err as DesktopError).message).toContain("another app");
  });

  it("refuses when another window occludes the hit-test point", async () => {
    const { handle } = makeHandle({ hitPid: 777, hitWindowId: "other-win" });
    await expect(
      preflightDesktopInput(handle, WINDOW, {}, { point: { x: 250, y: 150 } }),
    ).rejects.toThrow(/^desktop-point-not-in-target: /);
  });

  it("propagates rate-limit refusals", async () => {
    const { handle } = makeHandle({
      rateLimitError: new DesktopError(DESKTOP_CODES.rateLimit, "too fast"),
    });
    await expect(preflightDesktopInput(handle, WINDOW, {})).rejects.toThrow(
      /^desktop-rate-limit: /,
    );
  });

  it("verifyPointerPoint enforces both bounds and hitTest", async () => {
    // Foreign process at point is refused by G7 hitTestFence.
    const { handle: foreign } = makeHandle({ hitPid: 999, hitWindowId: "w2" });
    await expect(verifyPointerPoint(foreign, WINDOW, { x: 250, y: 150 })).rejects.toThrow(
      /^desktop-point-not-in-target: /,
    );
    // Point outside the target window frame is refused before hitTest.
    await expect(verifyPointerPoint(foreign, WINDOW, { x: 10, y: 10 })).rejects.toThrow(
      /^desktop-point-not-in-target: /,
    );
    // Another window of the same target pid (such as a sheet or menu) is allowed by G7.
    const { handle: samePid } = makeHandle({ hitPid: 100, hitWindowId: "w2" });
    await expect(verifyPointerPoint(samePid, WINDOW, { x: 250, y: 150 })).resolves.toEqual({
      pid: 100,
      windowId: "w1",
    });
  });
});

describe("assertNotSecureField and resolveDesktopElement", () => {
  it("refuses secure fields and allows normal fields", () => {
    expect(() => assertNotSecureField(node({ role: "AXTextField", secure: false }))).not.toThrow();
    expect(() => assertNotSecureField(node({ role: "AXSecureTextField", secure: true }))).toThrow(
      /^desktop-secure-field: /,
    );
  });

  it("finds a box for each of two buttons of one name and refuses to act on their refs", async () => {
    const children = [120, 160].map((y) =>
      node({ role: "AXButton", label: "Delete", rect: { x: 220, y, width: 80, height: 30 } }),
    );
    const { handle } = makeHandle({ tree: node({ role: "AXWindow", children }) });
    const screen = new DesktopScreen(handle);
    const refs = new RefRegistry();
    const elements = new DesktopElementSubstrate(screen, refs, handle.engine);
    const { candidates } = await find(
      elements,
      new DesktopSnapshotSubstrate(screen, handle.engine),
      refs,
      {
        query: "delete",
        testAttributes: [],
      },
    );
    expect(candidates.map((c) => [c.clipped, c.actionable])).toEqual([
      [false, true],
      [false, true],
    ]);
    for (const candidate of candidates) {
      const found = await resolveDesktopElement(screen, refs, { ref: candidate.ref });
      expect(found).toMatchObject({
        kind: "refusal",
        reason: "unaddressable-target",
        hint: expect.stringMatching(/`coords`.*testID/),
      });
    }
  });

  it("resolves unique elements with unpruned indexPath and refuses stale or ambiguous targets", async () => {
    const tree = node({
      role: "AXWindow",
      label: "Fixture",
      children: [
        node({
          role: "AXGroup",
          children: [
            node({ role: "AXButton", label: "Save", identifier: "save-btn" }),
            node({ role: "AXButton", label: "Duplicate" }),
            node({ role: "AXButton", label: "Duplicate" }),
          ],
        }),
      ],
    });
    const { handle } = makeHandle({ tree });
    const screen = new DesktopScreen(handle);
    const refs = new RefRegistry();

    const unique = await resolveDesktopElement(screen, refs, {
      selector: '[identifier="save-btn"]',
    });
    expect("kind" in unique).toBe(false);
    if ("kind" in unique) throw new Error("expected resolved element");
    expect(unique.elementPath).toEqual({
      pid: 100,
      windowId: "w1",
      identifier: "save-btn",
      indexPath: [0, 0],
      role: "AXButton",
      label: "Save",
    });

    // A role and name selector with no identifier: the path carries the raw
    // role and label, so the helper can check the node and re-find it when
    // its index moved.
    const byName = await resolveDesktopElement(screen, refs, {
      selector: 'role=button[name="Save"]',
    });
    if ("kind" in byName) throw new Error("expected resolved element");
    expect(byName.elementPath).toMatchObject({
      indexPath: [0, 0],
      role: "AXButton",
      label: "Save",
    });

    const missing = await resolveDesktopElement(screen, refs, {
      selector: '[identifier="does-not-exist"]',
    });
    expect(missing).toMatchObject({ kind: "refusal", reason: "stale-element" });

    const ambiguous = await resolveDesktopElement(screen, refs, {
      selector: 'role=button[name="Duplicate"]',
    });
    expect(ambiguous).toMatchObject({ kind: "refusal", reason: "unaddressable-target" });
  });
});
