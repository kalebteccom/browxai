// Pure helpers for native `.browx` replay keyframes: compacting an `A11yNode`
// tree with mask-before-cut + password scrubbing, bounded oldest-keyframe
// thinning, and chronological JSONL merge on `end()`.

import type { A11yNode } from "../page/a11y-types.js";
import { isSecureIosNode } from "../page/ios-hierarchy.js";
import { capMasked, PLAIN_CUT, type TextCut } from "../util/frame-cap.js";
import { sanitizeUrlsInText } from "../util/url-sanitizer.js";

/** Maximum tree depth copied into one `native/hierarchy` keyframe. */
export const MAX_KEYFRAME_DEPTH = 32;
/** Maximum nodes copied into one `native/hierarchy` keyframe. */
export const MAX_KEYFRAME_NODES = 500;
/** Maximum characters kept per string field inside a keyframe (mask-before-cut). */
export const MAX_KEYFRAME_TEXT_CHARS = 200;
/** Default maximum retained `native/hierarchy` keyframes per recording. */
export const DEFAULT_MAX_KEYFRAMES = 64;
/** Default byte ceiling across all retained `native/hierarchy` keyframes (4 MiB). */
export const DEFAULT_MAX_KEYFRAME_BYTES = 4 * 1024 * 1024;

export interface CompactNativeNode {
  ref: string;
  role: string;
  name?: string;
  value?: string;
  testId?: string;
  tag?: string;
  text?: string;
  disabled?: boolean;
  checked?: boolean | "mixed";
  pressed?: boolean | "mixed";
  selected?: boolean;
  expanded?: boolean;
  focused?: boolean;
  children?: CompactNativeNode[];
}

export interface CompactNativeTreeResult {
  tree: CompactNativeNode;
  nodeCount: number;
  truncated: boolean;
}

export interface CompactTreeOptions {
  maxDepth?: number;
  maxNodes?: number;
  maxTextChars?: number;
}

const DESKTOP_SECURE_TAGS = new Set(["AXSecureTextField", "password text"]);

function isSecureNode(node: A11yNode): boolean {
  if (node.value === "<secure>") return true;
  if (node.role === "password" || node.role === "password text") return true;
  if (node.tag && (isSecureIosNode({ type: node.tag }) || DESKTOP_SECURE_TAGS.has(node.tag))) {
    return true;
  }
  if (node.inputType === "password") return true;
  const extra = node as A11yNode & { password?: boolean; secure?: boolean };
  return extra.password === true || extra.secure === true;
}

function cleanText(
  raw: string | undefined,
  maxChars: number,
  textCut: TextCut,
): { value: string | undefined; cut: boolean } {
  if (raw === undefined) return { value: undefined, cut: false };
  const sanitised = sanitizeUrlsInText(raw);
  const capped = capMasked(sanitised, maxChars, textCut.mask, textCut.slack);
  const value = !capped.truncated && textCut.mask ? textCut.mask(capped.payload) : capped.payload;
  return { value, cut: capped.truncated === true };
}

function buildCompactNode(
  src: A11yNode,
  maxTextChars: number,
  textCut: TextCut,
): { node: CompactNativeNode; cut: boolean } {
  const secure = isSecureNode(src);
  const nameRes = cleanText(src.name, maxTextChars, textCut);
  const valRes = secure
    ? { value: "<secure>", cut: false }
    : cleanText(src.value, maxTextChars, textCut);
  const textRes = secure
    ? { value: undefined, cut: false }
    : cleanText(src.text, maxTextChars, textCut);
  const testIdRes = cleanText(src.testId, maxTextChars, textCut);
  const tagRes = cleanText(src.tag, maxTextChars, textCut);
  const roleRes = cleanText(src.role, maxTextChars, textCut);

  const out: CompactNativeNode = {
    ref: src.ref,
    role: roleRes.value ?? "generic",
    ...(nameRes.value !== undefined ? { name: nameRes.value } : {}),
    ...(valRes.value !== undefined ? { value: valRes.value } : {}),
    ...(testIdRes.value !== undefined ? { testId: testIdRes.value } : {}),
    ...(tagRes.value !== undefined ? { tag: tagRes.value } : {}),
    ...(textRes.value !== undefined ? { text: textRes.value } : {}),
    ...(src.disabled !== undefined ? { disabled: src.disabled } : {}),
    ...(src.checked !== undefined ? { checked: src.checked } : {}),
    ...(src.pressed !== undefined ? { pressed: src.pressed } : {}),
    ...(src.selected !== undefined ? { selected: src.selected } : {}),
    ...(src.expanded !== undefined ? { expanded: src.expanded } : {}),
    ...(src.focused !== undefined ? { focused: src.focused } : {}),
  };
  const cut =
    nameRes.cut || valRes.cut || textRes.cut || testIdRes.cut || tagRes.cut || roleRes.cut;
  return { node: out, cut };
}

/** Compact an `A11yNode` tree for a `native/hierarchy` replay keyframe.
 *  Iterative bounded walk: enforces node count, depth, mask-before-cut text
 *  caps, and unconditional `<secure>` password scrubbing. */
export function compactNativeTree(
  root: A11yNode,
  textCut: TextCut = PLAIN_CUT,
  opts: CompactTreeOptions = {},
): CompactNativeTreeResult {
  const maxDepth = Math.max(1, opts.maxDepth ?? MAX_KEYFRAME_DEPTH);
  const maxNodes = Math.max(1, opts.maxNodes ?? MAX_KEYFRAME_NODES);
  const maxTextChars = Math.max(16, opts.maxTextChars ?? MAX_KEYFRAME_TEXT_CHARS);

  const rootBuilt = buildCompactNode(root, maxTextChars, textCut);
  let nodeCount = 1;
  let truncated = rootBuilt.cut;

  const stack: Array<{ src: A11yNode; dst: CompactNativeNode; depth: number }> = [
    { src: root, dst: rootBuilt.node, depth: 0 },
  ];

  // bound: each pop visits at most `maxNodes` nodes total across the entire walk.
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const kids = cur.src.children;
    if (!kids || kids.length === 0) continue;
    if (cur.depth >= maxDepth) {
      truncated = true;
      continue;
    }
    const kept: CompactNativeNode[] = [];
    const nextItems: Array<{ src: A11yNode; dst: CompactNativeNode; depth: number }> = [];
    for (const child of kids) {
      if (nodeCount >= maxNodes) {
        truncated = true;
        break;
      }
      const built = buildCompactNode(child, maxTextChars, textCut);
      nodeCount += 1;
      if (built.cut) truncated = true;
      kept.push(built.node);
      nextItems.push({ src: child, dst: built.node, depth: cur.depth + 1 });
    }
    if (kept.length > 0) cur.dst.children = kept;
    for (let i = nextItems.length - 1; i >= 0; i--) {
      stack.push(nextItems[i]!);
    }
  }

  return { tree: rootBuilt.node, nodeCount, truncated };
}

export interface StoredKeyframe {
  t: number;
  line: string;
  bytes: number;
}

/** Bounded in-memory ring of serialized `native/hierarchy` keyframes with
 *  oldest-keyframe thinning so memory stays bounded over long sessions. */
export class KeyframeRing {
  private readonly items: StoredKeyframe[] = [];
  private totalBytes = 0;
  private thinned = 0;

  constructor(
    readonly maxKeyframes: number = DEFAULT_MAX_KEYFRAMES,
    readonly maxBytes: number = DEFAULT_MAX_KEYFRAME_BYTES,
  ) {}

  get count(): number {
    return this.items.length;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get thinnedCount(): number {
    return this.thinned;
  }

  push(t: number, line: string): boolean {
    const bytes = Buffer.byteLength(line, "utf8");
    if (this.maxKeyframes <= 0 || bytes > this.maxBytes) {
      this.thinned += 1;
      return false;
    }
    // bound: each shift removes one item from `this.items` (finite length).
    while (
      this.items.length > 0 &&
      (this.items.length >= this.maxKeyframes || this.totalBytes + bytes > this.maxBytes)
    ) {
      const evicted = this.items.shift()!;
      this.totalBytes -= evicted.bytes;
      this.thinned += 1;
    }
    this.items.push({ t, line, bytes });
    this.totalBytes += bytes;
    return true;
  }

  drain(): StoredKeyframe[] {
    const out = this.items.splice(0, this.items.length);
    this.totalBytes = 0;
    return out;
  }

  clear(): void {
    this.items.length = 0;
    this.totalBytes = 0;
  }
}

export interface MergeKeyframesOptions {
  maxBytes?: number;
  maxEvents?: number;
  baseEvents: number;
  truncatedAt?: number;
}

export interface MergeKeyframesResult {
  buffer: Buffer;
  mergedKeyframes: number;
  extraThinned: number;
}

function parseTimestamp(line: string): number {
  try {
    const parsed = JSON.parse(line) as { t?: unknown };
    return typeof parsed.t === "number" && Number.isFinite(parsed.t) ? parsed.t : 0;
  } catch {
    return 0;
  }
}

/** Chronologically merge retained `native/hierarchy` keyframes into the closed
 *  `events.jsonl` buffer, respecting the recording's byte/event caps and
 *  truncation watermark. */
export function mergeJsonlWithKeyframes(
  baseJsonl: Buffer,
  keyframes: readonly StoredKeyframe[],
  opts: MergeKeyframesOptions,
): MergeKeyframesResult {
  if (keyframes.length === 0) {
    return { buffer: baseJsonl, mergedKeyframes: 0, extraThinned: 0 };
  }

  const maxBytes = opts.maxBytes ?? Number.POSITIVE_INFINITY;
  const maxEvents = opts.maxEvents ?? Number.POSITIVE_INFINITY;
  let runningBytes = baseJsonl.byteLength;
  let runningEvents = opts.baseEvents;

  const eligible: StoredKeyframe[] = [];
  let extraThinned = 0;
  for (const kf of keyframes) {
    if (opts.truncatedAt !== undefined && kf.t > opts.truncatedAt) {
      extraThinned += 1;
      continue;
    }
    eligible.push(kf);
  }

  // If adding all eligible keyframes would exceed the recording's caps, thin the
  // oldest keyframes first so the most recent screen states survive.
  const kept: StoredKeyframe[] = [];
  for (let i = eligible.length - 1; i >= 0; i--) {
    const kf = eligible[i]!;
    if (runningEvents + 1 <= maxEvents && runningBytes + kf.bytes <= maxBytes) {
      runningEvents += 1;
      runningBytes += kf.bytes;
      kept.push(kf);
    } else {
      extraThinned += 1;
    }
  }
  kept.reverse();

  if (kept.length === 0) {
    return { buffer: baseJsonl, mergedKeyframes: 0, extraThinned };
  }

  const baseText = baseJsonl.toString("utf8");
  const baseLines = baseText === "" ? [] : baseText.split("\n").filter((l) => l.length > 0);
  const merged: string[] = [];
  let bi = 0;
  let ki = 0;

  // bound: each iteration advances `bi` or `ki` by 1 until both reach end.
  while (bi < baseLines.length && ki < kept.length) {
    const baseLine = baseLines[bi]!;
    const kf = kept[ki]!;
    if (parseTimestamp(baseLine) <= kf.t) {
      merged.push(baseLine);
      bi += 1;
    } else {
      merged.push(kf.line.endsWith("\n") ? kf.line.slice(0, -1) : kf.line);
      ki += 1;
    }
  }
  while (bi < baseLines.length) {
    merged.push(baseLines[bi]!);
    bi += 1;
  }
  while (ki < kept.length) {
    const kf = kept[ki]!;
    merged.push(kf.line.endsWith("\n") ? kf.line.slice(0, -1) : kf.line);
    ki += 1;
  }

  return {
    buffer: Buffer.from(`${merged.join("\n")}\n`, "utf8"),
    mergedKeyframes: kept.length,
    extraThinned,
  };
}
