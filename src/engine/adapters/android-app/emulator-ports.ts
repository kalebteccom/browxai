// The console port each emulator boot claims. An emulator's serial is
// `emulator-<console port>`, so picking the port up front says which device a boot
// started, also while another boot runs.

import { createServer } from "node:net";
import { NativeDeviceError } from "./device-error.js";

/** adb looks for emulators on console ports 5554 to 5584, even ones only. The odd
 *  port above each is its adb port. */
const FIRST_PORT = 5554;
const LAST_PORT = 5584;

/** Ports of boots in flight in this process. An emulator that is up is in the
 *  device list, so a claim lasts only as long as its boot. */
const claimed = new Set<number>();

export interface PortClaim {
  port: number;
  serial: string;
  release(): void;
}

/** Claim a console port that no listed device, no other boot here and no other
 *  program uses. */
export async function claimEmulatorPort(
  listed: ReadonlySet<string>,
  portFree: (port: number) => Promise<boolean>,
): Promise<PortClaim> {
  for (let port = FIRST_PORT; port <= LAST_PORT; port += 2) {
    const serial = `emulator-${port}`;
    if (claimed.has(port) || listed.has(serial)) continue;
    // Claimed before the check, which another boot can run in the middle of.
    claimed.add(port);
    const release = (): void => void claimed.delete(port);
    try {
      if ((await portFree(port)) && (await portFree(port + 1))) return { port, serial, release };
    } catch (err) {
      release();
      throw err;
    }
    release();
  }
  throw new NativeDeviceError(
    "native-boot-failed",
    `no free emulator port between ${FIRST_PORT} and ${LAST_PORT + 1}. Shut an emulator down ` +
      "with `device_shutdown`, then boot again.",
  );
}

/** Whether a program can listen on `port` on this machine. */
export function localPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    // adb connects to these ports to look for emulators, and an open connection
    // would hold up the close.
    const probe = createServer((socket) => socket.destroy());
    probe.once("error", () => resolve(false));
    probe.listen({ port, host: "127.0.0.1", exclusive: true }, () =>
      probe.close(() => resolve(true)),
    );
  });
}
