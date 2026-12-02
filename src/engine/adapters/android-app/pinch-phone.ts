// Physical Android device pinch orchestration (RFC 0018 G1-G10).
// Extracted from `phone-device.ts` to keep `AndroidPhoneDevice` within the
// 450-line budget while keeping `AndroidPhoneDevice.prototype.pinch` as the
// single chokepoint override pinned by `android-phone-device-guard.test.ts`.

import { maskTransportText, type ForegroundApp } from "./adb-commands.js";
import type { AndroidDeviceIO } from "./device.js";
import { NativeDeviceError } from "./device-error.js";
import { onAndroidAppList } from "./device-config.js";
import type { AndroidDeviceRateLimiter } from "./device-limits.js";
import { extractAppWindowBoundsFromHierarchy } from "./pinch-geometry.js";
import { resolvePinchHelper } from "./pinch-helper-pins.js";
import {
  runAndroidPinch,
  type AndroidPinchDeviceSurface,
  type AndroidPinchReport,
  type AndroidPinchRequest,
} from "./pinch-runner.js";

export interface PhonePinchContext {
  readonly device: AndroidPinchDeviceSurface;
  readonly io: AndroidDeviceIO;
  readonly apps: readonly string[];
  readonly limits: AndroidDeviceRateLimiter;
  readonly sleep: (ms: number) => Promise<void>;
  readonly pollIntervalMs?: number;
  readonly termGraceMs?: number;
  strictForeground(): Promise<ForegroundApp | null>;
  assertForeground(): Promise<void>;
  foregroundRefusal(fg: ForegroundApp | null): NativeDeviceError;
  dumpRawHierarchy(): Promise<string>;
  checkForegroundAllowed(): Promise<
    { allowed: true } | { allowed: false; code: string; reason: string }
  >;
}

/** Run one physical-device guarded two-finger pinch (G2/G3/G5/G6/G7/G10). */
export async function runPhonePinch(
  ctx: PhonePinchContext,
  req: AndroidPinchRequest,
): Promise<AndroidPinchReport> {
  // Resolve helper before burning rate-limit quota or touching adb.
  try {
    resolvePinchHelper(req.env ?? process.env);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const colon = /^([a-z][a-z0-9-]+):\s*(.*)$/s.exec(msg);
    throw new NativeDeviceError(
      colon?.[1] ?? "native-pinch-needs-multitouch-driver",
      colon?.[2] ?? msg,
    );
  }

  // RFC 0018 G5: fast-fail rate limit check BEFORE G2 foreground fence.
  ctx.limits.check("input");
  const fg = await ctx.strictForeground();
  if (!fg || !onAndroidAppList(ctx.apps, fg.packageName)) {
    throw ctx.foregroundRefusal(fg);
  }

  // RFC 0018 G6: physical-device chokepoint ALWAYS extracts live frontmost
  // app root window bounds from the hierarchy, ignoring any caller-supplied appBounds.
  const xml = await ctx.dumpRawHierarchy();
  const appBounds = extractAppWindowBoundsFromHierarchy(xml, fg.packageName);
  if (!appBounds) {
    throw new NativeDeviceError(
      "android-pinch-out-of-bounds",
      "could not determine frontmost allowlisted app root window bounds from the view hierarchy.",
    );
  }

  return runAndroidPinch(
    ctx.device,
    ctx.io,
    { ...req, appBounds },
    {
      beforeStage: () => ctx.assertForeground(),
      beforeDispatch: async () => {
        ctx.limits.check("input");
        await ctx.assertForeground();
        ctx.limits.take("input");
      },
      checkForeground: () => ctx.checkForegroundAllowed(),
      sleep: ctx.sleep,
      maskText: (text) => maskTransportText(text, ctx.device.serial),
      unconfirmedOnTransportFailure: true,
      ...(ctx.pollIntervalMs !== undefined ? { pollIntervalMs: ctx.pollIntervalMs } : {}),
      ...(ctx.termGraceMs !== undefined ? { remoteTermGraceMs: ctx.termGraceMs } : {}),
    },
  );
}
