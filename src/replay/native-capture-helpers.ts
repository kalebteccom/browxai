// Pure helpers, payload builders, and closed-log merging for native mobile
// (`android-app`, `ios-app`) and desktop (`macos-app`, `windows-app`,
// `linux-app`) `.browx` replay capture (RFC 0008 P3, RFC 0016).

import { readFile } from "node:fs/promises";
import { requireDesktop } from "../engine/session-desktop.js";
import { requireNative } from "../engine/session-native.js";
import type { DesktopSessionHandle, NativeSessionHandle } from "../engine/index.js";
import type { BrowserSession } from "../session/types.js";
import type { ReplayLogStats } from "./log.js";
import { mergeJsonlWithKeyframes, type StoredKeyframe } from "./native-tree.js";
import type { CaptureTier, NativeTouchPayload, ReplayDeviceInfo } from "./schema.js";

export const TOUCH_TOOLS = new Set([
  "click",
  "double_click",
  "drag",
  "gesture_swipe",
  "gesture_pinch",
]);

export const HIERARCHY_TOOLS = new Set([
  "click",
  "double_click",
  "fill",
  "press",
  "select",
  "drag",
  "scroll",
  "go_back",
  "navigate",
  "gesture_swipe",
  "gesture_pinch",
  "app_launch",
  "app_reset",
  "app_terminate",
  "snapshot",
]);

export const LIFECYCLE_TOOL_EVENT: Readonly<Record<string, string>> = {
  app_launch: "launch",
  app_terminate: "terminate",
  app_reset: "reset",
  app_install: "install",
  app_uninstall: "uninstall",
  app_foreground: "foreground",
};

export type NativeTarget =
  | { kind: "mobile"; handle: NativeSessionHandle }
  | { kind: "desktop"; handle: DesktopSessionHandle };

export interface NativeReplayOptions {
  tier: CaptureTier;
  sizeCap?: number;
  maxKeyframes?: number;
  maxKeyframeBytes?: number;
  isCancelled: () => boolean;
}

export interface NativeReplayFinalizeResult {
  keyframes: StoredKeyframe[];
  thinnedKeyframes: number;
  device: ReplayDeviceInfo;
  videoTotalGapMs?: number;
}

export function resolveNativeTarget(session: BrowserSession): NativeTarget | null {
  try {
    return { kind: "mobile", handle: requireNative(session) };
  } catch {
    /* not a mobile native session */
  }
  try {
    return { kind: "desktop", handle: requireDesktop(session) };
  } catch {
    /* not a desktop native session */
  }
  return null;
}

export function asRec(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function finitePoint(v: unknown): { x: number; y: number } | undefined {
  const rec = asRec(v);
  if (!rec) return undefined;
  const x = rec.x;
  const y = rec.y;
  if (typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y)) {
    return { x, y };
  }
  return undefined;
}

/** A point given bare (`gesture_swipe`) or as a target's `coords` (`drag`). */
function endPoint(v: unknown): { x: number; y: number } | undefined {
  return finitePoint(v) ?? finitePoint(asRec(v)?.coords);
}

export function extractTouchPayload(tool: string, args: unknown): NativeTouchPayload {
  const rec = asRec(args);
  const target: NonNullable<NativeTouchPayload["target"]> = {};
  if (typeof rec?.ref === "string") target.ref = rec.ref;
  if (typeof rec?.selector === "string") target.selector = rec.selector;
  const targetRec = asRec(rec?.target);
  if (typeof targetRec?.ref === "string") target.ref = targetRec.ref;
  if (typeof targetRec?.selector === "string") target.selector = targetRec.selector;

  const point =
    finitePoint(rec?.coords) ??
    finitePoint(targetRec?.coords) ??
    endPoint(rec?.from) ??
    finitePoint(rec?.center) ??
    finitePoint(rec);
  const to = endPoint(rec?.to);
  return {
    kind: tool,
    ...(Object.keys(target).length > 0 ? { target } : {}),
    ...(point ? { point } : {}),
    ...(to ? { to } : {}),
  };
}

const SECRET_ALIAS_RE = /^<([A-Z][A-Z0-9_]*)>$/;

/** The alias of a successful blind secret fill, or undefined. On a native
 *  engine a `fill` whose value is a registered alias succeeds only through the
 *  blind-secret path, so the result's `ok` is the signal (RFC 0019 D6). */
export function secretTypedAlias(
  tool: string,
  args: unknown,
  ok: boolean,
  names: readonly string[],
): string | undefined {
  if (!ok || tool !== "fill") return undefined;
  const value = asRec(args)?.value;
  if (typeof value !== "string") return undefined;
  const match = SECRET_ALIAS_RE.exec(value);
  return match && names.includes(match[1]!) ? value : undefined;
}

/** Merge retained native keyframes into a closed JSONL buffer and return the
 *  updated stats and thinning count. Pure over the closed log + summary. */
export function mergeNativeIntoClosedLog(
  captured: Buffer,
  stats: ReplayLogStats,
  nativeSummary: NativeReplayFinalizeResult | undefined,
  caps: { sizeCap?: number; eventCap?: number },
): { buffer: Buffer; stats: ReplayLogStats; thinnedKeyframes: number } {
  if (!nativeSummary) return { buffer: captured, stats, thinnedKeyframes: 0 };
  const counts = { ...stats.counts };
  let totalEvents = stats.events;
  let thinnedKeyframes = nativeSummary.thinnedKeyframes;
  let buffer = captured;
  if (nativeSummary.keyframes.length > 0) {
    const truncatedAt =
      stats.truncated && stats.truncated.reason !== "backpressure" ? stats.truncated.at : undefined;
    const merged = mergeJsonlWithKeyframes(captured, nativeSummary.keyframes, {
      maxBytes: caps.sizeCap,
      maxEvents: caps.eventCap,
      baseEvents: stats.events,
      truncatedAt,
    });
    buffer = merged.buffer;
    if (merged.mergedKeyframes > 0) {
      counts["native/hierarchy"] = (counts["native/hierarchy"] ?? 0) + merged.mergedKeyframes;
      totalEvents += merged.mergedKeyframes;
    }
    thinnedKeyframes += merged.extraThinned;
  }
  return { buffer, stats: { ...stats, events: totalEvents, counts }, thinnedKeyframes };
}

/** Merge retained native keyframes from an on-disk closed JSONL log only when
 *  keyframes exist; otherwise returns without reading the file so browser
 *  recordings stream straight from disk. */
export async function mergeNativeFileIntoClosedLog(
  jsonlPath: string,
  stats: ReplayLogStats,
  nativeSummary: NativeReplayFinalizeResult | undefined,
  caps: { sizeCap?: number; eventCap?: number },
): Promise<{ buffer?: Buffer; stats: ReplayLogStats; thinnedKeyframes: number }> {
  if (!nativeSummary || nativeSummary.keyframes.length === 0) {
    return { stats, thinnedKeyframes: nativeSummary?.thinnedKeyframes ?? 0 };
  }
  return mergeNativeIntoClosedLog(await readFile(jsonlPath), stats, nativeSummary, caps);
}
