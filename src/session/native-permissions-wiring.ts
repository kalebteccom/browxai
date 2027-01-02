// Wiring factories connecting `NativeSessionHandle.permissions` to Android
// emulator (`adb shell pm grant/revoke`), iOS Simulator (`xcrun simctl privacy`),
// and explicit physical-device refusals.

import type {
  NativePermissionAction,
  NativePermissionResult,
  NativePermissionSource,
  NativeSessionHandle,
} from "../engine/native-types.js";
import { NativeDeviceError } from "../engine/adapters/android-app/device.js";
import {
  androidPermissionsFor,
  clearTrackedAndroidPermissions,
  dropGrantedAndroidPermissions,
  iosServicesFor,
  recordGrantedAndroidPermissions,
  resolveNativePermissions,
  trackedAndroidPermissions,
} from "../page/native-permissions-policy.js";

export interface AndroidPermissionDevice {
  setRuntimePermission(
    action: "grant" | "revoke",
    appId: string,
    permission: string,
  ): Promise<void>;
}

export interface IosPrivacySimulator {
  setPrivacy(
    action: "grant" | "revoke" | "reset",
    service: string,
    bundleId: string,
  ): Promise<void>;
}

function requireAppUnderTest(handle: Pick<NativeSessionHandle, "app">): string {
  const appId = handle.app?.appId?.trim();
  if (!appId) {
    throw new Error(
      "native-permission-no-app: no app under test is active on this session. " +
        "Launch an app with `app_launch` first; permissions apply only to the app under test.",
    );
  }
  return appId;
}

/** Build the runtime-permission seam for `android-app` (emulator allowed;
 *  physical phone refused with `android-device-permissions-refused`). */
export function buildAndroidPermissionSource(
  handle: NativeSessionHandle,
  device: AndroidPermissionDevice,
): NativePermissionSource {
  return {
    async apply(req: {
      action: NativePermissionAction;
      permissions: readonly string[];
    }): Promise<NativePermissionResult> {
      if (handle.appGuard) {
        throw new NativeDeviceError(
          "android-device-permissions-refused",
          "grant_permissions is refused on physical Android devices. A phone's runtime " +
            "permission state belongs to its owner; use an Android emulator instead.",
        );
      }
      const appId = requireAppUnderTest(handle);

      if (req.action === "reset") {
        if (req.permissions.length > 0) {
          throw new Error(
            'native-permission-not-allowed: omit `permissions` (or pass `[]`) when `action` is "reset"; ' +
              'use `action: "revoke"` to remove specific permissions.',
          );
        }
        const toRevoke = trackedAndroidPermissions(handle, appId);
        const applied: string[] = [];
        for (const perm of toRevoke) {
          try {
            await device.setRuntimePermission("revoke", appId, perm);
            applied.push(perm);
          } catch (err) {
            if (err instanceof NativeDeviceError && err.code === "adb-missing") throw err;
            if (
              err instanceof NativeDeviceError &&
              err.code === "android-device-permissions-refused"
            ) {
              throw err;
            }
            // Permissions not declared in the app manifest fail `pm revoke`;
            // keep revoking the remaining allowlisted runtime permissions.
          }
        }
        clearTrackedAndroidPermissions(handle, appId);
        return { appId, action: "reset", permissions: [], applied };
      }

      const specs = resolveNativePermissions(req.permissions);
      const androidPerms = androidPermissionsFor(specs);
      // `pm` refuses a permission the manifest does not declare, and an app may
      // declare only part of a group.
      const applied: string[] = [];
      const notApplied: string[] = [];
      let firstFailure: unknown;
      for (const perm of androidPerms) {
        try {
          await device.setRuntimePermission(req.action, appId, perm);
          applied.push(perm);
        } catch (err) {
          if (
            err instanceof NativeDeviceError &&
            (err.code === "adb-missing" || err.code === "android-device-permissions-refused")
          ) {
            throw err;
          }
          notApplied.push(perm);
          firstFailure ??= err;
        }
      }
      if (!applied.length && notApplied.length) throw firstFailure;
      if (req.action === "grant") recordGrantedAndroidPermissions(handle, appId, applied);
      else dropGrantedAndroidPermissions(handle, appId, applied);

      return {
        appId,
        action: req.action,
        permissions: specs.map((s) => s.canonical),
        applied,
        ...(notApplied.length ? { notApplied } : {}),
      };
    },
  };
}

/** Build the runtime-permission seam for `ios-app` Simulator (`simctl privacy`). */
export function buildIosSimulatorPermissionSource(
  handle: NativeSessionHandle,
  sim: IosPrivacySimulator,
): NativePermissionSource {
  return {
    async apply(req: {
      action: NativePermissionAction;
      permissions: readonly string[];
    }): Promise<NativePermissionResult> {
      const appId = requireAppUnderTest(handle);
      if (req.action === "reset") {
        if (req.permissions.length > 0) {
          throw new Error(
            'native-permission-not-allowed: omit `permissions` (or pass `[]`) when `action` is "reset"; ' +
              'use `action: "revoke"` to remove specific permissions.',
          );
        }
        await sim.setPrivacy("reset", "all", appId);
        return { appId, action: "reset", permissions: [], applied: ["all"] };
      }
      const specs = resolveNativePermissions(req.permissions);
      const services = iosServicesFor(specs);
      for (const svc of services) {
        await sim.setPrivacy(req.action, svc, appId);
      }
      return {
        appId,
        action: req.action,
        permissions: specs.map((s) => s.canonical),
        applied: services,
      };
    },
  };
}

/** Physical iPhone refusal seam for `grant_permissions`. */
export function buildIosDeviceRefusedPermissionSource(): NativePermissionSource {
  return {
    apply: () =>
      Promise.reject(
        new Error(
          "ios-device-permissions-refused: grant_permissions is refused on physical iPhones. " +
            "A phone's permission state belongs to its owner; use an iOS Simulator for automated " +
            "privacy grants.",
        ),
      ),
  };
}
