// Android-app engine registration (RFC 0008) — one of the two native engines,
// alongside `ios-app`.
//
// It is a `registerEngine(...)` call like every other and it required no edit to
// any session factory, to `session-registry.ts` or to `host-build.ts`, which is
// the open-closed claim `ocp-engine-contract` exists to prove. What it did require
// was RFC 0009: an engine with no `Page`, no DOM, no URL and no `Locator` can
// only work once `TargetSubstrate`, `ElementSubstrate` and the capture widening
// exist, and they do.
//
// ATTACH-ONLY, LIKE `android`. A session leases a device that is already up;
// `device_boot` starts an emulator and is its own tool. Folding a 30-90 second
// cold boot into `open_session` would make session creation a call that can fail
// six ways and can take a minute and a half.
//
// ONE UiAutomation OWNER PER DEVICE (RFC 0008, Honest limits). A `uiautomator
// dump` cannot be shared: a second driver, an Espresso run or an accessibility
// service holding the connection makes every dump fail. So a serial is LEASED,
// and a second session naming the same serial gets a structured refusal naming
// the holder rather than two sessions quietly corrupting each other's reads.

import { randomUUID } from "node:crypto";
import type { BrowserSession, SessionOptions } from "../../session/types.js";
import { log } from "../../util/logging.js";
import { registerEngine } from "../registry.js";
import { capabilitiesFor } from "../capabilities.js";
import { androidAppSubstrateBundle } from "../../page/substrate-bundle-android-app.js";
import { buildNativeHandle, buildNativeSession } from "../../session/native-session.js";
import { AndroidDevice, defaultDeviceIO, NativeDeviceError } from "./android-app/device.js";
import {
  ANDROID_SERIAL_ENV,
  assertRequestedEmulatorSerial,
  deviceClassOf,
  pickEmulatorSerial,
} from "./android-app/device-config.js";
import { launchAndroidDeviceSession } from "./android-app/device-session.js";
import { androidDeviceLeases } from "./android-app/device-leases.js";
import { resolveAndroidSessionTarget } from "./android-app/device-settings.js";
import { AndroidEmulatorAdapter } from "./android-app/emulator.js";

/** Pick the emulator this session leases: the explicit env serial if set, else
 *  the single ready emulator. Any non-emulator serial refuses with
 *  `android-device-real-refused` before any shell command runs against it. */
async function pickSerial(): Promise<string> {
  const wanted = assertRequestedEmulatorSerial(process.env[ANDROID_SERIAL_ENV]);
  const rows = await new AndroidEmulatorAdapter().rawDevices();
  return pickEmulatorSerial(rows, wanted);
}

/** Claim `serial` in `leases` for `sessionId`, or refuse naming the holder.
 *  Physical serials and `host:port` endpoints are never echoed in the refusal. */
export function leaseAndroidSerial(
  leases: Map<string, string>,
  serial: string,
  sessionId: string,
): () => Promise<void> {
  const holder = leases.get(serial);
  if (holder && holder !== sessionId) {
    const isEmulator = deviceClassOf(serial) === "emulator";
    const subject = isEmulator ? `device "${serial}"` : "the allowlisted physical device";
    const next = isEmulator
      ? `Close that session, or boot a second emulator and point ${ANDROID_SERIAL_ENV} at it.`
      : "Close that session before opening a new one on this physical device.";
    throw new NativeDeviceError(
      "native-device-leased",
      `${subject} is already leased by session "${holder}". Only one UiAutomator client ` +
        `can hold a device: a second \`uiautomator dump\` fails for both. ${next}`,
    );
  }
  leases.set(serial, sessionId);
  // Returns `Promise<void>` without being `async`, which is the spelling the
  // substrate-adapter rule warns about — and it is safe HERE for the reason that
  // rule turns on: the hazard is an injected accessor throwing during argument
  // evaluation, before a promise exists. There is no accessor. `Map.get` and
  // `Map.delete` over an in-process table cannot throw, so there is nothing for
  // an `async` keyword to convert into a rejection.
  return () => {
    if (leases.get(serial) === sessionId) leases.delete(serial);
    return Promise.resolve();
  };
}

/** Claim the serial for this session in the shared Android device lease table,
 *  or refuse naming the holder. */
function leaseNative(serial: string, sessionId: string, appId?: string): () => Promise<void> {
  return androidDeviceLeases.acquire({
    serial,
    sessionId,
    kind: "native",
    ...(appId !== undefined ? { appId } : {}),
  });
}

async function makeAndroidAppAdapter(opts: SessionOptions): Promise<BrowserSession> {
  const mode = opts.launchMode ?? "managed";
  if (mode === "incognito") {
    throw new NativeDeviceError(
      "native-incognito-not-supported",
      "an Android app has no second browsing context to isolate into. To start from a known " +
        "state, use `app_reset`, which clears the app's data and its granted runtime permissions.",
    );
  }
  const sessionId = opts.sessionId ?? `native-${randomUUID()}`;
  const target = resolveAndroidSessionTarget(process.env);
  if (target.kind === "device") {
    return buildNativeSession(
      await launchAndroidDeviceSession({
        env: process.env,
        sessionId,
        lease: (serial, id) => leaseNative(serial, id, target.settings.appId),
        settings: target.settings,
      }),
    );
  }
  const serial = await pickSerial();
  const release = leaseNative(serial, sessionId);
  try {
    const device = new AndroidDevice(serial, defaultDeviceIO());
    const foreground = await device.foreground();
    log.info("session.native: android-app session ready", {
      serial,
      foreground: foreground?.packageName,
    });
    return buildNativeSession(
      buildNativeHandle(
        device,
        foreground ? { appId: foreground.packageName, activity: foreground.activity } : undefined,
        release,
      ),
    );
  } catch (err) {
    await release();
    throw err;
  }
}

registerEngine({
  kind: "android-app",
  capabilities: capabilitiesFor("android-app")!,
  // Off by default and loud-warned. The gate sits at SESSION CREATION rather than
  // per tool, so no native tool can be reached around it: this engine installs and
  // launches applications, drives an OS-level input pipeline every app on the
  // device receives, and photographs the screen, and the same code path aimed at
  // a real handset reaches the operator's phone (RFC 0008 §8).
  requiresCapability: "native-device",
  // An emulator or a handset, never a browser profile directory.
  usesBrowserProfile: false,
  // Attach-only: leases an already-running emulator or physical device
  // (cold boot lives in `device_boot`, not `open_session`). 60s covers adb
  // readiness, lease acquisition, app launch, and foreground verification.
  startTimeoutMs: 60_000,
  makeAdapter: makeAndroidAppAdapter,
  makeSubstrates: (deps) => androidAppSubstrateBundle(deps),
  // Nothing to wire. The Playwright engines attach console, bridge, policy,
  // download, stealth and worker subscriptions to a `BrowserContext`; Safari
  // attaches its BiDi console bridge. A native session has none of those seams
  // yet — the device log (logcat) reaches the archive through `EventSubstrate` at
  // RFC 0009 P4, which RFC 0008 P3 depends on. An empty post-wire is the honest
  // state, and it is what the synthetic engine does too.
  postWire: () => {},
});
