// Wiring factories connecting `NativeSessionHandle.fileTransfer` to Android
// emulator (`adb push`/`pull`/`stat`/`run-as`), iOS Simulator (`simctl
// addmedia` and `get_app_container`), and explicit physical-device refusals.

import { randomBytes } from "node:crypto";
import { lstatSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  NativeFilePullResult,
  NativeFilePushResult,
  NativeFileScope,
  NativeFileTransferSource,
  NativeSessionHandle,
} from "../engine/native-types.js";
import { parseRemoteStat } from "../engine/adapters/android-app/adb-file-perm-commands.js";
import { NativeDeviceError } from "../engine/adapters/android-app/device.js";
import { assertWritableWorkspacePath } from "../util/workspace.js";
import {
  NATIVE_FILE_MAX_BYTES,
  assertNoSymlinkSegmentsUnderRoot,
  copyFromSimulatorContainer,
  copyIntoSimulatorContainer,
  isSupportedIosMediaExtension,
  removeManagedIosScratchDir,
  resolveNativePullDestPath,
  resolveSimulatorContainerFile,
  sanitizeNativePushName,
  sanitizeNativeRemoteRelativePath,
  scratchStateFor,
  verifyPulledLocalFile,
} from "../page/native-file-paths.js";

export interface AndroidFileDevice {
  manageScratch(
    op:
      | { kind: "mkdir" | "removeDir"; dir: string }
      | { kind: "push"; localPath: string; remotePath: string }
      | { kind: "pull"; remotePath: string; localPath: string }
      | { kind: "removeFile" | "stat"; remotePath: string },
  ): Promise<string>;
  runAsAppData(
    op:
      | { kind: "stat"; appId: string; relPath: string }
      | { kind: "copyIn"; appId: string; stagedPath: string; relPath: string }
      | { kind: "copyOut"; appId: string; relPath: string; stagedPath: string },
  ): Promise<string>;
}

export interface IosFileSimulator {
  addMedia(mediaPath: string): Promise<void>;
  appDataContainer(bundleId: string): Promise<string>;
}

function assertRemoteStatSafe(rawStat: string, maxBytes: number): void {
  const parsed = parseRemoteStat(rawStat);
  if (!parsed) {
    throw new Error("native-file-not-found: remote file does not exist or could not be inspected.");
  }
  if (parsed.kind === "symlink") {
    throw new Error("native-file-symlink-refused: refusing to pull a symbolic link from device.");
  }
  if (parsed.kind !== "regular") {
    throw new Error("native-file-not-regular: remote target is not a regular file.");
  }
  if (parsed.bytes > maxBytes) {
    throw new Error(
      `native-file-too-large: remote file is ${parsed.bytes} bytes, exceeding the ${maxBytes}-byte limit.`,
    );
  }
}

function requireAppId(handle: Pick<NativeSessionHandle, "app">): string {
  const appId = handle.app?.appId?.trim();
  if (!appId) {
    throw new Error(
      "native-file-no-app: no app under test is active on this session. Launch an app with " +
        "`app_launch` first before accessing app-data.",
    );
  }
  return appId;
}

async function pullToWorkspaceAtomically(
  device: AndroidFileDevice,
  remotePath: string,
  req: { workspaceRoot: string; maxBytes: number },
  dest: { absPath: string },
): Promise<number> {
  const tmpPath = join(dirname(dest.absPath), `.browx-pull-${randomBytes(8).toString("hex")}.tmp`);
  try {
    await device.manageScratch({ kind: "pull", remotePath, localPath: tmpPath });
    const bytes = verifyPulledLocalFile(req.workspaceRoot, tmpPath, req.maxBytes);
    assertNoSymlinkSegmentsUnderRoot(req.workspaceRoot, dest.absPath);
    assertWritableWorkspacePath(req.workspaceRoot, dest.absPath, "app_file_pull");
    try {
      if (lstatSync(dest.absPath).isDirectory()) {
        throw new Error("app_file_pull: destination is an existing directory.");
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw err;
    }
    renameSync(tmpPath, dest.absPath);
    return bytes;
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      /* best-effort cleanup */
    }
    throw err;
  }
}

/** Build the workspace file push/pull seam for `android-app`. Physical Android
 *  devices refuse with `android-device-file-transfer-refused`. */
export function buildAndroidFileTransferSource(
  handle: NativeSessionHandle,
  device: AndroidFileDevice,
): NativeFileTransferSource {
  const state = scratchStateFor(handle);

  const refuseIfPhysical = (): void => {
    if (handle.appGuard) {
      throw new NativeDeviceError(
        "android-device-file-transfer-refused",
        "workspace file push and pull are refused on physical Android devices. Use an Android " +
          "emulator for automated file transfers.",
      );
    }
  };

  const cleanupScratch = async (): Promise<void> => {
    state.closed = true;
    if (handle.appGuard || !state.androidScratchCreated) return;
    await device
      .manageScratch({ kind: "removeDir", dir: state.androidScratchDir })
      .catch(() => undefined);
  };

  const ensureScratch = async (): Promise<void> => {
    if (state.closed) {
      throw new Error(
        "native-file-session-closed: session closed while preparing scratch storage.",
      );
    }
    if (!state.androidScratchCreated) {
      await device.manageScratch({ kind: "mkdir", dir: state.androidScratchDir });
      state.androidScratchCreated = true;
      if (state.closed) {
        await cleanupScratch();
        throw new Error(
          "native-file-session-closed: session closed while preparing scratch storage.",
        );
      }
    }
  };

  return {
    async push(req): Promise<NativeFilePushResult> {
      refuseIfPhysical();
      if (req.scope === "media") {
        throw new Error(
          'android-file-media-scope-unsupported: Android emulator uses `scope: "scratch"` ' +
            '(/sdcard/Download/browx-<session>/) or `scope: "app-data"` (debuggable `run-as`).',
        );
      }

      if (req.scope === "scratch") {
        const safeName = sanitizeNativePushName(req.name);
        await ensureScratch();
        const remotePath = `${state.androidScratchDir}/${safeName}`;
        await device.manageScratch({ kind: "push", localPath: req.localPath, remotePath });
        if (state.closed) {
          await cleanupScratch();
          throw new Error("native-file-session-closed: session closed during file push.");
        }
        return { scope: "scratch", remoteName: safeName, remotePath, bytes: req.bytes };
      }

      const appId = requireAppId(handle);
      const safeRel = sanitizeNativeRemoteRelativePath(req.name);
      await ensureScratch();
      const stagedPath = `${state.androidScratchDir}/stage-${randomBytes(6).toString("hex")}`;
      try {
        await device.manageScratch({
          kind: "push",
          localPath: req.localPath,
          remotePath: stagedPath,
        });
        await device.runAsAppData({ kind: "copyIn", appId, stagedPath, relPath: safeRel });
      } finally {
        await device
          .manageScratch({ kind: "removeFile", remotePath: stagedPath })
          .catch(() => undefined);
      }
      if (state.closed) {
        await cleanupScratch();
        throw new Error("native-file-session-closed: session closed during file push.");
      }
      return {
        scope: "app-data",
        remoteName: safeRel,
        remotePath: `app-data:${appId}/files/${safeRel}`,
        bytes: req.bytes,
      };
    },

    async pull(req): Promise<NativeFilePullResult> {
      refuseIfPhysical();
      if (state.closed) {
        throw new Error("native-file-session-closed: session is already closed.");
      }
      const safeRel = sanitizeNativeRemoteRelativePath(req.remoteName);

      if (req.scope === "scratch") {
        const remotePath = `${state.androidScratchDir}/${safeRel}`;
        const statOut = await device.manageScratch({ kind: "stat", remotePath });
        assertRemoteStatSafe(statOut, req.maxBytes);
        const dest = resolveNativePullDestPath(
          req.workspaceRoot,
          req.sessionId,
          safeRel,
          req.destPath,
        );
        const bytes = await pullToWorkspaceAtomically(device, remotePath, req, dest);
        return {
          scope: "scratch",
          remotePath,
          relativePath: dest.relativePath,
          path: dest.absPath,
          suggestedFilename: dest.suggestedFilename,
          bytes,
        };
      }

      const appId = requireAppId(handle);
      const statOut = await device.runAsAppData({ kind: "stat", appId, relPath: safeRel });
      assertRemoteStatSafe(statOut, req.maxBytes);
      await ensureScratch();
      const dest = resolveNativePullDestPath(
        req.workspaceRoot,
        req.sessionId,
        safeRel,
        req.destPath,
      );
      const stagedPath = `${state.androidScratchDir}/pull-${randomBytes(6).toString("hex")}`;
      let bytes: number;
      try {
        await device.runAsAppData({ kind: "copyOut", appId, relPath: safeRel, stagedPath });
        bytes = await pullToWorkspaceAtomically(device, stagedPath, req, dest);
      } finally {
        await device
          .manageScratch({ kind: "removeFile", remotePath: stagedPath })
          .catch(() => undefined);
      }
      return {
        scope: "app-data",
        remotePath: `app-data:${appId}/files/${safeRel}`,
        relativePath: dest.relativePath,
        path: dest.absPath,
        suggestedFilename: dest.suggestedFilename,
        bytes,
      };
    },

    cleanupScratch,
  };
}

/** Build the workspace file push/pull seam for `ios-app` Simulator (`simctl
 *  addmedia` + app data container via `simctl get_app_container`). Never leaks
 *  the simulator UDID in returned paths. */
export function buildIosSimulatorFileTransferSource(
  handle: NativeSessionHandle,
  sim: IosFileSimulator,
): NativeFileTransferSource {
  const state = scratchStateFor(handle);

  const cleanupScratch = (): Promise<void> => {
    state.closed = true;
    for (const [dir, containerRealRoot] of state.iosScratchDirs) {
      removeManagedIosScratchDir(dir, containerRealRoot);
    }
    state.iosScratchDirs.clear();
    return Promise.resolve();
  };

  return {
    async push(req): Promise<NativeFilePushResult> {
      if (state.closed) {
        throw new Error("native-file-session-closed: session is already closed.");
      }
      if (req.scope === "media") {
        if (!isSupportedIosMediaExtension(req.localPath)) {
          throw new Error(
            "ios-simulator-media-format-unsupported: `simctl addmedia` accepts photo and video " +
              "files (.png, .jpg, .jpeg, .gif, .heic, .heif, .webp, .mp4, .mov, .m4v).",
          );
        }
        const safeName = sanitizeNativePushName(req.name);
        await sim.addMedia(req.localPath);
        return {
          scope: "media",
          remoteName: safeName,
          remotePath: `photos:${safeName}`,
          bytes: req.bytes,
        };
      }

      const appId = requireAppId(handle);
      const containerRoot = await sim.appDataContainer(appId);
      if (req.scope === "scratch") {
        const safeName = sanitizeNativePushName(req.name);
        const containerRel = `Documents/${state.token}/${safeName}`;
        const dest = resolveSimulatorContainerFile(
          containerRoot,
          containerRel,
          "write",
          NATIVE_FILE_MAX_BYTES,
        );
        // Register ONLY after `resolveSimulatorContainerFile` verified `containerRoot`
        // and every parent segment (`Documents`, `browx-<token>`) are not symlinks.
        const scratchDir = dirname(dest.absPath);
        state.iosScratchDirs.set(scratchDir, dest.containerRealRoot);
        copyIntoSimulatorContainer(req.localPath, dest.absPath);
        if (state.closed) {
          removeManagedIosScratchDir(scratchDir, dest.containerRealRoot);
          throw new Error("native-file-session-closed: session closed during file push.");
        }
        return {
          scope: "scratch",
          remoteName: safeName,
          remotePath: `container:${containerRel}`,
          bytes: req.bytes,
        };
      }

      const safeRel = sanitizeNativeRemoteRelativePath(req.name);
      const dest = resolveSimulatorContainerFile(
        containerRoot,
        safeRel,
        "write",
        NATIVE_FILE_MAX_BYTES,
      );
      copyIntoSimulatorContainer(req.localPath, dest.absPath);
      return {
        scope: "app-data",
        remoteName: safeRel,
        remotePath: `container:${safeRel}`,
        bytes: req.bytes,
      };
    },

    async pull(req): Promise<NativeFilePullResult> {
      if (state.closed) {
        throw new Error("native-file-session-closed: session is already closed.");
      }
      const appId = requireAppId(handle);
      const containerRoot = await sim.appDataContainer(appId);
      const safeRel = sanitizeNativeRemoteRelativePath(req.remoteName);
      const containerRel =
        req.scope === "scratch" ? `Documents/${state.token}/${safeRel}` : safeRel;
      const src = resolveSimulatorContainerFile(containerRoot, containerRel, "read", req.maxBytes);
      const dest = resolveNativePullDestPath(
        req.workspaceRoot,
        req.sessionId,
        safeRel,
        req.destPath,
      );
      copyFromSimulatorContainer(src.absPath, dest.absPath);
      const bytes = verifyPulledLocalFile(req.workspaceRoot, dest.absPath, req.maxBytes);
      return {
        scope: req.scope,
        remotePath: `container:${containerRel}`,
        relativePath: dest.relativePath,
        path: dest.absPath,
        suggestedFilename: dest.suggestedFilename,
        bytes,
      };
    },

    cleanupScratch,
  };
}

/** Physical iPhone refusal seam for workspace file push/pull. */
export function buildIosDeviceRefusedFileTransferSource(): NativeFileTransferSource {
  const refuse = (): Promise<never> =>
    Promise.reject(
      new Error(
        "ios-device-file-transfer-refused: workspace file push and pull are refused on physical " +
          "iPhones. Use an iOS Simulator for automated device file transfers.",
      ),
    );
  return {
    push: (_req: { localPath: string; name: string; scope: NativeFileScope; bytes: number }) =>
      refuse(),
    pull: () => refuse(),
    cleanupScratch: () => Promise.resolve(),
  };
}
