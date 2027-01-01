// Canonical runtime-permission policy and platform mappings for native mobile
// engines (`android-app` emulator and `ios-app` Simulator).
//
// Security posture:
//   - Physical Android devices and real iPhones NEVER change runtime
//     permissions (refused with `android-device-permissions-refused` and
//     `ios-device-permissions-refused`).
//   - Permissions apply ONLY to the session's app under test (`handle.app.appId`).
//   - Mirrors browser capability posture:
//       * `camera`, `microphone`, `geolocation` (alias `location`),
//         `notifications` ride `action` (plus `human-gate-override` if the
//         session permission policy holds them on `ask-human`).
//       * `photos` (alias `media`), `photos-add`, `storage` expose device
//         media/files and require off-by-default `file-io` (matching browser
//         file access).
//       * Personal data stores with no browser equivalent (`contacts`,
//         `calendar`, `reminders`, `phone`, `sms`, `call-log`, `siri`) are
//         refused with `native-permission-personal-data-refused`.
//       * Any unknown or privileged permission (including `all`,
//         `SYSTEM_ALERT_WINDOW`, `WRITE_SETTINGS`, `INSTALL_PACKAGES`) is
//         refused with `native-permission-not-allowed`.

import type { NativeSessionHandle } from "../engine/native-types.js";
import type { Capability } from "../util/capabilities.js";

export type CanonicalNativePermission =
  "camera" | "microphone" | "geolocation" | "notifications" | "photos" | "photos-add" | "storage";

export interface NativePermissionSpec {
  readonly canonical: CanonicalNativePermission;
  readonly extraCapability?: Capability;
  readonly android: readonly string[];
  /** `xcrun simctl privacy` service names, or null when simctl exposes none. */
  readonly ios: readonly string[] | null;
}

const PERMISSION_TABLE: Readonly<Record<CanonicalNativePermission, NativePermissionSpec>> = {
  camera: {
    canonical: "camera",
    android: ["android.permission.CAMERA"],
    ios: null,
  },
  microphone: {
    canonical: "microphone",
    android: ["android.permission.RECORD_AUDIO"],
    ios: ["microphone"],
  },
  geolocation: {
    canonical: "geolocation",
    android: [
      "android.permission.ACCESS_FINE_LOCATION",
      "android.permission.ACCESS_COARSE_LOCATION",
    ],
    ios: ["location"],
  },
  notifications: {
    canonical: "notifications",
    android: ["android.permission.POST_NOTIFICATIONS"],
    ios: null,
  },
  photos: {
    canonical: "photos",
    extraCapability: "file-io",
    android: ["android.permission.READ_MEDIA_IMAGES", "android.permission.READ_MEDIA_VIDEO"],
    ios: ["photos"],
  },
  "photos-add": {
    canonical: "photos-add",
    extraCapability: "file-io",
    android: ["android.permission.WRITE_EXTERNAL_STORAGE"],
    ios: ["photos-add"],
  },
  storage: {
    canonical: "storage",
    extraCapability: "file-io",
    android: [
      "android.permission.READ_EXTERNAL_STORAGE",
      "android.permission.WRITE_EXTERNAL_STORAGE",
    ],
    ios: ["photos"],
  },
};

const ALIASES: Readonly<Record<string, CanonicalNativePermission>> = {
  camera: "camera",
  "android.permission.camera": "camera",
  microphone: "microphone",
  "android.permission.record_audio": "microphone",
  geolocation: "geolocation",
  location: "geolocation",
  "android.permission.access_fine_location": "geolocation",
  "android.permission.access_coarse_location": "geolocation",
  notifications: "notifications",
  "android.permission.post_notifications": "notifications",
  photos: "photos",
  media: "photos",
  "media-library": "photos",
  "android.permission.read_media_images": "photos",
  "android.permission.read_media_video": "photos",
  "photos-add": "photos-add",
  storage: "storage",
  "android.permission.read_external_storage": "storage",
  "android.permission.write_external_storage": "storage",
};

const PERSONAL_DATA_PERMISSIONS: ReadonlySet<string> = new Set([
  "contacts",
  "contacts-limited",
  "calendar",
  "reminders",
  "phone",
  "sms",
  "call-log",
  "siri",
  "android.permission.read_contacts",
  "android.permission.write_contacts",
  "android.permission.get_accounts",
  "android.permission.read_calendar",
  "android.permission.write_calendar",
  "android.permission.read_sms",
  "android.permission.receive_sms",
  "android.permission.send_sms",
  "android.permission.read_phone_state",
  "android.permission.read_phone_numbers",
  "android.permission.call_phone",
  "android.permission.read_call_log",
  "android.permission.write_call_log",
]);

export const ALLOWED_NATIVE_PERMISSIONS: readonly CanonicalNativePermission[] = Object.keys(
  PERMISSION_TABLE,
) as CanonicalNativePermission[];

/** All Android runtime permissions managed by the allowlist (used on reset). */
export const ALL_ALLOWLISTED_ANDROID_PERMISSIONS: readonly string[] = [
  ...new Set(Object.values(PERMISSION_TABLE).flatMap((spec) => spec.android)),
];

/** Validate and normalize requested native permission names. Refuses personal
 *  data stores and unknown/privileged permission strings before any device call. */
export function resolveNativePermissions(
  requested: readonly string[],
): readonly NativePermissionSpec[] {
  const out: NativePermissionSpec[] = [];
  const seen = new Set<CanonicalNativePermission>();

  for (const raw of requested) {
    const trimmed = raw.trim();
    const key = trimmed.toLowerCase();
    if (!key) {
      throw new Error(
        `native-permission-not-allowed: empty permission name. Allowed: ${ALLOWED_NATIVE_PERMISSIONS.join(", ")}.`,
      );
    }
    if (PERSONAL_DATA_PERMISSIONS.has(key)) {
      throw new Error(
        `native-permission-personal-data-refused: "${trimmed}" exposes personal data stores ` +
          "(contacts, calendar, phone, SMS, reminders) with no browser equivalent and is refused " +
          "on native sessions.",
      );
    }
    const canonical = ALIASES[key];
    if (!canonical) {
      throw new Error(
        `native-permission-not-allowed: "${trimmed}" is not on the native runtime-permission ` +
          `allowlist. Allowed: ${ALLOWED_NATIVE_PERMISSIONS.join(", ")}.`,
      );
    }
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push(PERMISSION_TABLE[canonical]);
    }
  }
  return out;
}

/** Extra capabilities (beyond `action` + session's `native-device`) needed to
 *  grant these permissions, mirroring browser capability gates (`file-io` for
 *  media/storage). */
export function extraCapabilitiesForNativePermissions(
  specs: readonly NativePermissionSpec[],
): Capability[] {
  const extra = new Set<Capability>();
  for (const spec of specs) {
    if (spec.extraCapability) extra.add(spec.extraCapability);
  }
  return [...extra];
}

/** Return canonical names, trimmed lowercase raw requested names, and short
 *  aliases for `specs` (deduplicated) so `permissionPolicy.perPermission`
 *  entries keyed by an alias (e.g. `location`, `media`) cannot bypass
 *  `ask-human` / `human-gate-override`. */
export function permissionPolicyNamesFor(
  specs: readonly NativePermissionSpec[],
  rawRequested: readonly string[],
): string[] {
  const canonicalSet = new Set(specs.map((s) => s.canonical));
  const out = new Set<string>();
  for (const s of specs) out.add(s.canonical);
  for (const raw of rawRequested) {
    const key = raw.trim().toLowerCase();
    if (key) out.add(key);
  }
  for (const [alias, canonical] of Object.entries(ALIASES)) {
    if (canonicalSet.has(canonical) && !alias.startsWith("android.permission.")) {
      out.add(alias);
    }
  }
  return [...out];
}

/** Map canonical specs to Android `android.permission.*` names (deduplicated). */
export function androidPermissionsFor(specs: readonly NativePermissionSpec[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const spec of specs) {
    for (const perm of spec.android) {
      if (!seen.has(perm)) {
        seen.add(perm);
        out.push(perm);
      }
    }
  }
  return out;
}

/** Map canonical specs to `xcrun simctl privacy` service names, refusing
 *  services that `simctl privacy` does not expose on iOS Simulator. */
export function iosServicesFor(specs: readonly NativePermissionSpec[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const spec of specs) {
    if (spec.ios === null) {
      throw new Error(
        `ios-simulator-permission-unsupported: \`xcrun simctl privacy\` does not expose a ` +
          `"${spec.canonical}" service on iOS Simulator.`,
      );
    }
    for (const svc of spec.ios) {
      if (!seen.has(svc)) {
        seen.add(svc);
        out.push(svc);
      }
    }
  }
  return out;
}

/** Android permissions granted in each session, per app (module-level WeakMap so
 *  `NativeSessionHandle` carries no mutable state and memory frees on close). */
const grantedAndroidPermissions = new WeakMap<NativeSessionHandle, Map<string, Set<string>>>();

export function recordGrantedAndroidPermissions(
  handle: NativeSessionHandle,
  appId: string,
  perms: readonly string[],
): void {
  const byApp = grantedAndroidPermissions.get(handle) ?? new Map<string, Set<string>>();
  grantedAndroidPermissions.set(handle, byApp);
  byApp.set(appId, new Set([...(byApp.get(appId) ?? []), ...perms]));
}

export function dropGrantedAndroidPermissions(
  handle: NativeSessionHandle,
  appId: string,
  perms: readonly string[],
): void {
  const set = grantedAndroidPermissions.get(handle)?.get(appId);
  for (const p of perms) set?.delete(p);
}

export function trackedAndroidPermissions(handle: NativeSessionHandle, appId: string): string[] {
  const set = grantedAndroidPermissions.get(handle)?.get(appId);
  return set && set.size > 0 ? [...set] : [...ALL_ALLOWLISTED_ANDROID_PERMISSIONS];
}

export function clearTrackedAndroidPermissions(handle: NativeSessionHandle, appId: string): void {
  grantedAndroidPermissions.get(handle)?.delete(appId);
}
