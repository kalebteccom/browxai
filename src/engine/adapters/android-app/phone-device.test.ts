// Unit tests for `AndroidPhoneDevice` (RFC 0017 G2-G14, Install, Transport).

import { describe, expect, it, vi } from "vitest";
import type { NativeLogStream } from "../../native-types.js";
import { log } from "../../../util/logging.js";
import type { Aapt2Runner } from "./apk-package.js";
import { NativeDeviceError, type AndroidDeviceIO } from "./device.js";
import { AndroidDeviceRateLimiter, DEFAULT_ANDROID_DEVICE_LIMITS } from "./device-limits.js";
import { ALLOWED_PHONE_KEYCODES, AndroidPhoneDevice, sanitizePhoneIO } from "./phone-device.js";

const SERIAL = "192.168.1.42:5555";
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const VALID_XML =
  '<hierarchy rotation="0"><node text="OK" /></hierarchy>\nUI hierchary dumped to: /dev/tty\n';

interface FakePhoneOpts {
  foreground?: string | null;
  packages?: string[];
  systemPackages?: string[];
  sdk?: number;
  aapt2?: Aapt2Runner;
  apps?: string[];
  schemes?: string[];
  limits?: Partial<typeof DEFAULT_ANDROID_DEVICE_LIMITS>;
  onText?: (args: readonly string[], callIndex: number) => string | Promise<string> | undefined;
  onBinary?: (args: readonly string[], callIndex: number) => Buffer | Promise<Buffer> | undefined;
  onSpawnStream?: (args: readonly string[], scopeKey: string) => NativeLogStream;
}

function makePhone(opts: FakePhoneOpts = {}) {
  const calls: string[][] = [];
  const sleeps: number[] = [];
  let textCount = 0;
  let binaryCount = 0;
  let fg = opts.foreground !== undefined ? opts.foreground : "com.acme.app/.MainActivity";

  const io: AndroidDeviceIO = {
    text: async (args) => {
      calls.push([...args]);
      const idx = textCount++;
      const custom = await opts.onText?.(args, idx);
      if (custom !== undefined) return custom;
      if (args.includes("dumpsys") && args.includes("window")) {
        return fg ? `  mCurrentFocus=Window{123 u0 ${fg}}\n` : "  mCurrentFocus=null\n";
      }
      if (args.includes("getprop") && args.includes("'ro.build.version.sdk'")) {
        return `${opts.sdk ?? 34}\n`;
      }
      if (args.includes("pm") && args.includes("list") && args.includes("packages")) {
        const rest = args[0] === "-s" ? args.slice(2) : args;
        const list = rest.includes("-s")
          ? (opts.systemPackages ?? ["com.android.settings", "com.vendor.sys"])
          : [
              ...(opts.packages ?? ["com.acme.app", "com.other.app"]),
              ...(opts.systemPackages ?? ["com.android.settings"]),
            ];
        return list.map((p) => `package:${p}`).join("\n") + "\n";
      }
      if (args.includes("resolve-activity")) {
        const pkg = args[args.length - 1]!.replaceAll("'", "");
        return `priority=0\n${pkg}/.MainActivity\n`;
      }
      if (args.includes("install")) return "Success\n";
      if (args.includes("am") && args.includes("start")) return "Starting: Intent\n";
      return "";
    },
    binary: async (args) => {
      calls.push([...args]);
      const idx = binaryCount++;
      const custom = await opts.onBinary?.(args, idx);
      if (custom !== undefined) return custom;
      if (args.includes("uiautomator")) return Buffer.from(VALID_XML, "utf8");
      if (args.includes("screencap")) return PNG_MAGIC;
      return Buffer.alloc(0);
    },
    ...(opts.onSpawnStream
      ? {
          spawnStream: (args, scopeKey) => {
            calls.push([...args]);
            return opts.onSpawnStream!(args, scopeKey);
          },
        }
      : {}),
  };

  const limits = new AndroidDeviceRateLimiter({
    ...DEFAULT_ANDROID_DEVICE_LIMITS,
    ...opts.limits,
  });

  const phone = new AndroidPhoneDevice({
    serial: SERIAL,
    io,
    apps: opts.apps ?? ["com.acme.app"],
    appId: "com.acme.app",
    schemes: opts.schemes ?? [],
    limits,
    aapt2: opts.aapt2 ?? (async () => "com.acme.app\n"),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });

  return {
    phone,
    calls,
    sleeps,
    setForeground: (next: string | null) => {
      fg = next;
    },
  };
}

async function expectErrorCode(p: Promise<unknown>, code: string): Promise<NativeDeviceError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(NativeDeviceError);
    expect((err as NativeDeviceError).code).toBe(code);
    return err as NativeDeviceError;
  }
  throw new Error(`expected NativeDeviceError(${code})`);
}

describe("AndroidPhoneDevice G5 foreground fence", () => {
  it.each([
    ["off-list app", "com.bank.app/.Home"],
    ["null focus (keyguard/transition)", null],
  ] as const)(
    "blocks all inputs, dumpHierarchy, and screenshot when foreground is %s",
    async (_label, fg) => {
      const { phone, calls } = makePhone({ foreground: fg });
      await expectErrorCode(phone.tap(10, 20), "android-device-foreground-not-allowed");
      await expectErrorCode(
        phone.swipe({ x: 1, y: 2 }, { x: 3, y: 4 }, 100),
        "android-device-foreground-not-allowed",
      );
      await expectErrorCode(
        phone.motionEvent("DOWN", 10, 20),
        "android-device-foreground-not-allowed",
      );
      await expectErrorCode(phone.typeText("hello"), "android-device-foreground-not-allowed");
      await expectErrorCode(
        phone.keyEvent("KEYCODE_BACK"),
        "android-device-foreground-not-allowed",
      );
      await expectErrorCode(phone.dumpHierarchy(), "android-device-foreground-not-allowed");
      await expectErrorCode(phone.screenshot(), "android-device-foreground-not-allowed");

      // Only dumpsys window calls ran; zero input/dump/screencap calls reached adb.
      expect(calls.every((argv) => argv.includes("dumpsys") && argv.includes("window"))).toBe(true);
    },
  );

  it("stops typing several lines when another app comes to the front", async () => {
    const rig = makePhone({
      onText: (args) => {
        if (args.includes("input")) rig.setForeground("com.bank.app/.Home");
        return undefined;
      },
    });
    await expectErrorCode(
      rig.phone.typeText("first\nsecond"),
      "android-device-foreground-not-allowed",
    );
    expect(rig.calls.filter((argv) => argv.includes("input"))).toHaveLength(1);
  });

  it("allows inputs, dumpHierarchy, and screenshot when an allowlisted app is frontmost", async () => {
    const { phone } = makePhone({ foreground: "com.acme.app/.MainActivity" });
    await expect(phone.tap(10, 20)).resolves.toBeUndefined();
    await expect(phone.dumpHierarchy()).resolves.toContain("<hierarchy");
    await expect(phone.screenshot()).resolves.toEqual(PNG_MAGIC);
  });

  it.each([
    [
      "NotificationShade over allowlisted mFocusedApp",
      "  mCurrentFocus=Window{999 u0 NotificationShade}\n" +
        "  mFocusedApp=ActivityRecord{abc u0 com.acme.app/.MainActivity t1}\n",
    ],
    [
      "mCurrentFocus=null with allowlisted mFocusedApp",
      "  mCurrentFocus=null\n" +
        "  mFocusedApp=ActivityRecord{abc u0 com.acme.app/.MainActivity t1}\n",
    ],
  ] as const)(
    "fails closed (no mFocusedApp fallback) on %s for foreground, reads, and input",
    async (_label, dumpsysOut) => {
      const { phone, calls } = makePhone({
        onText: (args) =>
          args.includes("dumpsys") && args.includes("window") ? dumpsysOut : undefined,
      });
      await expect(phone.foreground()).resolves.toBeNull();
      await expectErrorCode(phone.tap(10, 20), "android-device-foreground-not-allowed");
      await expectErrorCode(phone.dumpHierarchy(), "android-device-foreground-not-allowed");
      await expectErrorCode(phone.screenshot(), "android-device-foreground-not-allowed");
      expect(calls.every((argv) => argv.includes("dumpsys") && argv.includes("window"))).toBe(true);
    },
  );
});

describe("AndroidPhoneDevice G8 keys", () => {
  it("allows every keycode in ALLOWED_PHONE_KEYCODES", async () => {
    const { phone } = makePhone({ limits: { input: 100, inputsPerSecond: 100 } });
    for (const code of ALLOWED_PHONE_KEYCODES) {
      await expect(phone.keyEvent(code)).resolves.toBeUndefined();
    }
  });

  it.each([
    ["session", { input: 4, inputsPerSecond: 100 }],
    ["per-second", { input: 100, inputsPerSecond: 4 }],
  ])("refuses a fill that does not fit the %s cap and spends nothing", async (_cap, limits) => {
    const { phone, calls } = makePhone({ limits });
    await phone.tap(1, 1);
    await phone.tap(1, 1);
    const sent = calls.length;
    expect(() => phone.assertInputCapacity(3)).toThrow(/^android-device-rate-limit:/);
    expect(calls).toHaveLength(sent);
    await expect(phone.tap(1, 1)).resolves.toBeUndefined();
  });

  it("sends a field clear as one input action", async () => {
    const { phone, calls } = makePhone({ limits: { input: 1 } });
    await phone.keyEvent(["KEYCODE_DEL", "KEYCODE_DEL", "KEYCODE_FORWARD_DEL"]);
    expect(calls.filter((argv) => argv.includes("keyevent"))).toHaveLength(1);
  });

  it("stops a long field clear when another app takes the foreground", async () => {
    let sent = 0;
    const { phone, setForeground } = makePhone({
      limits: { input: 1 },
      onText: (args) => {
        if (!args.includes("keyevent")) return undefined;
        sent += 1;
        setForeground("com.bank.app/.Home");
        return "";
      },
    });
    await expectErrorCode(
      phone.keyEvent(Array<string>(150).fill("KEYCODE_DEL")),
      "android-device-foreground-not-allowed",
    );
    expect(sent).toBe(1);
  });

  it("refuses a key list holding a disallowed key before any adb call", async () => {
    const { phone, calls } = makePhone();
    await expectErrorCode(
      phone.keyEvent(["KEYCODE_DEL", "KEYCODE_POWER"]),
      "android-device-key-refused",
    );
    expect(calls).toEqual([]);
  });

  it.each([
    "KEYCODE_POWER",
    "KEYCODE_SLEEP",
    "KEYCODE_WAKEUP",
    "KEYCODE_CALL",
    "KEYCODE_MENU",
    "KEYCODE_SEARCH",
    "KEYCODE_APP_SWITCH",
    "KEYCODE_SETTINGS",
  ])("refuses disallowed keycode %s with zero adb calls", async (code) => {
    const { phone, calls } = makePhone();
    await expectErrorCode(phone.keyEvent(code), "android-device-key-refused");
    expect(calls).toEqual([]);
  });

  it("refuses raw KEYCODE_* names even for otherwise allowed keycodes", async () => {
    const { phone, calls } = makePhone();
    await expectErrorCode(
      phone.keyEvent("KEYCODE_BACK", { raw: true }),
      "android-device-key-refused",
    );
    expect(calls).toEqual([]);
  });
});

describe("AndroidPhoneDevice G7 deep links", () => {
  it("refuses every deep link when scheme allowlist is empty", async () => {
    const { phone, calls } = makePhone({ schemes: [] });
    await expectErrorCode(phone.openDeepLink("myapp://home"), "android-device-scheme-not-allowed");
    expect(calls).toEqual([]);
  });

  it("pins am start with -p <currentAppId> for allowlisted schemes and logs only scheme", async () => {
    const infoSpy = vi.spyOn(log, "info").mockImplementation(() => undefined);
    try {
      const { phone, calls } = makePhone({
        apps: ["com.acme.app", "com.acme.second"],
        schemes: ["myapp"],
      });
      await phone.openDeepLink("myapp://item/42?token=secret");
      expect(calls).toContainEqual([
        "-s",
        SERIAL,
        "shell",
        "am",
        "start",
        "-p",
        "'com.acme.app'",
        "-a",
        "android.intent.action.VIEW",
        "-d",
        "'myapp://item/42?token=secret'",
      ]);
      expect(infoSpy).toHaveBeenCalledWith("android-device: opened deep link", { scheme: "myapp" });

      // Launching another allowlisted app updates the -p pin.
      await phone.launchApp("com.acme.second");
      await phone.openDeepLink("myapp://second");
      const lastStart = calls.filter((c) => c.includes("android.intent.action.VIEW")).pop();
      expect(lastStart).toBeDefined();
      expect(lastStart).toContain("'com.acme.second'");
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("never updates the -p deep-link pin to a single-use confirmed unlisted or system app", async () => {
    const { phone, calls } = makePhone({
      apps: ["com.acme.app", "com.android.settings"],
      schemes: ["myapp"],
    });

    phone.admitOnce("launch", "com.other.app");
    await phone.launchApp("com.other.app");
    await phone.openDeepLink("myapp://after-unlisted");
    const afterUnlisted = calls.filter((c) => c.includes("android.intent.action.VIEW")).pop();
    expect(afterUnlisted).toBeDefined();
    expect(afterUnlisted).toContain("'com.acme.app'");
    expect(afterUnlisted!.join(" ")).not.toContain("com.other.app");

    phone.admitOnce("launch", "com.android.settings");
    await phone.launchApp("com.android.settings");
    await phone.openDeepLink("myapp://after-system");
    const afterSystem = calls.filter((c) => c.includes("android.intent.action.VIEW")).pop();
    expect(afterSystem).toBeDefined();
    expect(afterSystem).toContain("'com.acme.app'");
    expect(afterSystem!.join(" ")).not.toContain("com.android.settings");
  });
});

describe("AndroidPhoneDevice G2, G3, G4, G12, Install, and G14", () => {
  it("filters packages() strictly to BROWX_ANDROID_DEVICE_APPS", async () => {
    const { phone } = makePhone({
      apps: ["com.acme.app"],
      packages: ["com.acme.app", "com.private.bank", "com.chat.msg"],
    });
    expect(await phone.packages(true)).toEqual(["com.acme.app"]);
    expect(await phone.packages(false)).toEqual(["com.acme.app"]);
  });

  it("refuses uninstall and clearApp with zero adb calls even for allowlisted apps", async () => {
    const { phone, calls } = makePhone({ apps: ["com.acme.app"] });
    await expectErrorCode(phone.uninstall("com.acme.app"), "android-device-uninstall-refused");
    await expectErrorCode(phone.clearApp("com.acme.app"), "android-device-reset-refused");
    expect(calls).toEqual([]);
  });

  it("inspects APK via aapt2 before install, refuses unreadable APKs, and never passes -g/-d/-t", async () => {
    const { phone: badPhone, calls: badCalls } = makePhone({
      aapt2: async () => {
        throw new Error("aapt2 missing");
      },
    });
    await expectErrorCode(
      badPhone.install("/ws/app.apk", false),
      "android-device-install-unverifiable",
    );
    expect(badCalls).toEqual([]);

    const { phone, calls } = makePhone({ aapt2: async () => "com.acme.app\n" });
    await phone.install("/ws/app.apk", true);
    const installCall = calls.find((c) => c.includes("install"))!;
    expect(installCall).toEqual(["-s", SERIAL, "install", "-r", "/ws/app.apk"]);
    expect(installCall).not.toContain("-g");
    expect(installCall).not.toContain("-d");
    expect(installCall).not.toContain("-t");
  });

  it("enforces single-use admitOnce and forget for confirm verdicts", async () => {
    const { phone } = makePhone({ apps: ["com.acme.app"] });
    expect(await phone.check("launch", "com.other.app")).toMatchObject({
      kind: "confirm",
      appId: "com.other.app",
    });

    // Without admitOnce, direct launchApp refuses.
    await expectErrorCode(phone.launchApp("com.other.app"), "android-device-app-not-allowed");

    // admitOnce admits one call only.
    phone.admitOnce("launch", "com.other.app");
    await expect(phone.launchApp("com.other.app")).resolves.toBe("com.other.app/.MainActivity");
    await expectErrorCode(phone.launchApp("com.other.app"), "android-device-app-not-allowed");

    // forget revokes an unspent approval.
    phone.admitOnce("launch", "com.other.app");
    phone.forget("launch", "com.other.app");
    await expectErrorCode(phone.launchApp("com.other.app"), "android-device-app-not-allowed");
  });

  it("refuses unlisted system apps (from pm -s or prefix) on check and launch", async () => {
    const { phone } = makePhone({ apps: ["com.acme.app"], systemPackages: ["com.vendor.sys"] });
    expect(await phone.check("launch", "com.vendor.sys")).toMatchObject({ kind: "refuse" });
    await expectErrorCode(phone.launchApp("com.vendor.sys"), "android-device-system-app");
    await expectErrorCode(phone.launchApp("com.android.settings"), "android-device-system-app");
  });

  it("G14 terminateOnClose force-stops allowlisted app only and swallows errors", async () => {
    const { phone, calls } = makePhone({ apps: ["com.acme.app"] });
    await phone.terminateOnClose("com.other.app");
    expect(calls).toEqual([]);
    await phone.terminateOnClose("com.acme.app");
    expect(calls).toContainEqual(["-s", SERIAL, "shell", "am", "force-stop", "'com.acme.app'"]);
  });
});

describe("AndroidPhoneDevice transport masking, read retry, and input no-retry", () => {
  it("retries reads once after 1000ms on adb-failed and succeeds on retry", async () => {
    let dumpAttempts = 0;
    const { phone, sleeps } = makePhone({
      onBinary: (args) => {
        if (args.includes("uiautomator")) {
          dumpAttempts += 1;
          if (dumpAttempts === 1) {
            throw new NativeDeviceError(
              "adb-failed",
              `\`adb -s ${SERIAL} exec-out uiautomator\` failed: error: device '${SERIAL}' offline\nsecond line`,
            );
          }
          return Buffer.from(VALID_XML, "utf8");
        }
        return undefined;
      },
    });
    await expect(phone.dumpHierarchy()).resolves.toContain("<hierarchy");
    expect(dumpAttempts).toBe(2);
    expect(sleeps).toEqual([1_000]);
  });

  it("never retries input on adb-failed, reports android-device-input-unconfirmed, and masks serial/host:port", async () => {
    let tapAttempts = 0;
    const { phone, sleeps } = makePhone({
      onText: (args) => {
        if (args.includes("tap")) {
          tapAttempts += 1;
          throw new NativeDeviceError(
            "adb-failed",
            `\`adb -s ${SERIAL} shell input tap 1 2\` failed: error: closed ${SERIAL}\ndebug tail`,
          );
        }
        return undefined;
      },
    });
    const err = await expectErrorCode(phone.tap(1, 2), "android-device-input-unconfirmed");
    expect(tapAttempts).toBe(1);
    expect(sleeps).toEqual([]);
    expect(err.message).not.toContain(SERIAL);
    expect(err.message).not.toContain("shell input tap");
    expect(err.message).not.toContain("debug tail");
  });

  it("charges input rate limit before running the foreground fence", async () => {
    const { phone, calls } = makePhone({
      foreground: "com.bank.app/.Home",
      limits: { input: 0 },
    });
    await expectErrorCode(phone.tap(5, 5), "android-device-rate-limit");
    expect(calls).toEqual([]);
  });

  it("does not burn input quota when the foreground fence refuses an input", async () => {
    const { phone, setForeground } = makePhone({
      foreground: "com.bank.app/.Home",
      limits: { input: 1, inputsPerSecond: 1 },
    });
    await expectErrorCode(phone.tap(5, 5), "android-device-foreground-not-allowed");
    await expectErrorCode(phone.tap(5, 5), "android-device-foreground-not-allowed");

    // Once the allowlisted app returns, the single input unit is still available.
    setForeground("com.acme.app/.MainActivity");
    await expect(phone.tap(5, 5)).resolves.toBeUndefined();
    await expectErrorCode(phone.tap(5, 5), "android-device-rate-limit");
  });

  it("enforces allowlist, foreground fence, and PID-only scoping on pidOf and openLogcat", async () => {
    let streamErrHandler: ((err: Error) => void) | null = null;
    const { phone, calls, setForeground } = makePhone({
      apps: ["com.acme.app"],
      onText: (args) => {
        if (args.includes("pidof")) return "4242\n";
        return undefined;
      },
      onSpawnStream: (_args, scopeKey) => ({
        scopeKey,
        onLine: () => undefined,
        onClose: () => undefined,
        onError: (l) => {
          streamErrHandler = l;
        },
        stop: () => undefined,
      }),
    });

    // Off-list package refuses before any adb call.
    await expectErrorCode(phone.pidOf("com.other.app"), "android-device-logcat-unscoped");
    expect(calls).toEqual([]);

    // Unscoped or non-positive PID refuses before any adb call.
    await expectErrorCode(phone.openLogcat(), "android-device-logcat-unscoped");
    await expectErrorCode(phone.openLogcat(0), "android-device-logcat-unscoped");
    expect(calls).toEqual([]);

    // Off-list foreground refuses both pidOf and openLogcat with G5.
    setForeground("com.bank.private/.Vault");
    await expectErrorCode(phone.pidOf("com.acme.app"), "android-device-foreground-not-allowed");
    await expectErrorCode(phone.openLogcat(4242), "android-device-foreground-not-allowed");

    // Allowlisted app in front succeeds with --pid=4242 and masks serial in stream errors.
    setForeground("com.acme.app/.MainActivity");
    expect(await phone.pidOf("com.acme.app")).toBe(4242);
    const stream = await phone.openLogcat(4242);
    const logcatCall = calls.find((c) => c.includes("logcat"));
    expect(logcatCall).toEqual(["-s", SERIAL, "logcat", "-v", "threadtime", "--pid=4242"]);

    const seenErrors: Error[] = [];
    stream.onError((e) => seenErrors.push(e));
    streamErrHandler!(new Error(`adb -s ${SERIAL} failed on ${SERIAL}\nsecond line`));
    expect(seenErrors).toHaveLength(1);
    expect(seenErrors[0]!.message).not.toContain(SERIAL);
    expect(seenErrors[0]!.message).not.toContain("second line");
  });

  it("always wraps spawnStream in sanitizePhoneIO even when inner IO omits it, masking serial on stream error", () => {
    let fireError: ((err: Error) => void) | null = null;
    const wrapped = sanitizePhoneIO(
      {
        text: async () => "",
        binary: async () => Buffer.alloc(0),
      },
      SERIAL,
      (_args, scopeKey) => ({
        scopeKey,
        onLine: () => undefined,
        onClose: () => undefined,
        onError: (l) => {
          fireError = l;
        },
        stop: () => undefined,
      }),
    );
    expect(typeof wrapped.spawnStream).toBe("function");
    const stream = wrapped.spawnStream!(["-s", SERIAL, "logcat", "--pid=42"], "pid:42");
    const seen: Error[] = [];
    stream.onError((e) => seen.push(e));
    fireError!(new Error(`adb -s ${SERIAL} failed on 192.168.1.42:5555\nsecond detail line`));
    expect(seen).toHaveLength(1);
    expect(seen[0]!.message).not.toContain(SERIAL);
    expect(seen[0]!.message).not.toContain("192.168.1.42");
    expect(seen[0]!.message).not.toContain("second detail line");
    stream.stop();
  });

  it("guards startScreenRecord, pullVideoFile, and removeRemoteVideoFile with G5 fence, path confinement, and serial masking", async () => {
    const { phone, calls, setForeground } = makePhone({
      apps: ["com.acme.app"],
      onText: (args) => {
        if (args.includes("pull") || args.includes("rm")) return "ok\n";
        return undefined;
      },
    });

    // Rejects any path outside /data/local/tmp/browx-rec-*.mp4 before touching adb.
    await expectErrorCode(
      phone.startScreenRecord("/sdcard/private.mp4"),
      "android-device-video-path-refused",
    );
    await expectErrorCode(
      phone.pullVideoFile("/data/data/com.bank/db.sqlite", "/ws/out.mp4"),
      "android-device-video-path-refused",
    );
    await expectErrorCode(
      phone.removeRemoteVideoFile("/sdcard/DCIM/photo.jpg"),
      "android-device-video-path-refused",
    );
    expect(calls).toEqual([]);

    // Enforces strict G5 foreground fence on startScreenRecord and checkForegroundAllowed.
    setForeground("com.bank.private/.Vault");
    await expectErrorCode(
      phone.startScreenRecord("/data/local/tmp/browx-rec-abc-000.mp4"),
      "android-device-foreground-not-allowed",
    );
    const disallowed = await phone.checkForegroundAllowed();
    expect(disallowed.allowed).toBe(false);
    if (!disallowed.allowed) {
      expect(disallowed.code).toBe("android-device-foreground-not-allowed");
      expect(disallowed.reason).not.toContain(SERIAL);
    }

    // Locked / null focus also fails closed.
    setForeground(null);
    const locked = await phone.checkForegroundAllowed();
    expect(locked.allowed).toBe(false);

    // Allowlisted foreground passes and pull/rm work on managed temp paths.
    setForeground("com.acme.app/.MainActivity");
    expect(await phone.checkForegroundAllowed()).toEqual({ allowed: true });
    await phone.pullVideoFile("/data/local/tmp/browx-rec-abc-000.mp4", "/ws/out.mp4");
    await phone.removeRemoteVideoFile("/data/local/tmp/browx-rec-abc-000.mp4");
    expect(calls).toContainEqual([
      "-s",
      SERIAL,
      "pull",
      "/data/local/tmp/browx-rec-abc-000.mp4",
      "/ws/out.mp4",
    ]);
    expect(calls).toContainEqual([
      "-s",
      SERIAL,
      "shell",
      "rm",
      "-f",
      "'/data/local/tmp/browx-rec-abc-000.mp4'",
    ]);
  });

  it("masks serial and host:port in spawnVideo stderr via sanitizePhoneIO", async () => {
    const exit = {
      code: 1,
      signal: null,
      stderr: `error: device ${SERIAL} at 192.168.1.9:5555 offline`,
    };
    const wrapped = sanitizePhoneIO(
      {
        text: async () => "",
        binary: async () => Buffer.alloc(0),
        spawnVideo: () => ({
          done: true,
          exited: Promise.resolve(exit),
          stop: () => Promise.resolve(exit),
        }),
      },
      SERIAL,
    );
    const proc = wrapped.spawnVideo!([
      "-s",
      SERIAL,
      "shell",
      "screenrecord",
      "/data/local/tmp/browx-rec-1.mp4",
    ]);
    const res = await proc.stop();
    expect(res.stderr).not.toContain(SERIAL);
    expect(res.stderr).not.toContain("192.168.1.9");
  });
});
