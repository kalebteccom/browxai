// Native emulator/simulator runtime permissions helper (`grant_permissions`)
// and workspace file push/pull tools (`app_file_push`, `app_file_pull`).
//
// Both tools require BOTH `native-device` (registered capability + session
// creation) AND `file-io` (checked via `gateCheck` before opening/touching a
// session). Physical Android devices and real iPhones refuse with explicit
// codes. Serials and simulator UDIDs are never returned in tool results.

import type { NativePermissionAction, NativeSessionHandle } from "../engine/native-types.js";
import { requireNative } from "../engine/session-native.js";
import { NATIVE_FILE_MAX_BYTES, resolveNativePushSourcePath } from "../page/native-file-paths.js";
import {
  extraCapabilitiesForNativePermissions,
  permissionPolicyNamesFor,
  resolveNativePermissions,
} from "../page/native-permissions-policy.js";
import type { SessionEntry } from "../session/registry.js";
import { askHumanGrantGate, type GateCheck } from "./ask-human-gate.js";
import type {
  ConfigHost,
  GateHost,
  RegisterHost,
  ServerServicesHost,
  SessionHost,
  ToolResponse,
} from "./host.js";
import {
  errorResult as failure,
  jsonResult as json,
  jsonResultWithEstimate,
} from "./json-result.js";
import { SESSION_ARG } from "./schemas.js";

const PROTOTYPE_KEYS = new Set([
  "prototype",
  ...Object.getOwnPropertyNames(Object.prototype).map((k) => k.toLowerCase()),
]);

function enforceNativeGrantPolicy(
  gateCheck: GateCheck,
  entry: SessionEntry,
  list: readonly string[],
  effectiveAction: NativePermissionAction,
): ToolResponse | null {
  for (const raw of list) {
    const trimmed = raw.trim();
    if (PROTOTYPE_KEYS.has(trimmed.toLowerCase())) {
      return failure(
        new Error(
          `native-permission-not-allowed: "${trimmed}" is not on the native runtime-permission allowlist.`,
        ),
      );
    }
  }
  const specs = resolveNativePermissions(list);
  if (!specs.every(Boolean)) {
    return failure(new Error("native-permission-not-allowed: invalid permission specification."));
  }
  if (effectiveAction !== "grant") return null;
  const extraCaps = extraCapabilitiesForNativePermissions(specs);
  if (extraCaps.length > 0) {
    const capRefused = gateCheck(
      "grant_permissions",
      extraCaps,
      `grant_permissions for storage/media permissions (${specs.map((s) => s.canonical).join(", ")}) requires ${extraCaps.join(", ")}.`,
    );
    if (capRefused) return capRefused;
  }
  // Native apps have no page-side JS wrappers, so every permission (canonical,
  // raw requested name, or alias) held on `ask-human` requires `human-gate-override`.
  return askHumanGrantGate(
    gateCheck,
    "grant_permissions",
    permissionPolicyNamesFor(specs, list),
    (name) => entry.permission.modeFor(name),
    [],
  );
}

/** Handle `grant_permissions` on a native mobile session (`android-app` or `ios-app`). */
export async function handleNativeGrantPermissions(
  gateCheck: GateCheck,
  entry: SessionEntry,
  handle: NativeSessionHandle,
  opts: {
    readonly permissions?: readonly string[];
    readonly action?: NativePermissionAction;
  },
): Promise<ToolResponse> {
  if (!handle.permissions) {
    return failure(
      new Error(
        `native-verb-unsupported: \`grant_permissions\` is not wired for the "${handle.engine}" engine.`,
      ),
    );
  }
  const list = opts.permissions ?? [];
  const effectiveAction: NativePermissionAction =
    opts.action ?? (list.length === 0 ? "reset" : "grant");

  if (effectiveAction === "reset" && list.length > 0) {
    return failure(
      new Error(
        'native-permission-not-allowed: omit `permissions` (or pass `[]`) when `action` is "reset"; ' +
          'use `action: "revoke"` to remove specific permissions.',
      ),
    );
  }

  if (effectiveAction !== "reset" && list.length === 0) {
    return failure(
      new Error(
        `native-permission-not-allowed: pass at least one permission to ${effectiveAction}, or use action: "reset".`,
      ),
    );
  }

  if (effectiveAction !== "reset") {
    const refused = enforceNativeGrantPolicy(gateCheck, entry, list, effectiveAction);
    if (refused) return refused;
  }

  const result = await handle.permissions.apply({
    action: effectiveAction,
    permissions: list,
  });
  return jsonResultWithEstimate({
    ok: true,
    action: result.action,
    appId: result.appId,
    permissions: result.permissions,
    applied: result.applied,
    ...(result.notApplied ? { notApplied: result.notApplied } : {}),
  });
}

/** Register `app_file_push` and `app_file_pull` for native emulator/simulator sessions. */
export function registerNativeFileTools(
  host: RegisterHost & GateHost & SessionHost & ConfigHost & ServerServicesHost,
): void {
  const { z, register, gateCheck, entryFor, workspace } = host;

  register(
    "app_file_push",
    {
      capability: "native-device",
      description:
        'Push a file from `$BROWX_WORKSPACE` onto an Android emulator or iOS Simulator. On `android-app` emulator, `scope: "scratch"` (default) pushes into a confined per-session directory (`/sdcard/Download/browx-<session>/`, cleaned up on close) and `scope: "app-data"` copies into the active debuggable app\'s `files/` sandbox via `run-as`. On `ios-app` Simulator, `scope: "media"` imports photos/videos into the Simulator Photos library via `simctl addmedia`, `scope: "scratch"` copies into a confined per-session folder under the active app\'s `Documents/`, and `scope: "app-data"` copies into the active app\'s data container (`simctl get_app_container`). Enforces workspace read confinement, symlink checks, filename sanitisation, and a 50 MiB size cap; refuses physical Android devices (`android-device-file-transfer-refused`) and real iPhones (`ios-device-file-transfer-refused`). Never includes device serials or UDIDs in results. Requires BOTH `native-device` and `file-io` capabilities (both off by default).',
      inputSchema: {
        path: z
          .string()
          .describe(
            "Workspace-relative path of the regular file under `$BROWX_WORKSPACE` to push (symlinks escaping the workspace and protected profile dirs are refused; max 50 MiB).",
          ),
        name: z
          .string()
          .optional()
          .describe(
            "Optional destination filename (for `scratch`/`media`) or confined relative path (for `app-data`, max 4 segments, no `..`). Defaults to the sanitised basename of `path`.",
          ),
        scope: z
          .enum(["scratch", "app-data", "media"])
          .optional()
          .describe(
            'Target scope on the emulator/simulator: `"scratch"` (default, cleaned up on session close), `"app-data"` (app sandbox), or `"media"` (iOS Simulator Photos library via `simctl addmedia`).',
          ),
        ...SESSION_ARG,
      },
    },
    async ({ path, name, scope, session }) => {
      const g = gateCheck("app_file_push");
      if (g) return g;
      const fileGate = gateCheck(
        "app_file_push",
        ["file-io"],
        "app_file_push reads a workspace file and transfers it to an emulator or simulator, which requires the `file-io` capability.",
      );
      if (fileGate) return fileGate;
      try {
        resolveNativePushSourcePath(workspace.root, path, NATIVE_FILE_MAX_BYTES);
        const e = await entryFor(session);
        const handle = requireNative(e.session);
        if (!handle.fileTransfer) {
          throw new Error(
            `native-verb-unsupported: \`app_file_push\` is not wired for the "${handle.engine}" engine.`,
          );
        }
        const effectiveScope = scope ?? "scratch";
        // Re-validate immediately before transfer to close the TOCTOU window
        // between the pre-session check and the push call.
        const src = resolveNativePushSourcePath(workspace.root, path, NATIVE_FILE_MAX_BYTES);
        const pushed = await handle.fileTransfer.push({
          localPath: src.absPath,
          name: name ?? src.defaultName,
          scope: effectiveScope,
          bytes: src.bytes,
        });
        return json({ ok: true, ...pushed });
      } catch (err) {
        return failure(err);
      }
    },
  );

  register(
    "app_file_pull",
    {
      capability: "native-device",
      // Not held while a person answers await_human: copies a file out of the app and sends no input.
      humanHold: false,
      description:
        "Pull a file from a confined Android emulator or iOS Simulator location into `$BROWX_WORKSPACE`. `remoteName` must be a confined relative path inside the session's `scratch` directory (default) or the active app's `app-data` sandbox (Android debuggable `run-as` `files/`, iOS Simulator `simctl get_app_container`); arbitrary device paths and `..` traversal are refused. Refuses symbolic links before and after pull, enforces a 50 MiB size cap, sanitises default filenames under `$BROWX_WORKSPACE/.downloads/<sessionId>/`, and validates explicit `destPath` through `resolveWorkspaceWritePath`. Refuses physical Android devices (`android-device-file-transfer-refused`) and real iPhones (`ios-device-file-transfer-refused`). Never includes device serials or UDIDs in results. Requires BOTH `native-device` and `file-io` capabilities (both off by default).",
      inputSchema: {
        remoteName: z
          .string()
          .describe(
            "Confined relative path inside the chosen scope (`scratch` or `app-data`), max 4 segments, no leading slash and no `..`.",
          ),
        scope: z
          .enum(["scratch", "app-data"])
          .optional()
          .describe(
            'Source scope on the emulator/simulator: `"scratch"` (default) or `"app-data"` (active app sandbox).',
          ),
        destPath: z
          .string()
          .optional()
          .describe(
            "Optional workspace-relative output path inside `$BROWX_WORKSPACE`. Omit to save under `$BROWX_WORKSPACE/.downloads/<sessionId>/<sanitised-name>`.",
          ),
        ...SESSION_ARG,
      },
    },
    async ({ remoteName, scope, destPath, session }) => {
      const g = gateCheck("app_file_pull");
      if (g) return g;
      const fileGate = gateCheck(
        "app_file_pull",
        ["file-io"],
        "app_file_pull writes a pulled device file into `$BROWX_WORKSPACE`, which requires the `file-io` capability.",
      );
      if (fileGate) return fileGate;
      try {
        const e = await entryFor(session);
        const handle = requireNative(e.session);
        if (!handle.fileTransfer) {
          throw new Error(
            `native-verb-unsupported: \`app_file_pull\` is not wired for the "${handle.engine}" engine.`,
          );
        }
        const pulled = await handle.fileTransfer.pull({
          remoteName,
          scope: scope ?? "scratch",
          workspaceRoot: workspace.root,
          sessionId: e.id,
          ...(destPath !== undefined ? { destPath } : {}),
          maxBytes: NATIVE_FILE_MAX_BYTES,
        });
        return json({ ok: true, ...pulled });
      } catch (err) {
        return failure(err);
      }
    },
  );
}
