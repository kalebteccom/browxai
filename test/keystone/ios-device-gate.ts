// The gate for the manual iPhone keystone (ios-device.keystone.test.ts).
//
// Three outcomes, the same as android-device-gate.ts, and only the first skips:
//
//   - "absent"      no BROWX_KEYSTONE_IOS_* variable is set. Nobody asked for the
//                   phone lane, so it skips. CI always lands here.
//   - "incomplete"  some are set and some are not. The lane fails and names the
//                   missing ones.
//   - "configured"  all are set. `iosPhoneProblem` then checks the phone, and a
//                   phone that is unpaired, disconnected, locked or unreachable
//                   fails the lane.
//
// The gate reads its own variables. A shell that has BROWX_IOS_* set for daily
// use does not start driving a phone when someone runs the keystones.

import {
  defaultDevicectlRunner,
  type DevicectlDevice,
  type DevicectlRunner,
} from "../../src/engine/adapters/ios/devicectl.js";
import { findReadyPhone } from "../../src/engine/adapters/ios/device-session.js";
import { defaultHttp, WdaClient, type Http } from "../../src/engine/adapters/ios/wda-client.js";

const VARIABLES = {
  wdaUrl: "BROWX_KEYSTONE_IOS_WDA_URL",
  device: "BROWX_KEYSTONE_IOS_DEVICE",
  appId: "BROWX_KEYSTONE_IOS_APP_ID",
  tapLabel: "BROWX_KEYSTONE_IOS_TAP_LABEL",
  shownLabel: "BROWX_KEYSTONE_IOS_SHOWN_LABEL",
} as const;

export interface IosPhoneTarget {
  /** `http://<phone address>:8100`, where WebDriverAgent answers. */
  wdaUrl: string;
  /** The phone's CoreDevice identifier or hardware UDID. */
  device: string;
  /** The app under test. The operator's own app, never a `com.apple.` one. */
  appId: string;
  /** A label on the app's first screen that opens another screen when tapped. */
  tapLabel: string;
  /** A label that shows only on the screen `tapLabel` opens. */
  shownLabel: string;
}

export type IosPhoneGate =
  | { kind: "absent" }
  | { kind: "incomplete"; missing: string[] }
  | { kind: "configured"; target: IosPhoneTarget };

export function iosPhoneGate(env: NodeJS.ProcessEnv = process.env): IosPhoneGate {
  const read = (name: string): string => env[name]?.trim() ?? "";
  const names = Object.values(VARIABLES);
  const missing = names.filter((name) => read(name) === "");
  if (missing.length === names.length) return { kind: "absent" };
  if (missing.length > 0) return { kind: "incomplete", missing };
  return {
    kind: "configured",
    target: {
      wdaUrl: read(VARIABLES.wdaUrl).replace(/\/+$/, ""),
      device: read(VARIABLES.device),
      appId: read(VARIABLES.appId),
      tapLabel: read(VARIABLES.tapLabel),
      shownLabel: read(VARIABLES.shownLabel),
    },
  };
}

export type IosPhoneCheck =
  { ok: true; phone: DevicectlDevice; wdaBuild: string } | { ok: false; reason: string };

/** Check the phone the way a session open does, before the server starts. The
 *  reason never carries the phone's address or its identifier. */
export async function checkIosPhone(
  target: IosPhoneTarget,
  deps: { devicectl?: DevicectlRunner; http?: Http } = {},
): Promise<IosPhoneCheck> {
  const wda = new WdaClient(target.wdaUrl, deps.http ?? defaultHttp(10_000, "device"));
  try {
    const phone = await findReadyPhone(target.device, deps.devicectl ?? defaultDevicectlRunner);
    const status = await wda.status();
    if (await wda.locked()) return { ok: false, reason: "the phone is locked. Unlock it by hand." };
    const build = (status.build as { version?: unknown } | undefined)?.version;
    return { ok: true, phone, wdaBuild: typeof build === "string" ? build : "not reported" };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: withoutPhoneIds(message, target) };
  }
}

function withoutPhoneIds(message: string, target: IosPhoneTarget): string {
  let host = "";
  try {
    host = new URL(target.wdaUrl).hostname;
  } catch {
    // Not a URL. The whole value is dropped below.
  }
  return [target.wdaUrl, host, target.device]
    .filter((v) => v.length > 0)
    .reduce((text, v) => text.replaceAll(v, "<phone>"), message);
}
