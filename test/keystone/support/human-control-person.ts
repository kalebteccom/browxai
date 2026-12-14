// What a person does with the in-page `await_human` control, done from a test:
// read the control's state in the session's isolated world (as DevTools would),
// find a button's box through CDP (which pierces the closed shadow root), and
// click it with real input. Shared by the control keystones.

import type { Page } from "playwright-core";
import type { HumanControlState } from "../../../src/helper/human-control-types.js";
import { waitFor } from "../fixture.js";

export interface DomNode {
  backendNodeId: number;
  nodeType: number;
  localName?: string;
  nodeValue?: string;
  /** Name, value, name, value, ... as CDP reports them. */
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
}

export function findNode(root: DomNode, hit: (n: DomNode) => boolean): DomNode | null {
  const stack = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if (hit(n)) return n;
    for (const c of n.children ?? []) stack.push(c);
    for (const c of n.shadowRoots ?? []) stack.push(c);
  }
  return null;
}

/** The `data-text` a control node shows through CSS generated content. */
function shownText(n: DomNode): string {
  const a = n.attributes ?? [];
  for (let i = 0; i + 1 < a.length; i += 2) if (a[i] === "data-text") return a[i + 1]!;
  return "";
}

/** What a node shows: its generated text, then its children's text. */
export const textOf = (n: DomNode): string =>
  shownText(n) +
  (n.children ?? []).map((c) => (c.nodeType === 3 ? (c.nodeValue ?? "") : textOf(c))).join("");

/** The control's own report, read in the top frame's isolated world whose name
 *  `world` accepts. Null when no such world has the control installed. */
export async function controlState(
  page: Page,
  world: (name: string) => boolean,
): Promise<HumanControlState | null> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const worlds: Array<{ id: number; frameId?: string }> = [];
    cdp.on(
      "Runtime.executionContextCreated",
      (ev: {
        context: { id: number; name: string; origin?: string; auxData?: { frameId?: string } };
      }) => {
        if (world(ev.context.name) && !(ev.context.origin ?? "").includes("-extension://")) {
          worlds.push({ id: ev.context.id, frameId: ev.context.auxData?.frameId });
        }
      },
    );
    await cdp.send("Runtime.enable");
    const { frameTree } = await cdp.send("Page.getFrameTree");
    for (const w of worlds.filter((x) => x.frameId === frameTree.frame.id).reverse()) {
      const res = await cdp.send("Runtime.evaluate", {
        expression: `typeof __browxControl === "function" ? __browxControl("state") : null`,
        contextId: w.id,
        returnByValue: true,
      });
      const state = res.result.value as HumanControlState | null;
      if (state) return state;
    }
    return null;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

/** Poll until the control is shown, visible and armed, and return its state. */
export async function armedState(
  page: Page,
  world: (name: string) => boolean,
): Promise<HumanControlState> {
  let s: HumanControlState | null = null;
  try {
    await waitFor(
      async () => {
        s = await controlState(page, world);
        return !!s?.shown && s.armed && s.visible;
      },
      { timeoutMs: 10_000, what: "the control to be visible and armed" },
    );
  } catch (e) {
    throw new Error(`${(e as Error).message}; last state ${JSON.stringify(s)}`);
  }
  return s!;
}

/** The pierced DOM under the control's host. Throws when there is no host. */
export async function controlTree(page: Page, tag: string): Promise<DomNode> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = (await cdp.send("DOM.getDocument", { depth: -1, pierce: true })) as {
      root: DomNode;
    };
    const host = findNode(root, (n) => n.localName === tag);
    if (!host) throw new Error(`no control host <${tag}>`);
    return host;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

/** Centre of the control element `label` names: a button by its text, or the
 *  first `input` / `select` by tag. */
export async function pointOf(
  page: Page,
  tag: string,
  label: string,
): Promise<{ x: number; y: number }> {
  const host = await controlTree(page, tag);
  const target = findNode(host, (n) =>
    label === "input" || label === "select"
      ? n.localName === label
      : n.localName === "button" && textOf(n) === label,
  );
  if (!target) throw new Error(`no "${label}" in the control`);
  const cdp = await page.context().newCDPSession(page);
  try {
    const { model } = (await cdp.send("DOM.getBoxModel", {
      backendNodeId: target.backendNodeId,
    })) as { model: { content: number[] } };
    const q = model.content;
    return { x: (q[0]! + q[2]! + q[4]! + q[6]!) / 4, y: (q[1]! + q[3]! + q[5]! + q[7]!) / 4 };
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

/** Rest the pointer on `point` the way a person aims: move there from
 *  elsewhere, then wait until the control has seen it rest on a button for
 *  the arming delay. Returns false when it never rested on one (the page hid
 *  or moved the button), so the caller's click then tests the other checks. */
export async function aim(
  page: Page,
  world: (name: string) => boolean,
  point: { x: number; y: number },
): Promise<boolean> {
  await page.mouse.move(1, 1);
  await page.mouse.move(point.x, point.y);
  try {
    await waitFor(
      async () => {
        const s = await controlState(page, world);
        return !!s && s.hover !== "" && s.hoverMs >= 600;
      },
      { timeoutMs: 3_000, intervalMs: 50, what: "the pointer to rest on a control button" },
    );
    return true;
  } catch {
    return false;
  }
}

/** Wait until the control is armed, aim at the button `label` names, click. */
export async function press(
  page: Page,
  world: (name: string) => boolean,
  label: string,
): Promise<void> {
  const s = await armedState(page, world);
  const p = await pointOf(page, s.tag, label);
  if (!(await aim(page, world, p))) throw new Error(`the pointer never rested on "${label}"`);
  await armedState(page, world);
  await page.mouse.click(p.x, p.y);
}

/** Evaluate `expression` in the session's isolated world of the top frame, as
 *  a person does from DevTools after picking that console context. */
export async function asHuman(
  page: Page,
  world: (name: string) => boolean,
  expression: string,
): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const ids: Array<{ id: number; frameId?: string }> = [];
    cdp.on(
      "Runtime.executionContextCreated",
      (ev: { context: { id: number; name: string; auxData?: { frameId?: string } } }) => {
        if (world(ev.context.name)) {
          ids.push({ id: ev.context.id, frameId: ev.context.auxData?.frameId });
        }
      },
    );
    await cdp.send("Runtime.enable");
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const top = ids.filter((w) => w.frameId === frameTree.frame.id).pop();
    if (!top) throw new Error("no isolated world on the page");
    const res = await cdp.send("Runtime.evaluate", { expression, contextId: top.id });
    if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails));
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

/** Observation window for a negative assertion: "pending" when `p` has not
 *  settled within `ms`. */
export async function stillPending<T>(p: Promise<T>, ms: number): Promise<"pending" | T> {
  // Observation window: proves a refused click or a forgery answered nothing.
  return Promise.race([p, new Promise<"pending">((r) => setTimeout(() => r("pending"), ms))]);
}
