// Desktop hierarchy mapping, golden tree test (hand-written, NOT recorded),
// budget/truncation warnings, secure field masking, element re-resolution,
// capture cropping, target identity, and desktop action substrate smoke test.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { DesktopNode, DesktopSessionHandle, DesktopTree } from "../engine/index.js";
import { DesktopHelperClient } from "../engine/adapters/desktop/desktop-client.js";
import { SessionWindowLock } from "../engine/adapters/desktop/desktop-lease.js";
import {
  defaultDesktop,
  fakeHelper,
  node,
} from "../engine/adapters/desktop/__fixtures__/fake-helper.js";
import { walk } from "./a11y-types.js";
import { DesktopActionSubstrate } from "./action-substrate-desktop.js";
import { DesktopCaptureSubstrate } from "./capture-substrate-desktop.js";
import {
  composeDesktopTree,
  countDesktopAddressable,
  DESKTOP_IDENTIFIER_ATTR,
  desktopElementPathOf,
  desktopTreeWarnings,
} from "./desktop-hierarchy.js";
import { DesktopScreen } from "./desktop-screen.js";
import { DesktopElementSubstrate } from "./element-substrate-desktop.js";
import { pngSize } from "./native-png-crop.js";
import { RefRegistry } from "./refs.js";
import { DesktopSnapshotSubstrate } from "./snapshot-substrate-desktop.js";
import { DesktopTargetSubstrate } from "./target-substrate-desktop.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDEN_PATH = join(HERE, "../engine/__fixtures__/desktop-macos-tree.golden.json");
const GOLDEN = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as DesktopTree & { _note: string };

/** Build a valid solid-colour RGBA PNG buffer of `width x height` for crop tests. */
function makePng(width: number, height: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type: string, body: Buffer): Buffer => {
    const out = Buffer.alloc(12 + body.length);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, "ascii");
    body.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.writeUInt8(8, 8);
  ihdr.writeUInt8(6, 9);
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) raw[y * (width * 4 + 1)] = 0;
  return Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeHandle(
  root: DesktopNode,
  opts: { png?: Buffer; truncated?: DesktopTree["truncated"] } = {},
): DesktopSessionHandle {
  const desktop = defaultDesktop({
    hello: {
      protocol: 1,
      helperVersion: "0.1.0-fake",
      platform: "macos",
      osVersion: "14.5",
      permissions: { accessibility: true, screenRecording: true },
      stopped: false,
    },
    apps: [{ identity: "com.example.fixture", pid: 5100, name: "Fixture", frontmost: true }],
    windows: [
      {
        windowId: "4201",
        pid: 5100,
        title: "Browxai macOS Fixture",
        frame: { x: 200, y: 200, width: 420, height: 260 },
        onScreen: true,
        focused: true,
        minimized: false,
        tree: root,
      },
    ],
    frontmost: { pid: 5100, identity: "com.example.fixture", focusedWindowId: "4201" },
    hit: { pid: 5100, windowId: "4201" },
    idleMs: 60_000,
  });
  const { transport } = fakeHelper(desktop);
  const client = new DesktopHelperClient(transport);
  const png = opts.png ?? makePng(420, 260);
  const driver = Object.assign(client, {
    tree: async () => ({
      root,
      nodes: 9,
      ms: 12,
      ...(opts.truncated ? { truncated: opts.truncated } : {}),
    }),
    captureWindow: async () => ({ png, width: 420, height: 260 }),
  });
  return {
    engine: "macos-app",
    platform: "macos",
    target: { identity: "com.example.fixture", pid: 5100, name: "Fixture" },
    driver,
    guard: {
      canonical: (s) => s,
      listed: () => true,
      verdict: (_v, id) => ({ kind: "allow", identity: id }),
      take: () => undefined,
    },
    windowLock: new SessionWindowLock(),
    close: () => driver.close(),
  };
}

describe("desktop select", () => {
  it("refuses several values before it reads the window", async () => {
    const handle = makeHandle(node({ role: "AXWindow" }));
    const refs = new RefRegistry();
    const screen = new DesktopScreen(handle);
    const actions = new DesktopActionSubstrate(handle, screen, refs);
    const result = await actions.select({ target: { selector: "~size" }, values: ["S", "M"] });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("one option");
  });
});

describe("desktop element paths", () => {
  it("an element path carries the raw role and label for the helper's check", () => {
    const link = node({ role: "AXLink", label: "Docs" });
    expect(desktopElementPathOf(link, [0, 3])).toEqual({
      pid: 100,
      windowId: "w1",
      indexPath: [0, 3],
      role: "AXLink",
      label: "Docs",
    });
    const unnamed = node({ role: "AXGroup", identifier: "g1" });
    expect(desktopElementPathOf(unnamed, [])).toEqual({
      pid: 100,
      windowId: "w1",
      indexPath: [],
      identifier: "g1",
      role: "AXGroup",
    });
  });
});

describe("desktop checked state", () => {
  it("shows the helper's checked state on check boxes and radios and drops the raw value", () => {
    const tree = node({
      role: "AXWindow",
      children: [
        node({ role: "AXCheckBox", label: "On", value: "1", checked: "true" }),
        node({ role: "AXCheckBox", label: "Off", value: "0", checked: "false" }),
        node({ role: "AXCheckBox", label: "Some", value: "2", checked: "mixed" }),
        node({ role: "AXRadioButton", label: "Pick", value: "1", checked: "true" }),
        node({ role: "AXCheckBox", label: "Old helper", value: "1" }),
        node({
          role: "AXTabGroup",
          children: [
            node({ role: "AXRadioButton", label: "Tab", checked: "true", selected: true }),
          ],
        }),
      ],
    });
    const { root } = composeDesktopTree("macos", tree, new RefRegistry());
    const byName = new Map([...walk(root)].map((x) => [x.node.name, x.node]));
    expect(byName.get("On")).toMatchObject({ role: "checkbox", checked: true });
    expect(byName.get("On")?.value).toBeUndefined();
    expect(byName.get("Off")).toMatchObject({ checked: false });
    expect(byName.get("Some")).toMatchObject({ checked: "mixed" });
    expect(byName.get("Pick")).toMatchObject({ role: "radio", checked: true });
    // A helper without the field shows the raw value as before.
    expect(byName.get("Old helper")?.checked).toBeUndefined();
    expect(byName.get("Old helper")?.value).toBe("1");
    // A radio button inside a tab group is a tab: selected, never checked.
    expect(byName.get("Tab")).toMatchObject({ role: "tab", selected: true });
    expect(byName.get("Tab")?.checked).toBeUndefined();
  });

  it("never shows a checked state on a secure node", () => {
    const tree = node({
      role: "AXWindow",
      children: [node({ role: "AXCheckBox", label: "Odd", secure: true, checked: "true" })],
    });
    const { root } = composeDesktopTree("macos", tree, new RefRegistry());
    const odd = [...walk(root)].find((x) => x.node.name === "Odd")?.node;
    expect(odd?.checked).toBeUndefined();
  });
});

describe("composeDesktopTree from hand-written macOS golden", () => {
  it("maps roles, contextual tab role, identifiers, and masks secure field values", () => {
    expect(GOLDEN._note).toContain("NOT recorded");
    const refs = new RefRegistry();
    const { root } = composeDesktopTree("macos", GOLDEN.root, refs, {
      frameId: "4201",
      prune: true,
    });

    const nodes = [...walk(root)].map((x) => x.node);
    const submit = nodes.find((n) => n.testId === "fixture-submit-button");
    expect(submit).toMatchObject({
      role: "button",
      name: "Save Changes",
      testId: "fixture-submit-button",
      testIdAttr: DESKTOP_IDENTIFIER_ATTR,
      tag: "AXButton",
    });

    // AXRadioButton inside AXTabGroup maps to `tab`.
    const tab = nodes.find((n) => n.testId === "tab-general");
    expect(tab?.role).toBe("tab");
    expect(tab?.selected).toBe(true);

    // Secure password field never leaks raw value.
    const password = nodes.find((n) => n.testId === "fixture-password-input");
    expect(password?.role).toBe("textbox");
    expect(password?.value).toBe("<secure>");
    expect(password?.text).toBeUndefined();
    expect(JSON.stringify(root)).not.toContain("should-never-appear");

    // Pruned out the unnamed empty AXGroup leaf.
    expect(nodes.filter((n) => n.role === "generic")).toHaveLength(1);
  });

  it("tier-1 identifier ref survives a layout move across wrapper depth", () => {
    const refs = new RefRegistry();
    const first = composeDesktopTree("macos", GOLDEN.root, refs, { frameId: "4201" });
    const refBefore = [...walk(first.root)].find((x) => x.node.testId === "fixture-submit-button")
      ?.node.ref;

    // Move the submit button under an extra nested AXGroup.
    const movedRoot: DesktopNode = structuredClone(GOLDEN.root);
    const group = movedRoot.children[0]!;
    const btnIdx = group.children.findIndex((c) => c.identifier === "fixture-submit-button");
    const [btn] = group.children.splice(btnIdx, 1);
    group.children.push(node({ role: "AXGroup", pid: 5100, windowId: "4201", children: [btn!] }));

    const second = composeDesktopTree("macos", movedRoot, refs, { frameId: "4201" });
    const refAfter = [...walk(second.root)].find((x) => x.node.testId === "fixture-submit-button")
      ?.node.ref;
    expect(refBefore).toBeDefined();
    expect(refAfter).toBe(refBefore);
  });

  it("emits truncation and low identifier-coverage warnings", () => {
    const refs = new RefRegistry();
    const unlabelled = node({
      role: "AXWindow",
      label: "Bare",
      children: [
        node({ role: "AXButton", label: "One" }),
        node({ role: "AXButton", label: "Two" }),
        node({ role: "AXButton", label: "Three" }),
        node({ role: "AXButton", label: "Four" }),
      ],
    });
    const { root } = composeDesktopTree("macos", unlabelled, refs);
    const warnings = desktopTreeWarnings(
      { truncated: { reason: "nodes", nodes: 1500, ms: 420 } },
      root,
      countDesktopAddressable(root),
    );
    expect(warnings.some((w) => w.includes("truncated by the nodes budget"))).toBe(true);
    expect(
      warnings.some((w) =>
        w.includes("4 of 4 actionable controls carry no accessibility identifier"),
      ),
    ).toBe(true);
  });
});

describe("desktop page substrates (snapshot, element, capture, target, actions)", () => {
  it("snapshot, element re-resolution, capture cropping, jpeg refusal, and target work end-to-end", async () => {
    const handle = makeHandle(GOLDEN.root);
    const refs = new RefRegistry();
    const screen = new DesktopScreen(handle);
    const snapshot = new DesktopSnapshotSubstrate(screen, "macos-app");
    const elements = new DesktopElementSubstrate(screen, refs, "macos-app");
    const capture = new DesktopCaptureSubstrate(
      screen,
      elements,
      {
        save: (_buf, args) => ({
          ok: true,
          path: args.path,
          bytes: _buf.length,
          format: args.format,
          fullPage: args.fullPage,
        }),
      },
      "macos-app",
    );
    const target = new DesktopTargetSubstrate(handle);

    expect(await target.url()).toBe("app://com.example.fixture");
    expect(await target.title()).toBe("Browxai macOS Fixture");

    const composed = await snapshot.compose(refs, []);
    expect(composed.stats.tier).toBe("a11y");
    expect(composed.warnings).toEqual([]);

    // Resolve by [identifier="..."] selector and probe secure field.
    const pwdResolved = await elements.resolve({
      kind: "selector",
      selector: '[identifier="fixture-password-input"]',
    });
    expect(pwdResolved.kind).toBe("element");
    if (pwdResolved.kind !== "element") throw new Error("expected element");
    const probe = await elements.probe(pwdResolved.el, {
      value: true,
      visible: true,
      enabled: true,
    });
    expect(probe).toMatchObject({
      kind: "reading",
      value: "<secure>",
      visible: true,
      enabled: true,
    });

    // Region crop via clip uses native-png-crop.
    const clipped = await capture.screenshot({
      format: "png",
      fullPage: false,
      describe: false,
      clip: { x: 10, y: 10, width: 100, height: 50 },
    });
    expect(clipped.kind).toBe("image");
    if (clipped.kind !== "image") throw new Error("expected image");
    expect(pngSize(Buffer.from(clipped.data, "base64"))).toEqual({ width: 100, height: 50 });

    // Element-scoped crop converts screen bounds to window-relative coords.
    const elShot = await capture.screenshot({
      format: "png",
      fullPage: false,
      describe: false,
      resolveTarget: () => ({ selector: '[identifier="fixture-submit-button"]' }),
    });
    expect(elShot.kind).toBe("image");
    if (elShot.kind !== "image") throw new Error("expected image");
    expect(pngSize(Buffer.from(elShot.data, "base64"))).toEqual({ width: 140, height: 32 });

    // JPEG is refused cleanly.
    const jpeg = await capture.screenshot({ format: "jpeg", fullPage: false, describe: false });
    expect(jpeg).toMatchObject({ kind: "refusal" });
  });

  it("DesktopActionSubstrate clicks an element through AX press and refuses touch gestures", async () => {
    const handle = makeHandle(GOLDEN.root);
    const refs = new RefRegistry();
    const screen = new DesktopScreen(handle);
    const actions = new DesktopActionSubstrate(handle, screen, refs);

    const click = await actions.click({
      target: { selector: '[identifier="fixture-submit-button"]' },
    });
    expect(click.ok).toBe(true);
    expect(click.element?.stillAttached).toBe(true);

    const gesture = await actions.gesture({
      kind: "swipe",
      from: { x: 0, y: 0 },
      to: { x: 10, y: 0 },
      durationMs: 100,
    });
    expect(gesture).toMatchObject({ kind: "refusal", engine: "macos-app" });
    expect((gesture as { error: string }).error).toMatch(/no touch pipeline/);
  });
});

describe("open warnings on every desktop snapshot", () => {
  it("repeats what the session open reported, ahead of the tree warnings", async () => {
    const screen = new DesktopScreen(makeHandle(GOLDEN.root));
    const opened = "the app has no web accessibility tree switch";
    const snapshot = new DesktopSnapshotSubstrate(screen, "macos-app", [opened]);
    expect((await snapshot.compose(new RefRegistry(), [])).warnings).toEqual([opened]);
  });
});
