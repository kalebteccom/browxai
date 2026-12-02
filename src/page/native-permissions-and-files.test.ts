import { describe, it, expect, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NativeSessionHandle } from "../engine/native-types.js";
import {
  isManagedAndroidScratchDirPath,
  isManagedAndroidScratchFilePath,
  parseRemoteStat,
  pmGrantArgs,
  pmRevokeArgs,
  removeScratchArgs,
  runAsCopyInArgs,
} from "../engine/adapters/android-app/adb-file-perm-commands.js";
import { AndroidDevice, type AndroidDeviceIO } from "../engine/adapters/android-app/device.js";
import { AndroidDeviceRateLimiter } from "../engine/adapters/android-app/device-limits.js";
import { AndroidPhoneDevice } from "../engine/adapters/android-app/phone-device.js";
import { addMediaArgs, getAppContainerArgs, privacyArgs } from "../engine/adapters/ios/simctl.js";
import {
  buildAndroidFileTransferSource,
  buildIosDeviceRefusedFileTransferSource,
  buildIosSimulatorFileTransferSource,
  type AndroidFileDevice,
} from "../session/native-files-wiring.js";
import {
  buildAndroidPermissionSource,
  buildIosDeviceRefusedPermissionSource,
  buildIosSimulatorPermissionSource,
} from "../session/native-permissions-wiring.js";
import {
  resolveNativePullDestPath,
  resolveNativePushSourcePath,
  resolveSimulatorContainerFile,
  sanitizeNativePushName,
  sanitizeNativeRemoteRelativePath,
  verifyPulledLocalFile,
} from "./native-file-paths.js";
import {
  androidPermissionsFor,
  extraCapabilitiesForNativePermissions,
  iosServicesFor,
  resolveNativePermissions,
} from "./native-permissions-policy.js";

function makeHandle(overrides: Partial<NativeSessionHandle> = {}): NativeSessionHandle {
  return {
    engine: "android-app",
    platform: "android",
    deviceId: "emulator-5554",
    app: { appId: "com.acme.app" },
    lifecycle: {} as NativeSessionHandle["lifecycle"],
    close: async () => undefined,
    ...overrides,
  };
}

describe("native runtime permissions policy and platform mappings", () => {
  it("maps browser-equivalent permissions under action and gates media/storage under file-io", () => {
    const basic = resolveNativePermissions(["camera", "microphone", "location", "notifications"]);
    expect(basic.map((s) => s.canonical)).toEqual([
      "camera",
      "microphone",
      "geolocation",
      "notifications",
    ]);
    expect(extraCapabilitiesForNativePermissions(basic)).toEqual([]);
    expect(androidPermissionsFor(basic)).toEqual([
      "android.permission.CAMERA",
      "android.permission.RECORD_AUDIO",
      "android.permission.ACCESS_FINE_LOCATION",
      "android.permission.ACCESS_COARSE_LOCATION",
      "android.permission.POST_NOTIFICATIONS",
    ]);

    const media = resolveNativePermissions(["media", "storage"]);
    expect(extraCapabilitiesForNativePermissions(media)).toEqual(["file-io"]);
    expect(iosServicesFor(media)).toEqual(["photos"]);

    const iosBasic = resolveNativePermissions(["geolocation", "microphone"]);
    expect(iosServicesFor(iosBasic)).toEqual(["location", "microphone"]);

    // iOS simctl privacy has no camera or notifications service.
    expect(() => iosServicesFor(resolveNativePermissions(["camera"]))).toThrow(
      /ios-simulator-permission-unsupported/,
    );
    expect(() => iosServicesFor(resolveNativePermissions(["notifications"]))).toThrow(
      /ios-simulator-permission-unsupported/,
    );
  });

  it("refuses personal data stores and arbitrary/privileged permissions before touching any device", () => {
    for (const denied of [
      "contacts",
      "calendar",
      "reminders",
      "phone",
      "sms",
      "android.permission.READ_CONTACTS",
      "android.permission.READ_SMS",
      "android.permission.READ_PHONE_STATE",
    ]) {
      expect(() => resolveNativePermissions([denied])).toThrow(
        /native-permission-personal-data-refused/,
      );
    }

    for (const invalid of [
      "",
      "all",
      "android.permission.SYSTEM_ALERT_WINDOW",
      "android.permission.WRITE_SETTINGS",
      "camera; rm -rf /",
    ]) {
      expect(() => resolveNativePermissions([invalid])).toThrow(/native-permission-not-allowed/);
    }
  });

  it("builds safe argv for Android pm and iOS simctl privacy and refuses grant all or missing bundleId", () => {
    expect(pmGrantArgs("com.acme.app", "android.permission.CAMERA", "emulator-5554")).toEqual([
      "-s",
      "emulator-5554",
      "shell",
      "pm",
      "grant",
      "'com.acme.app'",
      "'android.permission.CAMERA'",
    ]);
    expect(
      pmRevokeArgs("com.acme.app", "android.permission.RECORD_AUDIO", "emulator-5554"),
    ).toEqual([
      "-s",
      "emulator-5554",
      "shell",
      "pm",
      "revoke",
      "'com.acme.app'",
      "'android.permission.RECORD_AUDIO'",
    ]);

    expect(privacyArgs("SIM-1", "grant", "location", "com.acme.ios")).toEqual([
      "simctl",
      "privacy",
      "SIM-1",
      "grant",
      "location",
      "com.acme.ios",
    ]);
    expect(privacyArgs("SIM-1", "reset", "all", "com.acme.ios")).toEqual([
      "simctl",
      "privacy",
      "SIM-1",
      "reset",
      "all",
      "com.acme.ios",
    ]);
    expect(() => privacyArgs("SIM-1", "grant", "all", "com.acme.ios")).toThrow(
      /native-permission-not-allowed/,
    );
    expect(() => privacyArgs("SIM-1", "reset", "all", "")).toThrow(/native-permission-no-app/);
    expect(addMediaArgs("SIM-1", "/tmp/a.png")).toEqual([
      "simctl",
      "addmedia",
      "SIM-1",
      "/tmp/a.png",
    ]);
    expect(getAppContainerArgs("SIM-1", "com.acme.ios")).toEqual([
      "simctl",
      "get_app_container",
      "SIM-1",
      "com.acme.ios",
      "data",
    ]);
  });

  it("tracks granted Android emulator permissions for reset and refuses physical phones", async () => {
    const calls: Array<[string, string, string]> = [];
    const handle = makeHandle();
    const src = buildAndroidPermissionSource(handle, {
      setRuntimePermission: async (action, appId, perm) => {
        calls.push([action, appId, perm]);
      },
    });

    await src.apply({ action: "grant", permissions: ["camera", "geolocation"] });
    await src.apply({ action: "revoke", permissions: ["camera"] });
    const resetRes = await src.apply({ action: "reset", permissions: [] });
    expect(resetRes.action).toBe("reset");
    expect(resetRes.applied).toEqual([
      "android.permission.ACCESS_FINE_LOCATION",
      "android.permission.ACCESS_COARSE_LOCATION",
    ]);
    expect(calls).toContainEqual(["grant", "com.acme.app", "android.permission.CAMERA"]);
    expect(calls).toContainEqual(["revoke", "com.acme.app", "android.permission.CAMERA"]);

    // Missing app under test refuses.
    const noApp = buildAndroidPermissionSource(makeHandle({ app: undefined }), {
      setRuntimePermission: async () => undefined,
    });
    await expect(noApp.apply({ action: "grant", permissions: ["camera"] })).rejects.toThrow(
      /native-permission-no-app/,
    );

    // Physical Android phone refuses via handle.appGuard AND AndroidPhoneDevice override.
    const phoneHandle = makeHandle({ appGuard: {} as NativeSessionHandle["appGuard"] });
    const phonePerm = buildAndroidPermissionSource(phoneHandle, {
      setRuntimePermission: async () => undefined,
    });
    await expect(phonePerm.apply({ action: "grant", permissions: ["camera"] })).rejects.toThrow(
      /android-device-permissions-refused/,
    );

    const noopIo: AndroidDeviceIO = {
      text: vi.fn(async () => ""),
      binary: vi.fn(async () => Buffer.alloc(0)),
    };
    const phoneDev = new AndroidPhoneDevice({
      serial: "ZY223PHONE",
      io: noopIo,
      apps: ["com.acme.app"],
      appId: "com.acme.app",
      schemes: [],
      limits: new AndroidDeviceRateLimiter({
        install: 5,
        launch: 10,
        deepLink: 10,
        input: 10,
        inputsPerSecond: 5,
      }),
    });
    await expect(
      phoneDev.setRuntimePermission("grant", "com.acme.app", "android.permission.CAMERA"),
    ).rejects.toThrow(/android-device-permissions-refused/);
    await expect(
      phoneDev.manageScratch({ kind: "mkdir", dir: "/sdcard/Download/browx-0123456789abcdef" }),
    ).rejects.toThrow(/android-device-file-transfer-refused/);
    await expect(
      phoneDev.runAsAppData({ kind: "stat", appId: "com.acme.app", relPath: "a.txt" }),
    ).rejects.toThrow(/android-device-file-transfer-refused/);
    expect(noopIo.text).not.toHaveBeenCalled();

    // Physical iPhone refuses permissions and file transfer.
    await expect(
      buildIosDeviceRefusedPermissionSource().apply({
        action: "grant",
        permissions: ["geolocation"],
      }),
    ).rejects.toThrow(/ios-device-permissions-refused/);
    await expect(
      buildIosDeviceRefusedFileTransferSource().push({
        localPath: "/tmp/x",
        name: "x.txt",
        scope: "scratch",
        bytes: 1,
      }),
    ).rejects.toThrow(/ios-device-file-transfer-refused/);

    // iOS Simulator grants and resets scoped to bundleId.
    const iosCalls: Array<[string, string, string]> = [];
    const iosSrc = buildIosSimulatorPermissionSource(
      makeHandle({ engine: "ios-app", platform: "ios", app: { appId: "com.acme.ios" } }),
      {
        setPrivacy: async (action, service, bundleId) => {
          iosCalls.push([action, service, bundleId]);
        },
      },
    );
    await iosSrc.apply({ action: "grant", permissions: ["geolocation", "photos"] });
    await iosSrc.apply({ action: "reset", permissions: [] });
    expect(iosCalls).toEqual([
      ["grant", "location", "com.acme.ios"],
      ["grant", "photos", "com.acme.ios"],
      ["reset", "all", "com.acme.ios"],
    ]);
  });
});

describe("native file confinement, sanitisation, symlink refusal, and close-during-start", () => {
  it("enforces strict remote path confinement, on-disk name sanitising, and workspace guards", () => {
    expect(isManagedAndroidScratchDirPath("/sdcard/Download/browx-0123456789abcdef")).toBe(true);
    expect(isManagedAndroidScratchDirPath("/sdcard/Download")).toBe(false);
    expect(isManagedAndroidScratchFilePath("/sdcard/Download/browx-0123456789abcdef/a.txt")).toBe(
      true,
    );
    expect(isManagedAndroidScratchFilePath("/data/local/tmp/foo")).toBe(false);
    expect(() => removeScratchArgs("/sdcard/Download")).toThrow(/android-file-scratch-invalid/);
    expect(
      runAsCopyInArgs(
        "com.acme.app",
        "/sdcard/Download/browx-0123456789abcdef/s.tmp",
        "sub/out.json",
        "emulator-5554",
      ),
    ).toContain("'files/sub/out.json'");

    expect(sanitizeNativeRemoteRelativePath("reports/out_1.txt")).toBe("reports/out_1.txt");
    for (const bad of [
      "/etc/passwd",
      "../secret",
      "a/../../b",
      ".hidden",
      "a\\b",
      "-flag",
      "a b",
    ]) {
      expect(() => sanitizeNativeRemoteRelativePath(bad)).toThrow(/native-file-invalid-path/);
    }
    expect(sanitizeNativePushName("../my report?.txt")).toBe("my_report_.txt");
    expect(sanitizeNativePushName("CON")).toBe("_CON");
    expect(parseRemoteStat("regular file:42\n")).toEqual({ kind: "regular", bytes: 42 });
    expect(parseRemoteStat("symbolic link:15\n")).toEqual({ kind: "symlink", bytes: 15 });
  });

  it("refuses workspace escapes, symlinks, protected files, and oversized files on host push/pull", () => {
    const ws = mkdtempSync(join(tmpdir(), "browx-nf-ws-"));
    const outside = mkdtempSync(join(tmpdir(), "browx-nf-out-"));
    try {
      const okFile = join(ws, "input.txt");
      writeFileSync(okFile, "hello");
      const bigFile = join(ws, "big.bin");
      writeFileSync(bigFile, Buffer.alloc(1024));
      const outsideFile = join(outside, "secret.txt");
      writeFileSync(outsideFile, "top-secret");
      symlinkSync(outsideFile, join(ws, "escape-link.txt"));

      expect(resolveNativePushSourcePath(ws, "input.txt", 100).bytes).toBe(5);
      expect(() => resolveNativePushSourcePath(ws, "big.bin", 100)).toThrow(
        /native-file-too-large/,
      );
      expect(() => resolveNativePushSourcePath(ws, "escape-link.txt", 100)).toThrow(
        /refusing to read/,
      );
      expect(() => resolveNativePushSourcePath(ws, "../secret.txt", 100)).toThrow(
        /must resolve inside/,
      );

      // Pull destination blocks config.json and escapes.
      expect(() => resolveNativePullDestPath(ws, "s1", "a.txt", "config.json")).toThrow(
        /only the operator changes/,
      );
      expect(() => resolveNativePullDestPath(ws, "s1", "a.txt", "../evil.txt")).toThrow(
        /must resolve inside/,
      );

      // verifyPulledLocalFile unlinks and refuses symlinks and oversized files.
      const pulledLink = join(ws, "pulled-link.txt");
      symlinkSync(outsideFile, pulledLink);
      expect(() => verifyPulledLocalFile(ws, pulledLink, 100)).toThrow(
        /native-file-symlink-refused/,
      );
      expect(existsSync(pulledLink)).toBe(false);

      const pulledBig = join(ws, "pulled-big.bin");
      writeFileSync(pulledBig, Buffer.alloc(200));
      expect(() => verifyPulledLocalFile(ws, pulledBig, 100)).toThrow(/native-file-too-large/);
      expect(existsSync(pulledBig)).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses remote symlinks and oversized files on Android pull, translates non-debuggable run-as, and cleans scratch on close-during-start", async () => {
    const ws = mkdtempSync(join(tmpdir(), "browx-nf-and-"));
    try {
      const handle = makeHandle();
      const scratchCalls: string[] = [];

      // Close-during-start race on mkdir using a synchronous Promise barrier.
      let mkdirEntered!: () => void;
      const mkdirReady = new Promise<void>((r) => {
        mkdirEntered = r;
      });
      let finishMkdir!: () => void;

      const raceDevice: AndroidFileDevice = {
        manageScratch: vi.fn(async (op) => {
          scratchCalls.push(op.kind);
          if (op.kind === "mkdir") {
            return new Promise<string>((resolve) => {
              finishMkdir = () => resolve("");
              mkdirEntered();
            });
          }
          return "";
        }),
        runAsAppData: vi.fn(async () => ""),
      };

      const raceSrc = buildAndroidFileTransferSource(handle, raceDevice);
      const sampleFile = join(ws, "sample.txt");
      writeFileSync(sampleFile, "abc");

      const pushPromise = raceSrc.push({
        localPath: sampleFile,
        name: "sample.txt",
        scope: "scratch",
        bytes: 3,
      });
      await mkdirReady;
      const closePromise = raceSrc.cleanupScratch();
      finishMkdir();
      await expect(pushPromise).rejects.toThrow(/native-file-session-closed/);
      await closePromise;
      expect(scratchCalls).toContain("removeDir");

      // Remote symlink & oversized pull refused BEFORE adb pull runs.
      const pullHandle = makeHandle();
      const pullFn = vi.fn(async () => "");
      const statDevice: AndroidFileDevice = {
        manageScratch: vi.fn(async (op) => {
          if (op.kind === "stat") {
            return op.remotePath.endsWith("link.txt")
              ? "symbolic link:12\n"
              : "regular file:9999999\n";
          }
          if (op.kind === "pull") return pullFn();
          return "";
        }),
        runAsAppData: vi.fn(async () => ""),
      };
      const pullSrc = buildAndroidFileTransferSource(pullHandle, statDevice);
      await expect(
        pullSrc.pull({
          remoteName: "link.txt",
          scope: "scratch",
          workspaceRoot: ws,
          sessionId: "s1",
          maxBytes: 1024,
        }),
      ).rejects.toThrow(/native-file-symlink-refused/);
      await expect(
        pullSrc.pull({
          remoteName: "huge.bin",
          scope: "scratch",
          workspaceRoot: ws,
          sessionId: "s1",
          maxBytes: 1024,
        }),
      ).rejects.toThrow(/native-file-too-large/);
      expect(pullFn).not.toHaveBeenCalled();

      // Non-debuggable run-as surfaces android-app-not-debuggable.
      const dev = new AndroidDevice("emulator-5554", {
        text: vi.fn(async () => {
          throw new Error("run-as: package not debuggable: com.acme.app");
        }),
        binary: vi.fn(async () => Buffer.alloc(0)),
      });
      await expect(
        dev.runAsAppData({ kind: "stat", appId: "com.acme.app", relPath: "a.txt" }),
      ).rejects.toThrow(/android-app-not-debuggable/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("enforces simulator container no-symlink confinement, masks UDID in results, and cleans up scratch on close", async () => {
    const ws = mkdtempSync(join(tmpdir(), "browx-nf-ios-ws-"));
    const container = mkdtempSync(join(tmpdir(), "browx-nf-ios-SIM-UDID-9999-"));
    const outside = mkdtempSync(join(tmpdir(), "browx-nf-ios-out-"));
    try {
      const secretOutside = join(outside, "leak.txt");
      writeFileSync(secretOutside, "secret");
      symlinkSync(secretOutside, join(container, "evil-link.txt"));
      expect(() => resolveSimulatorContainerFile(container, "evil-link.txt", "read", 1024)).toThrow(
        /native-file-symlink-refused/,
      );

      const handle = makeHandle({
        engine: "ios-app",
        platform: "ios",
        deviceId: "SIM-UDID-9999",
        app: { appId: "com.acme.ios" },
      });
      const addMedia = vi.fn(async () => undefined);
      const src = buildIosSimulatorFileTransferSource(handle, {
        addMedia,
        appDataContainer: async () => container,
      });

      const localPng = join(ws, "pic.png");
      writeFileSync(localPng, "pngdata");
      const mediaRes = await src.push({
        localPath: localPng,
        name: "pic.png",
        scope: "media",
        bytes: 7,
      });
      expect(addMedia).toHaveBeenCalledWith(localPng);
      expect(mediaRes.remotePath).toBe("photos:pic.png");
      expect(JSON.stringify(mediaRes)).not.toContain("SIM-UDID-9999");

      const localTxt = join(ws, "note.txt");
      writeFileSync(localTxt, "hello-ios");
      await expect(
        src.push({ localPath: localTxt, name: "note.txt", scope: "media", bytes: 9 }),
      ).rejects.toThrow(/ios-simulator-media-format-unsupported/);

      const pushed = await src.push({
        localPath: localTxt,
        name: "note.txt",
        scope: "scratch",
        bytes: 9,
      });
      expect(pushed.remotePath).toMatch(/^container:Documents\/browx-[0-9a-f]{16}\/note\.txt$/);
      expect(JSON.stringify(pushed)).not.toContain("SIM-UDID-9999");

      const pulled = await src.pull({
        remoteName: "note.txt",
        scope: "scratch",
        workspaceRoot: ws,
        sessionId: "ios-1",
        maxBytes: 1024,
      });
      expect(readFileSync(pulled.path, "utf8")).toBe("hello-ios");
      expect(JSON.stringify(pulled)).not.toContain("SIM-UDID-9999");

      // Scratch directory inside simulator container is removed on cleanupScratch().
      const docsDir = join(container, "Documents");
      expect(existsSync(docsDir)).toBe(true);
      await src.cleanupScratch();
      const scratchName = pushed.remotePath.split("/")[1]!;
      expect(existsSync(join(docsDir, scratchName))).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(container, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
