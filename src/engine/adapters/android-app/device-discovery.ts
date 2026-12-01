// Partition `adb devices` rows for `device_list` and `browxai doctor` (RFC 0017 D12).
//
// Emulators (`emulator-<digits>`) are always listed; physical devices are listed
// ONLY when their exact serial appears in `BROWX_ANDROID_DEVICE_ALLOWLIST`.
// Every other physical device is counted in `notAllowedCount` and never probed
// with `getprop`.

import type { AdbDevice } from "../adb.js";
import { deviceClassOf, isAndroidDeviceAllowlisted } from "./device-config.js";

export interface PartitionedAndroidDevices {
  emulators: AdbDevice[];
  allowedPhysical: AdbDevice[];
  notAllowedCount: number;
}

export function partitionAndroidDevices(
  rows: readonly AdbDevice[],
  allowlist: readonly string[],
): PartitionedAndroidDevices {
  const emulators: AdbDevice[] = [];
  const allowedPhysical: AdbDevice[] = [];
  let notAllowedCount = 0;

  for (const row of rows) {
    if (deviceClassOf(row.serial) === "emulator") {
      emulators.push(row);
    } else if (isAndroidDeviceAllowlisted(row.serial, allowlist)) {
      allowedPhysical.push(row);
    } else {
      notAllowedCount += 1;
    }
  }

  return { emulators, allowedPhysical, notAllowedCount };
}
