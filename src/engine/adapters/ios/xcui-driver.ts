// `IosXcuiDriver` — the `NativeDriver` implementation for the ios-app engine.
// Reads and input go through WebDriverAgent (`WdaClient`). The whole-screen
// screenshot and the deep link go through the device host: `simctl` on a
// simulator, WebDriverAgent on a phone (RFC 0014 §3).
//
// XCUITest measures in points and a screenshot is in pixels, 2 or 3 per point. The
// driver converts here, so every rect it returns and every point it takes is in
// screenshot pixels, and a tap at a pixel read off a screenshot lands there.
//
// This file also holds the ONE place WebDriverAgent's source JSON becomes
// browxai's `NativeNode`. Keeping the conversion here rather than in the snapshot
// substrate is what keeps the substrate free of WebDriverAgent's field names, and
// it puts the lossy parts of the mapping in a single readable function instead of
// spread across a tree walk.

import type {
  NativeAppInfo,
  NativeDriver,
  NativeNode,
  NativePoint,
  NativeRect,
} from "../../native-types.js";
import { pngDimensions } from "../../../util/png-dimensions.js";
import type { IosDeviceHost } from "./device-host.js";
import { WdaClient } from "./wda-client.js";

/** WebDriverAgent's source-JSON node. Every field is optional and several are
 *  stringly typed (`isVisible` arrives as `"1"`, `"true"` or `true` depending on
 *  the WebDriverAgent build), which is why nothing here is read without a
 *  coercion. */
interface WdaNode {
  type?: string;
  name?: string;
  label?: string;
  rawIdentifier?: string | null;
  value?: unknown;
  placeholderValue?: string | null;
  isEnabled?: unknown;
  isVisible?: unknown;
  isFocused?: unknown;
  isSelected?: unknown;
  rect?: { x?: number; y?: number; width?: number; height?: number };
  children?: WdaNode[];
}

/** WebDriverAgent reports booleans as `true`, `"true"` or `"1"` depending on the
 *  build and the field. Anything else is false — an unreadable flag must not
 *  become a confident `true`. */
function flag(raw: unknown): boolean {
  return raw === true || raw === "true" || raw === "1" || raw === 1;
}

/** A WebDriverAgent `value` as a string, or undefined. Only a SCALAR is
 *  stringified: a switch control reports `"1"`, a slider `"50%"`, a picker a
 *  number — and an object would stringify to `[object Object]`, which reads like
 *  a value and is not one. */
function scalar(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  return undefined;
}

function rectOf(raw: WdaNode["rect"]): NativeRect {
  return {
    x: raw?.x ?? 0,
    y: raw?.y ?? 0,
    width: raw?.width ?? 0,
    height: raw?.height ?? 0,
  };
}

/** The accessibility identifier, and the one genuinely lossy read in the mapping.
 *
 *  WebDriverAgent 4.x and later report `rawIdentifier`, which IS
 *  `accessibilityIdentifier` verbatim — when it is present this is exact. Older
 *  builds report only `name`, which WebDriverAgent defines as "the identifier if
 *  it is non-empty, otherwise the label". So on an older build an element with an
 *  identifier and no label is indistinguishable from one with a label and no
 *  identifier, and the only signal left is whether `name` differs from `label`.
 *
 *  The fallback therefore claims an identifier only when `name` and `label`
 *  disagree. It UNDER-reports: an element whose identifier and label are the same
 *  string loses its identifier and falls back to the path-keyed ref, which is the
 *  honest status of an element browxai cannot tell apart. It never over-reports,
 *  which is the direction that would matter — a fabricated identifier would mint a
 *  ref that survives a layout change it should not have survived. */
export function identifierOf(node: WdaNode): string | undefined {
  const raw = node.rawIdentifier;
  if (typeof raw === "string" && raw.length > 0) return raw;
  const name = node.name;
  if (typeof name === "string" && name.length > 0 && name !== node.label) return name;
  return undefined;
}

/** `XCUIElementTypeButton` → `Button`. Older WebDriverAgent builds already strip
 *  the prefix, so this is idempotent. */
export function elementType(raw: string | undefined): string {
  if (!raw) return "Other";
  return raw.startsWith("XCUIElementType") ? raw.slice("XCUIElementType".length) : raw;
}

/** WebDriverAgent's source JSON → browxai's vendor-free `NativeNode` tree.
 *
 *  Bounded by construction: a hierarchy deeper than `maxDepth` is TRUNCATED, not
 *  rejected, matching the a11y walk's own containment ceiling. An XCUITest tree on
 *  a real screen is tens of levels; the cap is there for a malformed dump. */
export function toNativeTree(raw: unknown, maxDepth = 200): NativeNode {
  const convert = (node: WdaNode, depth: number): NativeNode => {
    const type = elementType(node.type);
    const label = typeof node.label === "string" && node.label ? node.label : undefined;
    // Never retain raw WDA values on SecureTextField nodes; hierarchy and element
    // substrates emit "<secure>" instead.
    const value = type === "SecureTextField" ? undefined : scalar(node.value);
    const placeholder =
      typeof node.placeholderValue === "string" && node.placeholderValue
        ? node.placeholderValue
        : undefined;
    return {
      type,
      ...(identifierOf(node) !== undefined ? { identifier: identifierOf(node) } : {}),
      ...(label !== undefined ? { label } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(placeholder !== undefined ? { placeholder } : {}),
      enabled: flag(node.isEnabled),
      visible: flag(node.isVisible),
      ...(node.isFocused !== undefined ? { focused: flag(node.isFocused) } : {}),
      ...(node.isSelected !== undefined ? { selected: flag(node.isSelected) } : {}),
      rect: rectOf(node.rect),
      children:
        depth >= maxDepth ? [] : (node.children ?? []).map((child) => convert(child, depth + 1)),
    };
  };
  // `raw` is the parsed `value` of a WebDriverAgent response, so its static type
  // is `unknown` and `convert` re-checks every field it reads. A null dump yields
  // a well-formed empty root.
  return convert(raw ?? {}, 0);
}

function scaleRects(node: NativeNode, by: number): NativeNode {
  const { x, y, width, height } = node.rect;
  return {
    ...node,
    rect: { x: x * by, y: y * by, width: width * by, height: height * by },
    children: node.children.map((child) => scaleRects(child, by)),
  };
}

/** Seconds, because `dragfromtoforduration` takes seconds while every browxai
 *  gesture argument is milliseconds. */
const MS_PER_SEC = 1000;

export class IosXcuiDriver implements NativeDriver {
  readonly platform = "ios" as const;
  /** Screenshot pixels per point, once measured. A device's scale never changes. */
  private scale: number | undefined;

  constructor(
    private readonly wda: WdaClient,
    private readonly host: IosDeviceHost,
  ) {}

  async hierarchy(): Promise<NativeNode> {
    const tree = toNativeTree(await this.wda.source());
    const scale = await this.pixelsPerPoint(tree.rect);
    return scale === 1 ? tree : scaleRects(tree, scale);
  }

  /** Read once per session, from WebDriverAgent. A build that does not report it is
   *  measured from one screenshot and the app's own frame, long side against long
   *  side so a rotated screen gives the same answer; that assumes the app fills the
   *  screen. A failed read throws: guessing would send the next tap to the wrong
   *  place. A measurement with no size, or under one pixel per point, answers 1 and
   *  is made again next time. */
  private async pixelsPerPoint(frame?: NativeRect): Promise<number> {
    if (this.scale !== undefined) return this.scale;
    const reported = await this.wda.screenScale();
    if (reported !== undefined) {
      this.scale = reported;
      return reported;
    }
    const { width, height } = frame ?? toNativeTree(await this.wda.source(), 0).rect;
    const image = pngDimensions(await this.host.screenshot());
    const points = Math.max(width, height);
    if (!image || !(points > 0)) return 1;
    const measured = Math.max(image.width, image.height) / points;
    if (measured < 1) return 1;
    this.scale = measured;
    return measured;
  }

  private async toPoints(at: NativePoint): Promise<NativePoint> {
    const scale = await this.pixelsPerPoint();
    return { x: at.x / scale, y: at.y / scale };
  }

  /** The host's screenshot. On a simulator that is simctl's, the one read that
   *  works with no WebDriverAgent running, and it captures the whole screen
   *  including anything drawn over the app. A phone has no simctl, so its host
   *  asks WebDriverAgent. */
  async screenshot(): Promise<Buffer> {
    return this.host.screenshot();
  }

  async findByIdentifier(identifier: string): Promise<string | null> {
    return this.wda.findByAccessibilityId(identifier);
  }

  async clearValue(elementId: string): Promise<void> {
    await this.wda.clear(elementId);
  }

  async setValue(elementId: string, text: string): Promise<void> {
    await this.wda.setValue(elementId, text);
  }

  async typeText(text: string): Promise<void> {
    await this.wda.keys(text);
  }

  async typeSecretChunk(chunk: string): Promise<void> {
    await this.wda.typeSecretChunk(chunk);
  }

  async tap(at: NativePoint): Promise<void> {
    const point = await this.toPoints(at);
    await this.wda.tap(point.x, point.y);
  }

  async swipe(from: NativePoint, to: NativePoint, durationMs: number): Promise<void> {
    const start = await this.toPoints(from);
    await this.wda.drag(start, await this.toPoints(to), durationMs / MS_PER_SEC);
  }

  /** XCUITest's pinch is element-scoped, so a whole-screen pinch applies to the
   *  application element. `centre` is unused: XCUITest pinches about the target
   *  element's own centre and exposes no origin argument, which is a real
   *  difference from the CDP path and is reported as a warning rather than
   *  silently ignored (see `ios-actions.ts`). */
  async pinch(_centre: NativePoint, scale: number, velocity: number): Promise<void> {
    const root = await this.wda.activeElementRoot();
    if (!root) throw new Error("ios-pinch-no-root: WebDriverAgent reported no application element");
    await this.wda.pinch(root, scale, velocity);
  }

  async pressButton(name: string): Promise<void> {
    await this.wda.pressButton(name);
  }

  /** The host's deep link: `simctl openurl` on a simulator, which works whether
   *  or not an XCUITest session is attached, and WebDriverAgent's `/url` on a
   *  phone. */
  async openUrl(url: string): Promise<void> {
    await this.host.openUrl(url);
  }

  async foregroundApp(): Promise<NativeAppInfo> {
    const info = await this.wda.activeAppInfo();
    return {
      bundleId: info.bundleId ?? "",
      ...(info.name !== undefined ? { name: info.name } : {}),
      ...(info.pid !== undefined ? { pid: info.pid } : {}),
    };
  }

  async close(): Promise<void> {
    await this.wda.deleteSession();
  }
}
