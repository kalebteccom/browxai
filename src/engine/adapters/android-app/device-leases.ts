// Shared in-process Android device lease table for `android-app` (UiAutomator)
// and `android` (Chrome / WebView over adb + CDP).
//
// Why one table for both engines:
//   - Two `android-app` sessions cannot share one serial because `uiautomator
//     dump` has a single owner per device.
//   - On a physical phone, two unrelated apps cannot both be frontmost under
//     the RFC 0017 G5 foreground fence, so an `android-app` session and a
//     conflicting `android` Chrome/WebView session must not fight over the same
//     handset.
//   - A hybrid app pairs ONE `android-app` native session with `android`
//     WebView session(s) for the SAME allowlisted package on one serial: native
//     input stays in `android-app` while the embedded WebView runs on the CDP
//     page substrate.
//   - Multiple `android` Chrome sessions (or multiple WebView sessions for the
//     same package) share one serial cleanly because tab-level isolation is
//     enforced separately by `attachLeases`.
//
// Physical serials and `host:port` endpoints are never echoed in refusals.

import { ANDROID_SERIAL_ENV, deviceClassOf } from "./device-config.js";
import { NativeDeviceError } from "./device.js";

export type AndroidLeaseKind = "native" | "cdp";

export interface AndroidDeviceLeaseSpec {
  readonly serial: string;
  readonly sessionId: string;
  readonly kind: AndroidLeaseKind;
  /** Target package for native physical sessions or WebView CDP sessions. */
  readonly appId?: string;
  /** True when a `cdp` lease targets an app's WebView rather than Chrome. */
  readonly isWebView?: boolean;
}

export interface AndroidDeviceLeaseEntry {
  readonly serial: string;
  readonly sessionId: string;
  readonly kind: AndroidLeaseKind;
  readonly appId?: string;
  readonly isWebView: boolean;
}

function conflictReason(
  existing: AndroidDeviceLeaseEntry,
  incoming: AndroidDeviceLeaseEntry,
  isEmulator: boolean,
): string | null {
  if (existing.sessionId === incoming.sessionId) return null;

  // Two UiAutomator owners on the same serial always collide.
  if (existing.kind === "native" && incoming.kind === "native") {
    return "Only one UiAutomator client can hold a device: a second `uiautomator dump` fails for both.";
  }

  // Two CDP sessions on the same serial: allow same-lane Chrome+Chrome or
  // same-package WebView+WebView. On a physical phone, refuse mixing Chrome
  // with a WebView or mixing two different WebView packages (G5 foreground
  // fence only allows one frontmost app at a time).
  if (existing.kind === "cdp" && incoming.kind === "cdp") {
    if (!isEmulator) {
      if (existing.isWebView !== incoming.isWebView) {
        return (
          "A physical Android device cannot hold both a Chrome session and a WebView session " +
          "at once under the foreground fence."
        );
      }
      if (existing.isWebView && existing.appId !== incoming.appId) {
        return (
          "A physical Android device cannot hold WebView sessions for two different packages " +
          "at once under the foreground fence."
        );
      }
    }
    return null;
  }

  // Mixed `native` (`android-app`) + `cdp` (`android`) on the same serial.
  const nativeEntry = existing.kind === "native" ? existing : incoming;
  const cdpEntry = existing.kind === "cdp" ? existing : incoming;

  // Hybrid pair: `android-app` + `android` WebView on the same app.
  if (cdpEntry.isWebView) {
    if (isEmulator) return null;
    if (nativeEntry.appId && cdpEntry.appId && nativeEntry.appId === cdpEntry.appId) {
      return null;
    }
    return (
      "A physical Android device can pair an `android-app` session with an `android` WebView " +
      "session only when both target the exact same allowlisted package."
    );
  }

  // Native + Chrome on an emulator is allowed (separate transports); on a
  // physical phone it conflicts because Chrome and the native app cannot both
  // hold foreground under G5.
  if (isEmulator) return null;
  return (
    "A physical Android device cannot hold both an `android-app` session and a Chrome session " +
    "at once under the foreground fence."
  );
}

export class AndroidDeviceLeaseTable {
  private readonly bySerial = new Map<string, AndroidDeviceLeaseEntry[]>();

  /** Claim a lease on `spec.serial`, or refuse with `native-device-leased`
   *  naming only the holding session id (never physical serials). */
  acquire(spec: AndroidDeviceLeaseSpec): () => Promise<void> {
    const incoming: AndroidDeviceLeaseEntry = {
      serial: spec.serial,
      sessionId: spec.sessionId,
      kind: spec.kind,
      ...(spec.appId !== undefined ? { appId: spec.appId } : {}),
      isWebView: spec.isWebView === true,
    };
    const isEmulator = deviceClassOf(spec.serial) === "emulator";
    const current = this.bySerial.get(spec.serial) ?? [];

    for (const existing of current) {
      const reason = conflictReason(existing, incoming, isEmulator);
      if (reason) {
        const subject = isEmulator ? `device "${spec.serial}"` : "the allowlisted physical device";
        const next = isEmulator
          ? `Close that session, or boot a second emulator and point ${ANDROID_SERIAL_ENV} at it.`
          : "Close that session before opening a conflicting one on this physical device.";
        throw new NativeDeviceError(
          "native-device-leased",
          `${subject} is already leased by session "${existing.sessionId}". ${reason} ${next}`,
        );
      }
    }

    const updated = current.filter((entry) => entry.sessionId !== incoming.sessionId);
    updated.push(incoming);
    this.bySerial.set(spec.serial, updated);

    let released = false;
    return () => {
      if (released) return Promise.resolve();
      released = true;
      const list = this.bySerial.get(spec.serial);
      if (!list) return Promise.resolve();
      const remaining = list.filter((entry) => entry !== incoming);
      if (remaining.length === 0) this.bySerial.delete(spec.serial);
      else this.bySerial.set(spec.serial, remaining);
      return Promise.resolve();
    };
  }

  /** Snapshot of live leases for a serial (for tests and diagnostics). */
  forSerial(serial: string): readonly AndroidDeviceLeaseEntry[] {
    return [...(this.bySerial.get(serial) ?? [])];
  }

  /** Number of serials currently holding at least one lease. */
  size(): number {
    return this.bySerial.size;
  }
}

/** Process-wide shared Android device lease table consulted by both
 *  `android-app` and `android` (Chrome / WebView). */
export const androidDeviceLeases = new AndroidDeviceLeaseTable();
