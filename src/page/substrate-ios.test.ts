// The ios-app substrates, driven against a fake `NativeDriver`. The seam is the
// driver, so these tests exercise the real snapshot composition, the real
// re-resolution path and the real action verbs with no simulator and no
// WebDriverAgent — the shape `safaridriver-hybrid.test.ts` uses for its faked
// WebDriver client.
//
// The load-bearing case is `re-resolves before every dispatch`: the fake serves a
// DIFFERENT hierarchy on the second call, and the tap must land on the element's
// new position. That is the bug class RFC 0008 §3 exists to prevent, and it is
// invisible to a fake that always answers the same thing.

import { describe, it, expect, vi } from "vitest";
import { crc32, deflateSync } from "node:zlib";
import type {
  NativeAppInfo,
  NativeDriver,
  NativeLifecycle,
  NativeNode,
  NativePoint,
  IosNativeHandle,
} from "../engine/native-types.js";
import { find } from "./find.js";
import { RefRegistry } from "./refs.js";
import { IosSnapshotSubstrate } from "./snapshot-substrate-ios.js";
import { IosElementSubstrate } from "./element-substrate-ios.js";
import { IosActionSubstrate } from "./action-substrate-ios.js";
import { IosCaptureSubstrate } from "./capture-substrate-ios.js";
import { IosTargetSubstrate } from "./target-substrate-ios.js";
import { IosEmulationSubstrate } from "./emulation-substrate-ios.js";
import { IosScriptSubstrate } from "./script-substrate-ios.js";
import { iosStorageSubstrate } from "./storage-substrate-ios.js";
import { pngSize } from "./native-png-crop.js";
import { SHARED_REF_HINT } from "./native-query.js";
import type { NativeSecretGate } from "./native-secret-policy.js";
import { SecretRegistry } from "../util/secrets.js";

function makeTestPng(width: number, height: number): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const o = y * (stride + 1) + 1 + x * 4;
      raw[o] = x % 256;
      raw[o + 1] = y % 256;
      raw[o + 2] = 128;
      raw[o + 3] = 255;
    }
  }
  const makeChunk = (type: string, body: Buffer): Buffer => {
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
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", deflateSync(raw)),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

interface Dispatched {
  kind: string;
  args: unknown;
}

function node(partial: Partial<NativeNode> & { type: string }): NativeNode {
  return {
    enabled: true,
    visible: true,
    rect: { x: 0, y: 0, width: 0, height: 0 },
    children: [],
    ...partial,
  };
}

/** A screen whose submit button sits at `submitY`. Everything else is fixed, so a
 *  ref minted against one `submitY` and resolved against another isolates exactly
 *  the "the element moved" case. */
function screen(submitY: number): NativeNode {
  return node({
    type: "Application",
    label: "Checkout",
    rect: { x: 0, y: 0, width: 400, height: 800 },
    children: [
      node({
        type: "TextField",
        label: "Card number",
        value: "4242",
        rect: { x: 20, y: 200, width: 360, height: 44 },
      }),
      node({
        type: "Button",
        identifier: "checkout-submit",
        label: "Pay now",
        rect: { x: 20, y: submitY, width: 360, height: 48 },
      }),
      node({ type: "Button", label: "Cancel", rect: { x: 20, y: 720, width: 360, height: 48 } }),
    ],
  });
}

class FakeDriver implements NativeDriver {
  readonly platform = "ios" as const;
  readonly dispatched: Dispatched[] = [];
  /** Hierarchies served in order; the last one repeats once exhausted. */
  private readonly queue: NativeNode[];
  hierarchyCalls = 0;
  elementIds: Record<string, string | null> = { "checkout-submit": "E7" };
  png: Buffer = makeTestPng(400, 800);

  constructor(...trees: NativeNode[]) {
    this.queue = trees.length ? trees : [screen(600)];
  }

  async hierarchy(): Promise<NativeNode> {
    const at = Math.min(this.hierarchyCalls, this.queue.length - 1);
    this.hierarchyCalls++;
    return this.queue[at]!;
  }
  async screenshot(): Promise<Buffer> {
    return this.png;
  }
  async findByIdentifier(identifier: string): Promise<string | null> {
    return this.elementIds[identifier] ?? null;
  }
  clearFails = false;
  async clearValue(elementId: string): Promise<void> {
    if (this.clearFails) throw new Error("invalid element state");
    this.dispatched.push({ kind: "clearValue", args: elementId });
  }
  async setValue(elementId: string, text: string): Promise<void> {
    this.dispatched.push({ kind: "setValue", args: { elementId, text } });
  }
  async typeText(text: string): Promise<void> {
    this.dispatched.push({ kind: "typeText", args: text });
  }
  async tap(at: NativePoint): Promise<void> {
    this.dispatched.push({ kind: "tap", args: at });
  }
  async swipe(from: NativePoint, to: NativePoint, durationMs: number): Promise<void> {
    this.dispatched.push({ kind: "swipe", args: { from, to, durationMs } });
  }
  async pinch(centre: NativePoint, scale: number, velocity: number): Promise<void> {
    this.dispatched.push({ kind: "pinch", args: { centre, scale, velocity } });
  }
  async pressButton(name: string): Promise<void> {
    this.dispatched.push({ kind: "button", args: name });
  }
  async openUrl(url: string): Promise<void> {
    this.dispatched.push({ kind: "openUrl", args: url });
  }
  async foregroundApp(): Promise<NativeAppInfo> {
    return { bundleId: "com.acme.checkout", name: "Checkout", pid: 42 };
  }
  async close(): Promise<void> {}
}

/** The substrates under test never touch app lifecycle — that is the `app_*`
 *  tool family's seam, covered by its own tests. Every member throws, so a
 *  substrate that grew a hidden call to it fails loudly here rather than
 *  silently passing against a stub that answered something plausible. */
const UNREACHED_LIFECYCLE: NativeLifecycle = new Proxy({} as NativeLifecycle, {
  get(_t, prop) {
    throw new Error(`substrate reached NativeLifecycle.${String(prop)}, which no substrate owns`);
  },
});

function handleFor(driver: NativeDriver): IosNativeHandle {
  return {
    engine: "ios-app",
    platform: "ios",
    deviceId: "UDID-1",
    app: { appId: "com.acme.checkout" },
    driver,
    lifecycle: UNREACHED_LIFECYCLE,
    close: async () => {},
  };
}

interface Rig {
  driver: FakeDriver;
  handle: IosNativeHandle;
  refs: RefRegistry;
  elements: IosElementSubstrate;
  actions: IosActionSubstrate;
}

function rig(...trees: NativeNode[]): Rig {
  const driver = new FakeDriver(...trees);
  const handle = handleFor(driver);
  const refs = new RefRegistry();
  const elements = new IosElementSubstrate(handle, refs);
  return { driver, handle, refs, elements, actions: new IosActionSubstrate(handle, elements) };
}

/** Mint refs the way `snapshot` does, so the element substrate is driven against
 *  a registry a real session would have. */
async function snapshotRefs(r: Rig): Promise<Map<string, string>> {
  const composed = await new IosSnapshotSubstrate(r.handle).compose(r.refs, []);
  const byName = new Map<string, string>();
  const stack = composed.tree ? [composed.tree] : [];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.name) byName.set(n.name, n.ref);
    stack.push(...n.children);
  }
  return byName;
}

describe("IosSnapshotSubstrate", () => {
  it("composes the hierarchy into an A11yNode tree with role, name and refs", async () => {
    const r = rig();
    const composed = await new IosSnapshotSubstrate(r.handle).compose(r.refs, []);
    expect(composed.tree!.name).toBe("app://com.acme.checkout/Checkout");
    const roles = composed.tree!.children.map((c) => `${c.role}:${c.name}`);
    expect(roles).toEqual(["textbox:Card number", "button:Pay now", "button:Cancel"]);
    expect(composed.tree!.children.every((c) => /^e\d+$/.test(c.ref))).toBe(true);
  });

  it.each([
    {
      name: "says `pierce` has no meaning here",
      trees: [] as NativeNode[],
      opts: { pierce: "closed" as const },
      warnings: [/no DOM and no shadow root/],
    },
    {
      // browxai cannot make an element addressable that the app never labelled. The
      // warning is the app team's fix list.
      name: "warns when NO element carries an identifier, with the counts",
      trees: [
        node({
          type: "Application",
          rect: { x: 0, y: 0, width: 400, height: 800 },
          children: [node({ type: "Button", label: "Pay now" })],
        }),
      ],
      opts: {},
      warnings: [
        /no element on this screen carries an accessibility identifier/,
        /1 of 2 carry a label/,
      ],
    },
  ])("$name", async ({ trees, opts, warnings }) => {
    const r = rig(...trees);
    const composed = await new IosSnapshotSubstrate(r.handle).compose(r.refs, [], opts);
    for (const w of warnings) expect(composed.warnings.join(" ")).toMatch(w);
  });
});

describe("IosElementSubstrate re-resolves against a FRESH hierarchy", () => {
  it("finds an unidentified element with a label of its own where it moved to", async () => {
    const moved = node({
      type: "Application",
      rect: { x: 0, y: 0, width: 400, height: 800 },
      children: [
        node({ type: "Button", label: "Inserted", rect: { x: 0, y: 0, width: 10, height: 10 } }),
        node({
          type: "TextField",
          label: "Card number",
          rect: { x: 20, y: 200, width: 360, height: 44 },
        }),
        node({
          type: "Button",
          identifier: "checkout-submit",
          label: "Pay now",
          rect: { x: 20, y: 600, width: 360, height: 48 },
        }),
        node({ type: "Button", label: "Cancel", rect: { x: 20, y: 720, width: 360, height: 48 } }),
      ],
    });
    const r = rig(screen(600), moved, moved);
    const refs = await snapshotRefs(r);
    const cancel = refs.get("Cancel")!;
    const bounds = await r.elements.bounds({
      __brand: "element",
      query: { kind: "ref", ref: cancel },
    });
    expect(bounds).toMatchObject({ kind: "bounds", rect: { y: 720 } });
  });

  it("refuses a ref whose element was renamed or whose namesake is left", async () => {
    const list = (...labels: string[]) =>
      node({
        type: "Application",
        children: labels.map((label) => node({ type: "Button", label })),
      });
    for (const [before, now] of [
      [list("Archive"), list("Delete")],
      [list("Delete", "Delete"), list("Delete")],
      [list("Delete", "Delete", "Keep"), list("Delete", "Keep")],
    ] as const) {
      const r = rig(before, now);
      const { tree } = await new IosSnapshotSubstrate(r.handle).compose(r.refs, []);
      const first = tree!.children[0]!.ref;
      const bounds = await r.elements.bounds({
        __brand: "element",
        query: { kind: "ref", ref: first },
      });
      expect(bounds).toMatchObject({ kind: "refusal", reason: "stale-element" });
      expect((bounds as { hint: string }).hint).toMatch(/testID/);
    }
  });

  it("refuses the refs of a shared label that was gone from the hierarchy in between", async () => {
    const list = (...labels: string[]) =>
      node({
        type: "Application",
        children: labels.map((label) => node({ type: "Button", label })),
      });
    const r = rig(list("Delete", "Delete"), list("Keep"), list("Delete", "Delete"));
    const snapshot = new IosSnapshotSubstrate(r.handle);
    const before = (await snapshot.compose(r.refs, [])).tree!.children[0]!.ref;
    await snapshot.compose(r.refs, []);
    const bounds = await r.elements.bounds({
      __brand: "element",
      query: { kind: "ref", ref: before },
    });
    expect(bounds).toMatchObject({ kind: "refusal", reason: "unaddressable-target" });
  });

  it("does not tap when the ref's label is shared, and says what to do", async () => {
    const row = (y: number) =>
      node({ type: "Button", label: "Delete", rect: { x: 0, y, width: 40, height: 40 } });
    // One row went and another loaded: the tree reads the same as before.
    const r = rig(node({ type: "Application", children: [row(10), row(90)] }));
    const { tree } = await new IosSnapshotSubstrate(r.handle).compose(r.refs, []);
    const res = await r.actions.click({ target: { ref: tree!.children[1]!.ref } });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/matches 2 elements/);
    expect(res.error).toContain(SHARED_REF_HINT);
    expect(r.driver.dispatched).toEqual([]);
  });

  it("still fills a field by ref after its value changed", async () => {
    const field = (value: string) =>
      node({
        type: "Application",
        children: [
          node({
            type: "TextField",
            label: "Name",
            value,
            rect: { x: 0, y: 10, width: 100, height: 40 },
          }),
        ],
      });
    const r = rig(field("Ann"), field("Bob"));
    const ref = (await snapshotRefs(r)).get("Name")!;
    const res = await r.actions.fill({ target: { ref }, value: "!" });
    expect(res.ok).toBe(true);
    expect(r.driver.dispatched.map((d) => d.kind)).toEqual(["tap", "typeText"]);
  });

  it("gives find a box and a readable hint for each of two elements of one name", async () => {
    const r = rig(
      node({
        type: "Application",
        rect: { x: 0, y: 0, width: 400, height: 800 },
        children: [10, 90].map((y) =>
          node({ type: "Button", label: "Delete", rect: { x: 0, y, width: 40, height: 40 } }),
        ),
      }),
    );
    const { candidates } = await find(r.elements, new IosSnapshotSubstrate(r.handle), r.refs, {
      query: "delete",
      testAttributes: [],
    });
    expect(candidates.map((c) => c.bbox?.y)).toEqual([10, 90]);
    expect(candidates.map((c) => c.selectorHint)).toEqual([
      'role=button[name="Delete"]',
      'role=button[name="Delete"]',
    ]);
  });

  it("refuses an ambiguous query, naming the count", async () => {
    const twins = node({
      type: "Application",
      rect: { x: 0, y: 0, width: 400, height: 800 },
      children: [
        node({ type: "Button", label: "Delete", rect: { x: 0, y: 10, width: 40, height: 40 } }),
        node({ type: "Button", label: "Delete", rect: { x: 0, y: 90, width: 40, height: 40 } }),
      ],
    });
    const r = rig(twins);
    const bounds = await r.elements.bounds({
      __brand: "element",
      query: { kind: "selector", selector: 'role=button[name="Delete"]' },
    });
    expect(bounds).toMatchObject({ kind: "refusal", reason: "unaddressable-target" });
    expect((bounds as { error: string }).error).toMatch(/matches 2 elements/);
  });

  it("distinguishes a ref the registry never minted from a stale one", async () => {
    const r = rig();
    const resolved = await r.elements.resolve({ kind: "ref", ref: "e999" });
    expect(resolved).toMatchObject({ kind: "refusal", reason: "no-such-element", ref: "e999" });
  });

  it("probes visibility, enabled-ness, text, value and attributes", async () => {
    const r = rig();
    await snapshotRefs(r);
    const read = await r.elements.probe(
      { __brand: "element", query: { kind: "selector", selector: "~checkout-submit" } },
      {
        matches: true,
        visible: true,
        enabled: true,
        text: true,
        value: true,
        attribute: "accessibilityIdentifier",
      },
    );
    expect(read).toEqual({
      kind: "reading",
      matches: 1,
      visible: true,
      enabled: true,
      text: "Pay now",
      value: null,
      attribute: "checkout-submit",
    });
  });

  it("answers `matches` for an ambiguous query — it IS the question", async () => {
    const twins = node({
      type: "Application",
      children: [
        node({ type: "Button", label: "Delete" }),
        node({ type: "Button", label: "Delete" }),
      ],
    });
    const r = rig(twins);
    const read = await r.elements.probe(
      { __brand: "element", query: { kind: "selector", selector: 'role=button[name="Delete"]' } },
      { matches: true },
    );
    expect(read).toEqual({ kind: "reading", matches: 2 });
  });

  it("counts matches for verify_count", async () => {
    const r = rig();
    expect(await r.elements.count({ kind: "selector", selector: "role=button" })).toEqual({
      kind: "count",
      n: 2,
    });
  });

  it("refuses a selector it cannot turn into a query", async () => {
    const r = rig();
    const resolved = await r.elements.resolve({ kind: "selector", selector: "[colour=red]" });
    expect(resolved).toMatchObject({ kind: "refusal", reason: "unaddressable-target" });
  });
});

describe("IosActionSubstrate", () => {
  it("taps the centre of the element the FRESH resolution returned", async () => {
    const r = rig(screen(600), screen(300), screen(300));
    const refs = await snapshotRefs(r);
    const res = await r.actions.click({ target: { ref: refs.get("Pay now")! } });
    expect(res.ok).toBe(true);
    // Centre of {x:20, y:300, w:360, h:48} on the SECOND hierarchy — not the 624
    // the ref was minted against.
    expect(r.driver.dispatched).toEqual([{ kind: "tap", args: { x: 200, y: 324 } }]);
  });

  it("dispatches a coords target without asking the driver for a hierarchy", async () => {
    const r = rig();
    await r.actions.click({ target: { coords: { x: 11, y: 22 } } });
    expect(r.driver.hierarchyCalls).toBe(0);
    expect(r.driver.dispatched).toEqual([{ kind: "tap", args: { x: 11, y: 22 } }]);
  });

  it("fills through the element-scoped set-value when the element is identified", async () => {
    // RFC 0008 §6: no shell string, and no keyboard, so no character-preview
    // bubble for a screen recording to catch.
    const r = rig();
    await snapshotRefs(r);
    const res = await r.actions.fill({
      target: { selector: "~checkout-submit" },
      value: "hunter2",
    });
    expect(res.ok).toBe(true);
    expect(r.driver.dispatched).toEqual([
      { kind: "clearValue", args: "E7" },
      { kind: "setValue", args: { elementId: "E7", text: "hunter2" } },
    ]);
  });

  it("types nothing when the identified field cannot be cleared", async () => {
    const r = rig();
    r.driver.clearFails = true;
    const res = await r.actions.fill({ target: { selector: "~checkout-submit" }, value: "new" });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/^ios-fill-clear-failed:/);
    expect(r.driver.dispatched).toEqual([]);
  });

  it("sends nothing when clear plus set does not fit the input limit", async () => {
    const r = rig();
    const asked: number[] = [];
    Object.assign(r.driver, {
      assertInputCapacity: (count: number) => {
        asked.push(count);
        throw new Error("ios-device-rate-limit: cap");
      },
    });
    await expect(
      r.actions.fill({ target: { selector: "~checkout-submit" }, value: "new" }),
    ).rejects.toThrow(/^ios-device-rate-limit:/);
    expect(asked).toEqual([2]);
    expect(r.driver.dispatched).toEqual([]);
  });

  it("only clears the identified field for an empty value", async () => {
    const r = rig();
    const res = await r.actions.fill({ target: { selector: "~checkout-submit" }, value: "" });
    expect(res.ok).toBe(true);
    expect(r.driver.dispatched).toEqual([{ kind: "clearValue", args: "E7" }]);
  });

  it("types into the target when another element answers to its identifier", async () => {
    const row = (label: string, y: number): NativeNode =>
      node({
        type: "TextField",
        identifier: "amount",
        label,
        rect: { x: 0, y, width: 100, height: 40 },
      });
    const tree = node({ type: "Application", children: [row("First", 100), row("Second", 200)] });
    const r = rig(tree);
    r.driver.elementIds = { amount: "E1" };
    const res = await r.actions.fill({
      target: { selector: 'role=textbox[name="Second"]' },
      value: "5",
    });
    expect(res.ok).toBe(true);
    expect(r.driver.dispatched).toEqual([
      { kind: "tap", args: { x: 50, y: 220 } },
      { kind: "typeText", args: "5" },
    ]);
  });

  it("falls back to tap-and-type with a LOUD warning when there is no identifier", async () => {
    const r = rig();
    const res = await r.actions.fill({
      target: { selector: 'role=textbox[name="Card number"]' },
      value: "4111",
    });
    expect(res.ok).toBe(true);
    expect(r.driver.dispatched.map((d) => d.kind)).toEqual(["tap", "typeText"]);
    expect(res.warnings.join(" ")).toMatch(/character preview/);
    // The card field holds "4242" and there is no element to clear.
    expect(res.warnings.join(" ")).toMatch(/already held text/);
    expect(res.element).not.toHaveProperty("value");
  });

  it("maps press to the simulator's hardware buttons, and keys to text", async () => {
    const r = rig();
    await r.actions.press({ key: "home" });
    await r.actions.press({ key: "Enter" });
    expect(r.driver.dispatched).toEqual([
      { kind: "button", args: "home" },
      { kind: "typeText", args: "\n" },
    ]);
  });

  it.each(["Escape", "Backspace", "Tab", "ArrowDown", "Control+a", ""])(
    "refuses press(%j) with no driver call, so the name is never typed as text",
    async (key) => {
      const r = rig();
      const res = await r.actions.press({ key, target: { coords: { x: 1, y: 2 } } });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/single character/);
      expect(r.driver.dispatched).toEqual([]);
      expect(r.driver.hierarchyCalls).toBe(0);
      expect(res.action).not.toHaveProperty("value");
    },
  );

  it("types a single character, including one outside the BMP", async () => {
    const r = rig();
    await r.actions.press({ key: "a" });
    await r.actions.press({ key: "\u{1F600}" });
    expect(r.driver.dispatched.map((d) => d.args)).toEqual(["a", "\u{1F600}"]);
  });

  it.each([
    {
      // Every tap here already lands on a freshly measured point.
      name: '`dispatch: "direct"`',
      run: (a: Rig["actions"]) =>
        a.click({ target: { coords: { x: 1, y: 2 } }, dispatch: "direct" }),
      error: /^/,
    },
    {
      name: '`press({key:"back"})`, which is an Android idiom',
      run: (a: Rig["actions"]) => a.press({ key: "back" }),
      error: /iOS has no hardware back key/,
    },
    {
      name: "scroll-into-view, naming the primitive it would need",
      run: (a: Rig["actions"]) => a.scroll({ target: { ref: "e1" } }),
      error: /container-aware scroll/,
    },
  ])("refuses $name", async ({ run, error }) => {
    const res = await run(rig().actions);
    expect(res.ok).toBe(false);
    expect(res.error ?? "").toMatch(error);
  });

  it("navigates by URL scheme, and refuses a bare path", async () => {
    const r = rig();
    const deep = await r.actions.navigate({ url: "myapp://checkout/42" });
    expect(deep.ok).toBe(true);
    expect(r.driver.dispatched).toEqual([{ kind: "openUrl", args: "myapp://checkout/42" }]);
    const bare = await r.actions.navigate({ url: "/checkout/42" });
    expect(bare.ok).toBe(false);
    expect(bare.error).toMatch(/URL SCHEME/);
  });

  it("refuses to tap an element whose centre is off screen, and says to scroll", async () => {
    const r = rig(screen(900));
    const res = await r.actions.click({ target: { selector: "~checkout-submit" } });
    expect(res.ok).toBe(false);
    expect(res.error ?? "").toMatch(/off screen.*scroll/);
    expect(r.driver.dispatched).toEqual([]);
  });

  it("scrolls down by dragging the content UP", async () => {
    // The inversion every touch surface has, and the one place a sign error would
    // silently scroll the wrong way.
    const r = rig();
    const res = await r.actions.scroll({ by: { y: 300 } });
    expect(res.ok).toBe(true);
    const swipe = r.driver.dispatched[0]!.args as { from: NativePoint; to: NativePoint };
    expect(swipe.from.y).toBeGreaterThan(swipe.to.y);
    expect(swipe.from.x).toBe(swipe.to.x);
  });

  it.each([
    { by: { y: 120 }, to: { x: 200, y: 280 } },
    { by: { x: -50 }, to: { x: 250, y: 400 } },
    { by: { y: 5000 }, to: { x: 200, y: 1 } },
  ])("scrolls by the distance asked: $by", async ({ by, to }) => {
    const r = rig();
    await r.actions.scroll({ by });
    expect(r.driver.dispatched[0]!.args).toMatchObject({ from: { x: 200, y: 400 }, to });
  });

  it("performs scroll-to-edge as bounded repeats and says so", async () => {
    const r = rig();
    const res = await r.actions.scroll({ to: "bottom" });
    expect(r.driver.dispatched).toHaveLength(8);
    expect(res.warnings.join(" ")).toMatch(/bounded best effort/);
  });

  it("dispatches swipe and pinch as XCUITest primitives", async () => {
    const r = rig();
    const swiped = await r.actions.gesture({
      kind: "swipe",
      from: { x: 10, y: 700 },
      to: { x: 10, y: 100 },
      durationMs: 250,
    });
    expect(swiped.kind).toBe("dispatched");
    // ONE primitive with a duration, so one step. Echoing a requested step count
    // would be inventing evidence.
    expect(swiped).toMatchObject({ report: { steps: 1, durationMs: 250 } });
    const pinched = await r.actions.gesture({
      kind: "pinch",
      coords: { x: 200, y: 400 },
      scale: 2,
    });
    expect(pinched).toMatchObject({ kind: "dispatched", report: { scale: 2 } });
    expect(r.driver.dispatched.map((d) => d.kind)).toEqual(["swipe", "pinch"]);
  });

  it("refuses the raw touch pipeline, which XCUITest genuinely does not have", async () => {
    const r = rig();
    const res = await r.actions.gesture({ kind: "touch", phase: "start", coords: { x: 1, y: 2 } });
    expect(res).toMatchObject({ kind: "refusal", engine: "ios-app" });
    expect((res as { hint: string }).hint).toMatch(/no raw touch-down/);
    expect(r.driver.dispatched).toEqual([]);
  });

  it("names the missing primitive for every verb it refuses", async () => {
    const r = rig();
    for (const res of [
      // Each verb IGNORES its arguments, the way `SafariActionSubstrate`'s
      // refusals do: the answer does not depend on what was asked.
      await r.actions.hover(),
      await r.actions.select(),
      await r.actions.goBack(),
      await r.actions.goForward(),
      await r.actions.setViewport(),
      await r.actions.waitFor(),
      await r.actions.chooseOption(),
    ]) {
      expect(res.ok).toBe(false);
      expect(res.error!.length, res.error).toBeGreaterThan(60);
    }
  });
});

describe("IosCaptureSubstrate", () => {
  const req = { format: "png" as const, fullPage: false, describe: false };

  it.each([
    {
      name: "returns the simulator's PNG inline without touching hierarchy",
      saver: () => {
        throw new Error("not reached");
      },
      extra: {},
      expected: { kind: "image", mimeType: "image/png" },
    },
    {
      name: "writes through the workspace saver in `path` mode",
      saver: (buf: Buffer, args: { path?: string; fullPage?: boolean }) =>
        ({ ok: true, path: args.path, bytes: buf.length, fullPage: args.fullPage }) as never,
      extra: { path: "shots/a.png" },
      expected: { kind: "saved", result: { path: "shots/a.png", fullPage: true } },
    },
  ])("$name", async ({ saver, extra, expected }) => {
    const r = rig();
    const capture = new IosCaptureSubstrate(r.handle, r.elements, saver);
    expect(await capture.screenshot({ ...req, ...extra })).toMatchObject(expected);
    expect(r.driver.hierarchyCalls).toBe(0);
  });

  it("crops screenshot_region (clip) losslessly without touching hierarchy", async () => {
    const r = rig();
    const capture = new IosCaptureSubstrate(r.handle, r.elements, () => ({}) as never);
    const region = await capture.screenshot({
      ...req,
      clip: { x: 10, y: 20, width: 120, height: 80 },
    });
    expect(region.kind).toBe("image");
    if (region.kind !== "image") return;
    expect(pngSize(Buffer.from(region.data, "base64"))).toEqual({ width: 120, height: 80 });
    expect(r.driver.hierarchyCalls).toBe(0);
  });

  it("crops element-scoped screenshots at 1x and Retina 2x scale, and saves cropped bytes in path mode", async () => {
    const r1x = rig();
    const capture1x = new IosCaptureSubstrate(r1x.handle, r1x.elements, () => ({}) as never);
    const scoped1x = await capture1x.screenshot({
      ...req,
      resolveTarget: () => ({ selector: "~checkout-submit" }),
    });
    expect(scoped1x.kind).toBe("image");
    if (scoped1x.kind !== "image") return;
    expect(pngSize(Buffer.from(scoped1x.data, "base64"))).toEqual({ width: 360, height: 48 });

    const r2x = rig();
    r2x.driver.png = makeTestPng(800, 1600);
    let savedBuf: Buffer | undefined;
    let savedFullPage: boolean | undefined;
    const capture2x = new IosCaptureSubstrate(r2x.handle, r2x.elements, (buf, args) => {
      savedBuf = buf;
      savedFullPage = args.fullPage;
      return {
        ok: true,
        path: args.path,
        bytes: buf.length,
        format: args.format,
        fullPage: args.fullPage,
      };
    });
    const scoped2x = await capture2x.screenshot({
      ...req,
      path: "shots/btn.png",
      resolveTarget: () => ({ selector: "~checkout-submit" }),
    });
    expect(scoped2x.kind).toBe("saved");
    expect(savedFullPage).toBe(false);
    expect(pngSize(savedBuf!)).toEqual({ width: 720, height: 96 });
  });

  it("refuses out-of-bounds clip, zero-area element, and jpeg", async () => {
    const zeroTree = node({
      type: "Application",
      rect: { x: 0, y: 0, width: 400, height: 800 },
      children: [node({ type: "Button", identifier: "hidden-btn", label: "Hidden" })],
    });
    const r = rig(zeroTree);
    const capture = new IosCaptureSubstrate(r.handle, r.elements, () => ({}) as never);

    const oob = await capture.screenshot({
      ...req,
      clip: { x: 900, y: 900, width: 50, height: 50 },
    });
    expect(oob).toMatchObject({ kind: "refusal" });
    expect((oob as { error: string }).error).toMatch(/could not be cropped/);

    const collapsed = await capture.screenshot({
      ...req,
      resolveTarget: () => ({ selector: "~hidden-btn" }),
    });
    expect(collapsed).toMatchObject({ kind: "refusal" });
    expect((collapsed as { error: string }).error).toMatch(/no rendered box/);

    const jpeg = await capture.screenshot({ ...req, format: "jpeg" });
    expect(jpeg).toMatchObject({ kind: "refusal" });
    expect((jpeg as { error: string }).error).toMatch(/PNG only/);
  });
});

describe("IosTargetSubstrate", () => {
  it("reports the app scope a secret is matched against", async () => {
    // `SecretRegistry.materialize` matches a scope as an exact origin, and
    // `app://com.acme.checkout/Checkout` has the origin `app://com.acme.checkout`,
    // so a secret scoped to that app materialises here and refuses in another's.
    const r = rig();
    const target = new IosTargetSubstrate(r.handle);
    expect(await target.url()).toBe("app://com.acme.checkout/Checkout");
    expect("app://com.acme.checkout/Checkout").toContain("com.acme.checkout");
    expect(await target.title()).toBe("Checkout");
  });
});

describe("the absent ports refuse, each in the way its port can express", () => {
  it("emulation returns refusals naming the simctl command that would do it", async () => {
    const emulation = new IosEmulationSubstrate();
    for (const res of [
      await emulation.setGeolocation(),
      await emulation.setColorScheme(),
      await emulation.setReducedMotion(),
    ]) {
      expect(res).toMatchObject({ kind: "refusal" });
      expect((res as { error: string }).error).toMatch(/ios-app engine/);
    }
  });

  it("script throws, because any value it returned would look like a result", async () => {
    await expect(new IosScriptSubstrate().evaluate()).rejects.toThrow(/ios-script-unreachable/);
  });

  it("storage throws, because `[]` is indistinguishable from an empty cookie jar", () => {
    const storage = iosStorageSubstrate();
    // The engine tag reads normally so diagnostics do not trip the trap.
    expect(storage.engine).toBe("ios-app");
    expect(() => storage.cookiesList({})).toThrow(/ios-storage-unreachable/);
    expect(() => storage.idbListDatabases("idb_list_databases")).toThrow(/subInterfaceGate/);
  });
});

describe("IosActionSubstrate structure delta", () => {
  function screenWithAlert(): NativeNode {
    const base = screen(600);
    return {
      ...base,
      children: [
        ...base.children,
        node({
          type: "Alert",
          label: "Payment failed",
          rect: { x: 40, y: 260, width: 320, height: 180 },
        }),
      ],
    };
  }

  function rigWithStructure(...trees: NativeNode[]) {
    const driver = new FakeDriver(...trees);
    const handle = handleFor(driver);
    const refs = new RefRegistry();
    const elements = new IosElementSubstrate(handle, refs);
    const snap = new IosSnapshotSubstrate(handle);
    const actions = new IosActionSubstrate(handle, elements, () => snap.a11yTree(refs, []));
    return { driver, handle, refs, elements, actions };
  }

  it("reports an Alert that appeared after a tap in structure.appeared", async () => {
    // 1st read: pre tree (no alert); 2nd read: pointFor bounds; 3rd read: post tree (with alert).
    const r = rigWithStructure(screen(600), screen(600), screenWithAlert());
    const res = await r.actions.click({ target: { selector: "~checkout-submit" } });
    expect(res.ok).toBe(true);
    expect(res.structure.appeared).toHaveLength(1);
    expect(res.structure.appeared[0]!.role).toBe("alertdialog");
    expect(res.structure.appeared[0]!.name).toBe("Payment failed");
  });

  it("keeps ok:true, empty structure, and one warning when the post-action tree read throws", async () => {
    const r = rig(screen(600));
    const snap = new IosSnapshotSubstrate(r.handle);
    let reads = 0;
    const actions = new IosActionSubstrate(r.handle, r.elements, async () => {
      reads += 1;
      if (reads === 2) throw new Error("ios-device-foreground-not-allowed: SpringBoard");
      return snap.a11yTree(r.refs, []);
    });
    const res = await actions.press({ key: "home" });
    expect(res.ok).toBe(true);
    expect(res.structure).toEqual({ appeared: [], removed: [], newTabs: [] });
    expect(res.warnings.some((w) => w.includes("ios-device-foreground-not-allowed"))).toBe(true);
  });

  it("reads both sides for press and navigate", async () => {
    const rPress = rigWithStructure(screen(600), screenWithAlert());
    const pressed = await rPress.actions.press({ key: "Enter" });
    expect(pressed.ok).toBe(true);
    expect(pressed.structure.appeared[0]?.role).toBe("alertdialog");
    expect(rPress.driver.hierarchyCalls).toBe(2);

    const rNav = rigWithStructure(screenWithAlert(), screen(600));
    const navigated = await rNav.actions.navigate({ url: "myapp://checkout/done" });
    expect(navigated.ok).toBe(true);
    expect(navigated.structure.removed[0]?.role).toBe("alertdialog");
    expect(rNav.driver.hierarchyCalls).toBe(2);
  });
});

describe("IosActionSubstrate secret alias refusal", () => {
  it("refuses registered and unregistered <NAME> aliases in fill and press with zero driver calls", async () => {
    const driver = new FakeDriver(screen(600));
    const handle = handleFor(driver);
    const refs = new RefRegistry();
    const elements = new IosElementSubstrate(handle, refs);
    const snap = new IosSnapshotSubstrate(handle);
    const actions = new IosActionSubstrate(handle, elements, () => snap.a11yTree(refs, []), {
      names: () => ["PASSWORD"],
    });

    const regFill = await actions.fill({
      target: { selector: "~checkout-submit" },
      value: "<PASSWORD>",
    });
    expect(regFill.ok).toBe(false);
    expect(regFill.action).toEqual({
      type: "fill",
      selector: "~checkout-submit",
      value: "<PASSWORD>",
    });
    expect(regFill.error).toMatch(/^native-secret-unsupported:/);
    expect(driver.dispatched).toEqual([]);
    expect(driver.hierarchyCalls).toBe(0);

    const unregFill = await actions.fill({
      target: { selector: "~checkout-submit" },
      value: "<OTP>",
    });
    expect(unregFill.ok).toBe(false);
    expect(unregFill.error).toContain('no secret named "OTP" is registered');
    expect(driver.dispatched).toEqual([]);
    expect(driver.hierarchyCalls).toBe(0);

    const regPress = await actions.press({ key: "<PASSWORD>" });
    expect(regPress.ok).toBe(false);
    expect(regPress.action).toEqual({ type: "press", value: "<PASSWORD>" });
    expect(regPress.error).toMatch(/^native-secret-unsupported:/);
    expect(driver.dispatched).toEqual([]);
    expect(driver.hierarchyCalls).toBe(0);

    const plainFill = await actions.fill({
      target: { selector: "~checkout-submit" },
      value: "plain",
    });
    expect(plainFill.ok).toBe(true);
    expect(driver.dispatched).toEqual([
      { kind: "clearValue", args: "E7" },
      { kind: "setValue", args: { elementId: "E7", text: "plain" } },
    ]);
  });

  it("types <NAME> literally when no secret registry is supplied (secrets capability off)", async () => {
    const r = rig(screen(600));
    const res = await r.actions.fill({
      target: { selector: "~checkout-submit" },
      value: "<PASSWORD>",
    });
    expect(res.ok).toBe(true);
    expect(r.driver.dispatched).toEqual([
      { kind: "clearValue", args: "E7" },
      { kind: "setValue", args: { elementId: "E7", text: "<PASSWORD>" } },
    ]);
  });
});

describe("IosElementSubstrate and IosActionSubstrate SecureTextField guards", () => {
  function secureScreen(focused = false): NativeNode {
    return node({
      type: "Application",
      label: "Login",
      rect: { x: 0, y: 0, width: 400, height: 800 },
      children: [
        node({
          type: "SecureTextField",
          identifier: "login-pin",
          label: "Security PIN",
          value: "987654",
          placeholder: "Enter PIN",
          focused,
          rect: { x: 20, y: 300, width: 360, height: 44 },
        }),
        node({
          type: "SecureTextField",
          label: "Passcode",
          value: "4321",
          rect: { x: 20, y: 380, width: 360, height: 44 },
        }),
      ],
    });
  }

  it("scrubs SecureTextField values in probe, attribute reads, and [value=...] selectors", async () => {
    const r = rig(secureScreen());
    const read = await r.elements.probe(
      { __brand: "element", query: { kind: "selector", selector: "~login-pin" } },
      { value: true, attribute: "value" },
    );
    expect(read).toEqual({
      kind: "reading",
      value: "<secure>",
      attribute: "<secure>",
    });
    expect(await r.elements.count({ kind: "selector", selector: '[value="987654"]' })).toEqual({
      kind: "count",
      n: 0,
    });
    expect(await r.elements.count({ kind: "selector", selector: '[value="<secure>"]' })).toEqual({
      kind: "count",
      n: 2,
    });
  });

  it("refuses fill on identified, unidentified, and coords SecureTextField targets with zero writes", async () => {
    const r = rig(secureScreen());
    r.driver.elementIds["login-pin"] = "E-PIN";

    const byId = await r.actions.fill({
      target: { selector: "~login-pin" },
      value: "top-secret-1",
    });
    expect(byId.ok).toBe(false);
    expect(byId.error).toMatch(/^ios-secure-field:/);
    expect(JSON.stringify(byId)).not.toContain("top-secret-1");

    const byRole = await r.actions.fill({
      target: { selector: 'role=textbox[name="Passcode"]' },
      value: "top-secret-2",
    });
    expect(byRole.ok).toBe(false);
    expect(byRole.error).toMatch(/^ios-secure-field:/);
    expect(JSON.stringify(byRole)).not.toContain("top-secret-2");

    const byCoords = await r.actions.fill({
      target: { coords: { x: 100, y: 320 } },
      value: "top-secret-3",
    });
    expect(byCoords.ok).toBe(false);
    expect(byCoords.error).toMatch(/^ios-secure-field:/);
    expect(JSON.stringify(byCoords)).not.toContain("top-secret-3");

    expect(r.driver.dispatched).toEqual([]);
  });

  it("refuses typed press targeting or focusing a SecureTextField, while allowing Enter and hardware buttons", async () => {
    const r = rig(secureScreen(true));

    const targeted = await r.actions.press({
      key: "a",
      target: { selector: "~login-pin" },
    });
    expect(targeted.ok).toBe(false);
    expect(targeted.error).toMatch(/^ios-secure-field:/);

    const targetedCoords = await r.actions.press({
      key: "b",
      target: { coords: { x: 100, y: 320 } },
    });
    expect(targetedCoords.ok).toBe(false);
    expect(targetedCoords.error).toMatch(/^ios-secure-field:/);

    const focusedChar = await r.actions.press({ key: "c" });
    expect(focusedChar.ok).toBe(false);
    expect(focusedChar.error).toMatch(/^ios-secure-field:/);
    expect(r.driver.dispatched).toEqual([]);

    const enter = await r.actions.press({ key: "Enter" });
    expect(enter.ok).toBe(true);
    const home = await r.actions.press({ key: "home" });
    expect(home.ok).toBe(true);
    expect(r.driver.dispatched).toEqual([
      { kind: "typeText", args: "\n" },
      { kind: "button", args: "home" },
    ]);
  });

  it("refuses fill and press on a non-secure wrapper whose centre overlaps a child SecureTextField", async () => {
    const wrapped = node({
      type: "Application",
      label: "Login",
      rect: { x: 0, y: 0, width: 400, height: 800 },
      children: [
        node({
          type: "Other",
          label: "PIN Row",
          rect: { x: 20, y: 300, width: 360, height: 44 },
          children: [
            node({
              type: "SecureTextField",
              label: "Security PIN",
              rect: { x: 20, y: 300, width: 360, height: 44 },
            }),
          ],
        }),
        node({
          type: "Other",
          identifier: "pin-wrapper",
          label: "Identified PIN Row",
          rect: { x: 20, y: 380, width: 360, height: 44 },
          children: [
            node({
              type: "SecureTextField",
              label: "Backup PIN",
              rect: { x: 20, y: 380, width: 360, height: 44 },
            }),
          ],
        }),
      ],
    });
    const r = rig(wrapped);
    r.driver.elementIds["pin-wrapper"] = "E-WRAP";

    const fillUnidentified = await r.actions.fill({
      target: { selector: 'role=generic[name="PIN Row"]' },
      value: "wrap-secret-1",
    });
    expect(fillUnidentified.ok).toBe(false);
    expect(fillUnidentified.error).toMatch(/^ios-secure-field:/);
    expect(JSON.stringify(fillUnidentified)).not.toContain("wrap-secret-1");

    const fillIdentified = await r.actions.fill({
      target: { selector: "~pin-wrapper" },
      value: "wrap-secret-2",
    });
    expect(fillIdentified.ok).toBe(false);
    expect(fillIdentified.error).toMatch(/^ios-secure-field:/);
    expect(JSON.stringify(fillIdentified)).not.toContain("wrap-secret-2");

    const pressWrapper = await r.actions.press({
      target: { selector: 'role=generic[name="PIN Row"]' },
      key: "w",
    });
    expect(pressWrapper.ok).toBe(false);
    expect(pressWrapper.error).toMatch(/^ios-secure-field:/);
    expect(pressWrapper.action).not.toHaveProperty("value");

    expect(r.driver.dispatched).toEqual([]);
  });

  it("refuses fill and press targeting blank coords or a non-focusable view while a SecureTextField stays focused", async () => {
    const focusedWithBlank = node({
      type: "Application",
      label: "Login",
      rect: { x: 0, y: 0, width: 400, height: 800 },
      children: [
        node({
          type: "StaticText",
          label: "Header Spacer",
          rect: { x: 20, y: 40, width: 200, height: 24 },
        }),
        node({
          type: "SecureTextField",
          identifier: "login-pin",
          label: "Security PIN",
          focused: true,
          rect: { x: 20, y: 300, width: 360, height: 44 },
        }),
      ],
    });
    const r = rig(focusedWithBlank);

    const fillBlank = await r.actions.fill({
      target: { coords: { x: 1, y: 1 } },
      value: "blank-secret-1",
    });
    expect(fillBlank.ok).toBe(false);
    expect(fillBlank.error).toMatch(/^ios-secure-field:/);
    expect(JSON.stringify(fillBlank)).not.toContain("blank-secret-1");

    const pressBlank = await r.actions.press({
      target: { coords: { x: 1, y: 1 } },
      key: "k",
    });
    expect(pressBlank.ok).toBe(false);
    expect(pressBlank.error).toMatch(/^ios-secure-field:/);
    expect(pressBlank.action).not.toHaveProperty("value");

    const fillStatic = await r.actions.fill({
      target: { selector: 'role=text[name="Header Spacer"]' },
      value: "static-secret-3",
    });
    expect(fillStatic.ok).toBe(false);
    expect(fillStatic.error).toMatch(/^ios-secure-field:/);
    expect(JSON.stringify(fillStatic)).not.toContain("static-secret-3");

    expect(r.driver.dispatched.filter((d) => d.kind === "typeText")).toEqual([]);
    expect(r.driver.dispatched.filter((d) => d.kind === "setValue")).toEqual([]);
  });
});

describe("IosActionSubstrate blind secret fill (native-secrets on)", () => {
  // 40 characters built from pieces at runtime: three chunks of 16, 16 and 8.
  const SECRET = ["Q7m", "-x9P", "z"].join("").repeat(5);
  const APP = "com.acme.checkout";

  /** `moved` puts the password field lower on the screen, as when a sheet
   *  pushes the form down after the field was resolved. */
  function loginScreen(focused: boolean, moved = false): NativeNode {
    return node({
      type: "Application",
      label: "Login",
      rect: { x: 0, y: 0, width: 400, height: 800 },
      children: [
        node({
          type: "TextField",
          identifier: "login-user",
          label: "User",
          rect: { x: 20, y: 100, width: 360, height: 44 },
        }),
        node({
          type: "SecureTextField",
          identifier: "login-password",
          label: "Password",
          focused,
          rect: { x: 20, y: moved ? 600 : 200, width: 360, height: 44 },
        }),
      ],
    });
  }

  /** A driver with the secret transport. Its screen is the login screen with
   *  focus as `focused` says, and `afterChunk` lets a test move focus. */
  class SecretDriver extends FakeDriver {
    focused = true;
    moved = false;
    readonly chunks: string[] = [];
    afterChunk: (sent: number) => void = () => undefined;
    override async hierarchy(): Promise<NativeNode> {
      this.hierarchyCalls++;
      return loginScreen(this.focused, this.moved);
    }
    async typeSecretChunk(chunk: string): Promise<void> {
      this.chunks.push(chunk);
      this.dispatched.push({ kind: "secretChunk", args: "(chunk)" });
      this.afterChunk(this.chunks.length);
    }
  }

  function secretRig(
    driver: FakeDriver,
    foregroundApp: () => Promise<string | undefined> = async () => APP,
  ) {
    const registry = new SecretRegistry();
    registry.register({ name: "APP_PASSWORD", value: SECRET, scope: `app://${APP}` });
    const front = vi.fn(foregroundApp);
    const gate: NativeSecretGate = {
      allowedNames: new Set(["APP_PASSWORD"]),
      registry,
      confirm: vi.fn(async () => ({ ok: true, reason: "simulator; no hook" })),
      physical: false,
      videoActive: () => false,
      hold: () => () => undefined,
      foregroundApp: front,
      takeFill: () => true,
    };
    const handle = handleFor(driver);
    const elements = new IosElementSubstrate(handle, new RefRegistry());
    const actions = new IosActionSubstrate(handle, elements, undefined, {
      names: () => registry.names(),
      gate,
    });
    return { actions, front, gate };
  }

  const PASSWORD = { selector: "~login-password" };

  it("taps the field, then sends the value in 16-character chunks through the secret path only", async () => {
    const driver = new SecretDriver();
    const { actions, front } = secretRig(driver);
    const res = await actions.fill({ target: PASSWORD, value: "<APP_PASSWORD>" });
    expect(res.ok, res.error).toBe(true);
    expect(res.action).toEqual({
      type: "fill",
      selector: "~login-password",
      value: "<APP_PASSWORD>",
    });
    expect(driver.dispatched.map((d) => d.kind)).toEqual([
      "tap",
      "secretChunk",
      "secretChunk",
      "secretChunk",
    ]);
    expect(driver.dispatched[0]!.args).toEqual({ x: 200, y: 222 });
    expect(driver.chunks.map((c) => c.length)).toEqual([16, 16, 8]);
    expect(driver.chunks.join("")).toBe(SECRET);
    // One foreground read for the scope gate, one before the tap, then one
    // before each chunk and one after the last.
    expect(front).toHaveBeenCalledTimes(6);
    expect(res.warnings.join(" ")).toContain("on-screen keyboard");
    expect(JSON.stringify(res)).not.toContain(SECRET);
  });

  it("stops with native-secret-focus-lost when focus leaves the field after the first chunk", async () => {
    const driver = new SecretDriver();
    driver.afterChunk = (sent) => {
      if (sent === 1) driver.focused = false;
    };
    const { actions } = secretRig(driver);
    const res = await actions.fill({ target: PASSWORD, value: "<APP_PASSWORD>" });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/^native-secret-focus-lost: .*Some or all of it was sent/);
    expect(driver.chunks).toHaveLength(1);
    expect(JSON.stringify(res)).not.toContain(SECRET);
    expect(res.error).not.toMatch(/\d/);
  });

  it("sends nothing when another app comes to the front after the tap, before the first chunk", async () => {
    const driver = new SecretDriver();
    let reads = 0;
    // Reads 0 and 1 are the scope gate and the pre-tap fence; read 2 is the first chunk's.
    const { actions } = secretRig(driver, async () => (reads++ < 2 ? APP : "com.other.app"));
    const res = await actions.fill({ target: PASSWORD, value: "<APP_PASSWORD>" });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/^native-secret-focus-lost: .*nothing was sent/);
    expect(driver.chunks).toEqual([]);
    expect(driver.dispatched.map((d) => d.kind)).toEqual(["tap"]);
  });

  it("does not tap when another app came to the front while the confirm prompt waited", async () => {
    const driver = new SecretDriver();
    let reads = 0;
    // Read 0 is the scope gate, before the prompt; every later read sees another app.
    const { actions, gate } = secretRig(driver, async () =>
      reads++ === 0 ? APP : "com.other.app",
    );
    const res = await actions.fill({ target: PASSWORD, value: "<APP_PASSWORD>" });
    expect(gate.confirm).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/^native-secret-focus-lost: .*nothing was sent/);
    expect(driver.dispatched).toEqual([]);
    expect(driver.chunks).toEqual([]);
    expect(JSON.stringify(res)).not.toContain(SECRET);
    expect(res.error).not.toMatch(/\d/);
  });

  it("does not tap when the password field is no longer under the resolved point", async () => {
    const driver = new SecretDriver();
    let reads = 0;
    // Read 1 is the pre-tap fence, after the field resolved at its old place;
    // the form moves before the fence reads the hierarchy.
    const { actions } = secretRig(driver, async () => {
      if (reads++ === 1) driver.moved = true;
      return APP;
    });
    const res = await actions.fill({ target: PASSWORD, value: "<APP_PASSWORD>" });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/^native-secret-focus-lost: .*nothing was sent/);
    expect(driver.dispatched).toEqual([]);
    expect(driver.chunks).toEqual([]);
    expect(JSON.stringify(res)).not.toContain(SECRET);
    expect(res.error).not.toMatch(/\d/);
  });

  it("refuses an ordinary text field and a literal into the password field, sending nothing", async () => {
    const driver = new SecretDriver();
    const { actions, gate } = secretRig(driver);
    const plain = await actions.fill({
      target: { selector: "~login-user" },
      value: "<APP_PASSWORD>",
    });
    expect(plain.error).toMatch(/^native-secret-non-secure-field:/);
    const literal = await actions.fill({ target: PASSWORD, value: "plain-text-1" });
    expect(literal.error).toMatch(/^ios-secure-field:/);
    expect(driver.dispatched).toEqual([]);
    expect(gate.confirm).not.toHaveBeenCalled();
  });

  it("refuses with native-secret-unsupported on a driver with no secret path", async () => {
    const driver = new FakeDriver(loginScreen(true));
    const { actions } = secretRig(driver);
    const res = await actions.fill({ target: PASSWORD, value: "<APP_PASSWORD>" });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/^native-secret-unsupported: this ios-app driver/);
    expect(driver.dispatched).toEqual([]);
  });
});
