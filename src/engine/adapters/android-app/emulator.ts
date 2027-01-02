// Device and emulator lifecycle for the `android-app` engine — enumerate, boot,
// wait for readiness, shut down.
//
// THIS IS NOT ON `open_session`. RFC 0008 §2 put the device and the app on the
// session options; building it showed that to be the wrong shape, and the tools
// here are the correction. An emulator takes 30-90 seconds to cold-boot, an
// agent needs to SEE which devices exist before choosing one, and installing an
// APK is an operation with its own failure modes that an agent has to be able to
// retry. Folding all of that into session creation would make `open_session`
// either a 90-second call that can fail six ways, or a call that silently picks
// a device. So lifecycle is tools, and `open_session` leases a device that is
// already up.
//
// The seams are injected for the same reason `AndroidCdpAdapter`'s are: the argv
// construction, the boot-readiness polling and the AVD parsing are unit-tested
// with no SDK installed.

import { spawn } from "node:child_process";
import { win32 } from "node:path";
import { getEnvValue } from "../../../util/win32-fs.js";
import { hostToolCommand } from "../../../util/host-tool.js";
// `devicesArgs` / `parseDevices` are the shipped Android engine's, reused
// verbatim: `adb devices` is one command with one output format whichever engine
// asks, and a second parser for it would be a second thing to keep right.
import { devicesArgs, parseDevices, type AdbDevice } from "../adb.js";
import {
  emulatorKillArgs,
  isEmulatorSerial,
  parseAvds,
  type AndroidDeviceInfo,
} from "./adb-commands.js";
import { AndroidDevice, NativeDeviceError, type AndroidDeviceIO } from "./device.js";
import { androidDeviceAllowlistFrom } from "./device-config.js";
import { partitionAndroidDevices } from "./device-discovery.js";
import { claimEmulatorPort, localPortFree } from "./emulator-ports.js";

/** Result of listing Android devices: emulators with probed properties, plus a
 *  count of non-emulator devices that are neither listed nor probed. */
export interface AndroidDeviceListing {
  devices: AndroidDeviceInfo[];
  androidDevicesNotAllowed: number;
}

/** A started emulator process. */
export interface EmulatorProcess {
  /** How the process failed, e.g. `exit code 1`. Undefined while it runs, and after
   *  a clean exit, which a wrapper script makes once the emulator is up. */
  failure(): string | undefined;
}

type StartEmulator = (args: readonly string[]) => Promise<EmulatorProcess>;

/** The injected lifecycle seams. */
export interface AndroidEmulatorDeps {
  /** The adb transport every device read goes through. */
  io?: AndroidDeviceIO;
  /** Run the `emulator` binary and resolve its stdout — used only for
   *  `-list-avds`, which returns promptly. Booting does NOT go through here,
   *  because a booting emulator never exits. */
  runEmulator?: (args: readonly string[]) => Promise<string>;
  /** Start an emulator process detached and return immediately. */
  startEmulator?: StartEmulator;
  /** Whether a local port is free for a new emulator. */
  portFree?: (port: number) => Promise<boolean>;
  /** Injected so the readiness poll is testable without real time. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** How long to wait for a cold boot before giving up. A cold boot of a modern
 *  system image on a warm host is 30-60s; 5 minutes is generous enough that a
 *  timeout means something is actually wrong. */
const BOOT_TIMEOUT_MS = 300_000;
const BOOT_POLL_MS = 2_000;

/** The emulator binary's name. Resolved from PATH, and `$ANDROID_HOME/emulator`
 *  is checked because the SDK does not put it on PATH by default — which is the
 *  single most common reason this refuses on a machine that does have an SDK. */
export function emulatorCandidates(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform === "win32") {
    const roots = [
      getEnvValue(env, "ANDROID_HOME", "win32"),
      getEnvValue(env, "ANDROID_SDK_ROOT", "win32"),
    ].filter((r): r is string => Boolean(r));
    return ["emulator.exe", ...roots.map((r) => win32.join(r, "emulator", "emulator.exe"))];
  }
  const roots = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT].filter((r): r is string => Boolean(r));
  return ["emulator", ...roots.map((r) => `${r}/emulator/emulator`)];
}

export class AndroidEmulatorAdapter {
  private readonly io: AndroidDeviceIO;
  private readonly runEmulator: (args: readonly string[]) => Promise<string>;
  private readonly startEmulator: StartEmulator;
  private readonly portFree: (port: number) => Promise<boolean>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(deps: AndroidEmulatorDeps = {}) {
    this.io = deps.io ?? lazyDefaultIO();
    this.runEmulator = deps.runEmulator ?? defaultRunEmulator;
    this.startEmulator = deps.startEmulator ?? startEmulatorDetached;
    this.portFree = deps.portFree ?? localPortFree;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = deps.now ?? (() => Date.now());
  }

  /** Raw `adb devices` rows without probing any device. */
  async rawDevices(): Promise<AdbDevice[]> {
    return parseDevices(await this.io.text(devicesArgs()));
  }

  /** Every attached Android emulator (`emulator-<port>`) and every physical
   *  device listed on `BROWX_ANDROID_DEVICE_ALLOWLIST`, with model and API
   *  level, plus a count of non-allowlisted physical devices without probing
   *  them. No `getprop` runs against a device off the allowlist. */
  async listDevices(env: NodeJS.ProcessEnv = process.env): Promise<AndroidDeviceListing> {
    const rows = await this.rawDevices();
    const { emulators, allowedPhysical, notAllowedCount } = partitionAndroidDevices(
      rows,
      androidDeviceAllowlistFrom(env),
    );
    const visible = [...emulators, ...allowedPhysical];
    const devices = await Promise.all(visible.map((row) => this.describe(row.serial, row.state)));
    return { devices, androidDevicesNotAllowed: notAllowedCount };
  }

  /** Every attached Android emulator (and allowlisted physical device when
   *  present), with model and API level. Non-allowlisted devices are excluded
   *  without probing them. */
  async devices(env: NodeJS.ProcessEnv = process.env): Promise<AndroidDeviceInfo[]> {
    return (await this.listDevices(env)).devices;
  }

  private async describe(serial: string, state: string): Promise<AndroidDeviceInfo> {
    const info: AndroidDeviceInfo = { serial, state, emulator: isEmulatorSerial(serial) };
    if (state !== "device") return info;
    const device = new AndroidDevice(serial, this.io);
    const [model, release, sdk] = await Promise.all([
      device.prop("ro.product.model").catch(() => ""),
      device.prop("ro.build.version.release").catch(() => ""),
      device.sdkLevel().catch(() => 0),
    ]);
    return {
      ...info,
      ...(model ? { model } : {}),
      ...(release ? { release } : {}),
      ...(sdk ? { sdk } : {}),
    };
  }

  /** The AVDs the operator has defined. browxai never creates one: an AVD picks a
   *  system image, a device profile and a disk allocation, all of which are the
   *  operator's call, and the SDK is operator-supplied by the same rule that
   *  keeps Xcode out of the bundle. */
  async avds(): Promise<string[]> {
    return parseAvds(await this.runEmulator(["-list-avds"]));
  }

  /** Boot an AVD and wait until it is usable.
   *
   *  "Usable" is `sys.boot_completed` AND a successful package-manager call, not
   *  just an adb connection: `adb wait-for-device` returns as soon as adbd is up,
   *  which is a minute before the launcher exists, and a session opened at that
   *  point dumps an empty hierarchy and looks like a broken app.
   *
   *  Each boot claims its own port and waits for the serial that goes with it, so
   *  boots that run at once never return each other's device. */
  async boot(avd: string, opts: { headless?: boolean } = {}): Promise<AndroidDeviceInfo> {
    const known = await this.avds();
    if (!known.includes(avd)) {
      throw new NativeDeviceError(
        "native-avd-not-found",
        `no AVD named "${avd}". Defined AVDs: ${known.length ? known.join(", ") : "(none)"}. ` +
          "Create one in Android Studio's Device Manager. browxai never creates an AVD, because " +
          "the system image, device profile and disk allocation are the operator's choice.",
      );
    }
    const listed = new Set((await this.rawDevices()).map((d) => d.serial));
    const claim = await claimEmulatorPort(listed, this.portFree);
    try {
      const started = await this.startEmulator([
        "-avd",
        avd,
        "-port",
        String(claim.port),
        ...(opts.headless === false ? [] : ["-no-window"]),
        "-no-audio",
        // Never write a snapshot back: a session that installs an app and grants
        // permissions would otherwise persist that into the operator's AVD.
        "-no-snapshot-save",
      ]);
      return await this.waitForDevice(claim.serial, avd, started);
    } finally {
      claim.release();
    }
  }

  private async waitForDevice(
    serial: string,
    avd: string,
    started: EmulatorProcess,
  ): Promise<AndroidDeviceInfo> {
    const deadline = this.now() + BOOT_TIMEOUT_MS;
    while (this.now() < deadline) {
      await this.sleep(BOOT_POLL_MS);
      // First, because a process that failed does not own what is at its port.
      const failure = started.failure();
      if (failure) {
        throw new NativeDeviceError(
          "native-boot-failed",
          `the emulator for "${avd}" stopped before it finished booting (${failure}). Run ` +
            `\`emulator -avd ${avd}\` by hand to see what it reports. An AVD that is already ` +
            "running and a missing KVM or HAXM accelerator are the usual causes.",
        );
      }
      const rows = await this.rawDevices().catch(() => []);
      const up = rows.some((d) => d.serial === serial && d.state === "device");
      if (up && (await this.isBooted(serial))) return this.describe(serial, "device");
    }
    throw new NativeDeviceError(
      "native-boot-timeout",
      `"${avd}" did not finish booting within ${BOOT_TIMEOUT_MS / 1000}s. Check the emulator ` +
        "window or run `emulator -avd " +
        avd +
        "` by hand to see what it reports. A missing KVM or HAXM accelerator is the usual cause.",
    );
  }

  /** `sys.boot_completed` plus a package-manager round trip. The second half is
   *  what separates "adbd answered" from "the system is up". */
  private async isBooted(serial: string): Promise<boolean> {
    const device = new AndroidDevice(serial, this.io);
    if ((await device.prop("sys.boot_completed").catch(() => "")) !== "1") return false;
    return device
      .packages(false)
      .then((p) => p.length > 0)
      .catch(() => false);
  }

  /** Shut an emulator down. A PHYSICAL device refuses: browxai does not power off
   *  the operator's phone, and `emu kill` has no meaning there anyway. */
  async shutdown(serial: string): Promise<void> {
    if (!isEmulatorSerial(serial)) {
      throw new NativeDeviceError(
        "native-shutdown-refused",
        `"${serial}" is not an emulator. browxai shuts down emulators it can identify by serial ` +
          "and never powers off a physical device. Disconnect it, or stop it from the device " +
          "itself.",
      );
    }
    await this.io.text(emulatorKillArgs(serial));
  }
}

/** Built lazily so importing this module does not resolve `adb` on PATH. */
function lazyDefaultIO(): AndroidDeviceIO {
  let real: AndroidDeviceIO | undefined;
  const get = async (): Promise<AndroidDeviceIO> => {
    real ??= (await import("./device.js")).defaultDeviceIO();
    return real;
  };
  return {
    text: async (args, timeoutMs) => (await get()).text(args, timeoutMs),
    binary: async (args, timeoutMs) => (await get()).binary(args, timeoutMs),
  };
}

const defaultRunEmulator = async (args: readonly string[]): Promise<string> => {
  const { execFile } = await import("node:child_process");
  for (const bin of emulatorCandidates(process.env)) {
    const out = await new Promise<string | null>((resolve) => {
      execFile(
        hostToolCommand(bin),
        [...args],
        {
          timeout: 30_000,
          ...(process.platform === "win32" ? { windowsHide: true } : {}),
        },
        (err, stdout) =>
          resolve(err && (err as NodeJS.ErrnoException).code === "ENOENT" ? null : stdout),
      );
    });
    if (out !== null) return out;
  }
  throw new NativeDeviceError(
    "emulator-missing",
    "the Android `emulator` binary was not found. It ships with the SDK but is not on PATH by " +
      "default. Add `$ANDROID_HOME/emulator` to PATH, or set ANDROID_HOME.",
  );
};

/** Start the emulator detached. It never exits while running, so it is spawned
 *  with its stdio discarded and unref'd — the server must not hold a handle that
 *  keeps Node alive after the session closes. A missing binary arrives as an
 *  `error` event, so each candidate is awaited until it spawns or fails. */
export async function startEmulatorDetached(
  args: readonly string[],
  spawnFn: typeof spawn = spawn,
  env: NodeJS.ProcessEnv = process.env,
): Promise<EmulatorProcess> {
  for (const bin of emulatorCandidates(env)) {
    let failure: string | undefined;
    const started = await new Promise<boolean>((resolve) => {
      try {
        const child = spawnFn(hostToolCommand(bin), [...args], {
          detached: true,
          stdio: "ignore",
          ...(process.platform === "win32" ? { windowsHide: true } : {}),
        });
        child.on("error", () => resolve(false));
        child.once("exit", (code, signal) => {
          if (code !== 0) failure = code === null ? `signal ${signal}` : `exit code ${code}`;
        });
        child.once("spawn", () => {
          child.unref();
          resolve(true);
        });
      } catch {
        resolve(false);
      }
    });
    if (started) return { failure: () => failure };
  }
  throw new NativeDeviceError(
    "emulator-missing",
    "the Android `emulator` binary was not found on PATH or under $ANDROID_HOME/emulator.",
  );
}
