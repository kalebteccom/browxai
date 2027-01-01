import { lstatSync, type Stats } from "node:fs";
import { basename as pathBasename } from "node:path";

import { readBoundedRegularFile } from "../util/bounded-file-read.js";
import { estimateTokens } from "../util/tokens.js";
import { type DialogPolicy } from "../session/dialog.js";
import {
  applyCdpBaseline as applyPermissionCdpBaseline,
  SUPPORTED_PERMISSIONS,
  BYOB_PERMISSION_WARNING,
  type PermissionPolicy,
} from "../session/permission.js";
import {
  MAX_FS_PICKER_FILE_BYTES,
  MAX_FS_PICKER_FILES,
  resolveWorkspaceFsPath,
  SUPPORTED_FS_PICKER_APIS,
  type FsPickerApi,
  type FsPickerPolicy,
  type FsPickerFile,
} from "../session/fs-picker.js";
import type { PolicyShape } from "../policy/ask-human-guard.js";
import { askHumanPolicyGate } from "./ask-human-gate.js";
import { SESSION_ARG } from "./schemas.js";
import { jsonResult, errorResult } from "./json-result.js";
import type {
  RegisterHost,
  GateHost,
  SessionHost,
  ConfigHost,
  ServerServicesHost,
} from "./host.js";
import { requirePlaywright } from "../engine/index.js";

/** Stat and validate type/size bounds for a `showOpenFilePicker` disk entry. */
function statOpenPickerFile(
  f: FsPickerFile,
  resolved: string,
  remainingBytes: number,
  maxBytes: number,
): Stats {
  let st: Stats;
  try {
    st = lstatSync(resolved);
  } catch (err) {
    throw new Error(
      `fs_picker_respond: failed to read \`path\` ${JSON.stringify(f.path)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (st.isSymbolicLink()) {
    throw new Error(
      `fs_picker_respond: failed to read \`path\` ${JSON.stringify(f.path)}: refusing to read "${resolved}": it is a symbolic link`,
    );
  }
  if (!st.isFile()) {
    throw new Error(`fs_picker_respond: \`path\` ${JSON.stringify(f.path)} must be a regular file`);
  }
  if (st.size > maxBytes) {
    throw new Error(
      `fs_picker_respond: \`path\` ${JSON.stringify(f.path)} (${st.size} bytes) exceeds the ${maxBytes}-byte per-file limit`,
    );
  }
  if (st.size > remainingBytes) {
    throw new Error(`fs_picker_respond: total files size exceeds the ${maxBytes}-byte limit`);
  }
  return st;
}

/** Verify a trailing `showOpenFilePicker` entry is still a 0-byte regular file
 *  when previous entries consumed the full byte budget. */
function readZeroBytePickerFile(
  f: FsPickerFile,
  resolved: string,
  maxBytes: number,
): { file: FsPickerFile; bytes: number } {
  // Previous entries consumed the byte budget; verify a 0-byte regular file
  // without passing maxBytes: 0 to readBoundedRegularFile (positive integer).
  const totalLimitErr = () =>
    new Error(`fs_picker_respond: total files size exceeds the ${maxBytes}-byte limit`);
  const probe = readBoundedRegularFile(resolved, {
    maxBytes: 1,
    tool: "fs_picker_respond",
    noFollow: true,
    onTooLarge: totalLimitErr,
  });
  if (probe.length > 0) {
    throw totalLimitErr();
  }
  return {
    file: {
      ...f,
      contents: "",
      name: f.name ?? pathBasename(resolved),
    },
    bytes: 0,
  };
}

/** Validate a single `fs_picker_respond` entry and read its disk bytes when
 *  `api === "showOpenFilePicker"` and `path` is supplied. Enforces regular-file
 *  type + per-file and cumulative byte caps before reading. */
function readOpenPickerPath(
  workspaceRoot: string,
  f: FsPickerFile,
  remainingBytes: number,
  maxBytes: number,
): { file: FsPickerFile; bytes: number } {
  const resolved = resolveWorkspaceFsPath(workspaceRoot, f.path!);
  statOpenPickerFile(f, resolved, remainingBytes, maxBytes);
  if (remainingBytes <= 0) {
    return readZeroBytePickerFile(f, resolved, maxBytes);
  }
  let bytes: Buffer;
  try {
    bytes = readBoundedRegularFile(resolved, {
      maxBytes: Math.min(maxBytes, remainingBytes),
      tool: "fs_picker_respond",
      noFollow: true,
    });
  } catch (err) {
    throw new Error(
      `fs_picker_respond: failed to read \`path\` ${JSON.stringify(f.path)}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (bytes.length > maxBytes || bytes.length > remainingBytes) {
    throw new Error(
      `fs_picker_respond: \`path\` ${JSON.stringify(f.path)} exceeds the ${maxBytes}-byte limit`,
    );
  }
  return {
    file: {
      ...f,
      contents: bytes.toString("base64"),
      name: f.name ?? pathBasename(resolved),
    },
    bytes: bytes.length,
  };
}

/** Validate entry count, mutually-exclusive `path`/`contents`, and workspace
 *  confinement for every `fs_picker_respond` entry before any disk read. */
function validateFsPickerEntries(workspaceRoot: string, files: FsPickerFile[]): void {
  if (files.length > MAX_FS_PICKER_FILES) {
    throw new Error(
      `fs_picker_respond: \`files\` cannot contain more than ${MAX_FS_PICKER_FILES} entries (got ${files.length})`,
    );
  }
  for (const f of files) {
    if (f.path !== undefined && f.contents !== undefined) {
      throw new Error("fs_picker_respond: each file must pass exactly one of `path` or `contents`");
    }
    if (f.path === undefined && f.contents === undefined) {
      throw new Error("fs_picker_respond: each file must pass `path` or `contents`");
    }
    if (f.path !== undefined) {
      resolveWorkspaceFsPath(workspaceRoot, f.path);
    }
  }
}

/** Validate per-file and cumulative raw base64 + decoded sizes for an inline
 *  `fs_picker_respond` entry. */
function measureInlinePickerContents(
  contents: unknown,
  totalBytes: number,
  totalRawLen: number,
  maxBytes: number,
  maxTotalRawLen: number,
): { bytes: number; rawLen: number } {
  if (typeof contents !== "string") {
    throw new Error("fs_picker_respond: inline `contents` must be a base64 string");
  }
  // Reject excessively padded non-base64 input before Buffer.byteLength ignores it.
  const maxRawLen = Math.max(maxBytes * 2 + 16, 1024);
  if (contents.length > maxRawLen) {
    throw new Error(
      `fs_picker_respond: inline \`contents\` exceeds the ${maxBytes}-byte per-file limit`,
    );
  }
  if (totalRawLen + contents.length > maxTotalRawLen) {
    throw new Error(`fs_picker_respond: total files size exceeds the ${maxBytes}-byte limit`);
  }
  const size = Buffer.byteLength(contents, "base64");
  if (size > maxBytes) {
    throw new Error(
      `fs_picker_respond: inline \`contents\` (${size} bytes) exceeds the ${maxBytes}-byte per-file limit`,
    );
  }
  if (totalBytes + size > maxBytes) {
    throw new Error(`fs_picker_respond: total files size exceeds the ${maxBytes}-byte limit`);
  }
  return { bytes: size, rawLen: contents.length };
}

/** Validate and prepare `fs_picker_respond` file entries. Skips `readFileSync`
 *  for `showSaveFilePicker` (write target) and `showDirectoryPicker` (only
 *  basename is exposed as `.name`). Exported for unit tests. */
export function prepareFsPickerRespondFiles(
  workspaceRoot: string,
  api: FsPickerApi,
  files: FsPickerFile[],
  maxBytes: number = MAX_FS_PICKER_FILE_BYTES,
): FsPickerFile[] {
  validateFsPickerEntries(workspaceRoot, files);
  const prepared: FsPickerFile[] = [];
  const maxTotalRawLen = Math.max(maxBytes * 2 + files.length * 16, 1024);
  let totalBytes = 0;
  let totalRawLen = 0;
  for (const f of files) {
    if (f.contents !== undefined) {
      const measured = measureInlinePickerContents(
        f.contents,
        totalBytes,
        totalRawLen,
        maxBytes,
        maxTotalRawLen,
      );
      totalBytes += measured.bytes;
      totalRawLen += measured.rawLen;
      prepared.push(f);
      continue;
    }
    if (api === "showSaveFilePicker" || api === "showDirectoryPicker") {
      prepared.push(f);
      continue;
    }
    const read = readOpenPickerPath(workspaceRoot, f, maxBytes - totalBytes, maxBytes);
    totalBytes += read.bytes;
    prepared.push(read.file);
  }
  return prepared;
}

/**
 * Dialog / permission / file-system-picker policy tools: set_dialog_policy /
 * set_permission_policy / set_fs_picker_policy / fs_picker_respond. Split out of
 * `session-policy-tools` by cohesive family (RFC 0004 P3 / D3 SRP); registered
 * through the shared `ToolHost` seam in the same source order. The host owns the
 * closures (register / gate / entry / workspace).
 */
export function registerSessionDialogPermissionTools(
  host: RegisterHost & GateHost & SessionHost & ConfigHost & ServerServicesHost,
): void {
  const { z, register, gateCheck, entryFor, workspace } = host;

  const askHumanGate = (
    tool: string,
    current: PolicyShape,
    next: PolicyShape,
    supportedKeys: readonly string[],
  ) => askHumanPolicyGate(gateCheck, tool, current, next, supportedKeys);

  register(
    "set_dialog_policy",
    {
      capability: "action",
      description:
        'Change at runtime how the session handles `alert`, `confirm`, `prompt` and `beforeunload` dialogs. Without a policy a dialog blocks every later browser event and the session deadlocks. Modes:\n  - "accept": accept every dialog (prompts answer with an empty string).\n  - "dismiss": dismiss every dialog.\n  - "accept-prompt-with": accept; prompts answer with `text` (required), alert and confirm just accept.\n  - "raise" (default): dismiss the dialog so the page never deadlocks, and make the next action return `ok:false` with `failure:{source:"app"}` and a hint to set dialogPolicy, so a dialog cannot change app state unnoticed.\nPersists across navigation. The initial policy comes from `open_session({dialogPolicy})`; this replaces it and returns the resolved policy. Fired dialogs appear on `ActionResult.dialogs[]`.',
      inputSchema: {
        mode: z
          .enum(["accept", "dismiss", "raise", "accept-prompt-with"])
          .describe(
            'Dialog handling: "accept", "dismiss", "accept-prompt-with" (needs `text`) or "raise" (default).',
          ),
        text: z
          .string()
          .optional()
          .describe(
            'Required when mode="accept-prompt-with" — the answer text to send for prompts. Ignored for other modes.',
          ),
        ...SESSION_ARG,
      },
    },
    async (args) => {
      const g = gateCheck("set_dialog_policy");
      if (g) return g;
      const e = await entryFor(args.session);
      try {
        if (args.mode === "accept-prompt-with" && typeof args.text !== "string") {
          throw new Error('set_dialog_policy: mode "accept-prompt-with" requires `text`');
        }
        const next: DialogPolicy =
          args.mode === "accept-prompt-with"
            ? { mode: "accept-prompt-with", text: args.text }
            : { mode: args.mode };
        const resolved = e.dialog.set(next);
        const tokensEstimate = estimateTokens(JSON.stringify(resolved));
        return jsonResult({ ok: true, session: e.id, policy: resolved, tokensEstimate });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  register(
    "set_permission_policy",
    {
      capability: "action",
      description:
        'Change at runtime how the session answers page permission requests (camera, microphone, geolocation, notifications, clipboard, sensors and more; the names are under `perPermission`). Use `grant_permissions` for a plain bulk grant and `permission_state` to read what is granted. The initial policy comes from `open_session({permissionPolicy})`; this replaces it, persists across navigation and returns the resolved policy. Modes:\n  - "allow": pre-grant through CDP; the page sees a granted permission.\n  - "deny": pre-deny; the page sees a denied permission (`NotAllowedError`).\n  - "raise" (default): deny, record the request, and make the next ActionResult `ok:false` with `failure:{source:"app"}` and a hint to set permissionPolicy. The page never deadlocks and a request cannot change app state unnoticed.\n  - "ask-human": the server waits for a human answer from the DevTools `browxai-…` console context (see `await_human`; page scripts cannot answer), then allows or denies.\nLeaving `ask-human` (through `mode` or `perPermission`) is refused with `requiredCapability:"human-gate-override"` unless the operator enabled that capability (off by default); changes that keep it are accepted. Fired requests appear on `ActionResult.permissionRequests[]`.',
      inputSchema: {
        mode: z
          .enum(["allow", "deny", "raise", "ask-human"])
          .describe('Policy mode: "allow", "deny", "raise" (default) or "ask-human".'),
        perPermission: z
          .record(z.string(), z.enum(["allow", "deny", "raise", "ask-human"]))
          .optional()
          .describe(
            "Per-permission overrides of `mode`, keyed by permission name: camera, microphone, geolocation, notifications, clipboard-read, clipboard-write, midi, midi-sysex, payment-handler, background-sync, accelerometer, gyroscope, magnetometer. Unknown names are rejected.",
          ),
        ...SESSION_ARG,
      },
    },
    async (args) => {
      const g = gateCheck("set_permission_policy");
      if (g) return g;
      const e = await entryFor(args.session);
      try {
        const next: PermissionPolicy = {
          mode: args.mode,
          ...(args.perPermission
            ? {
                perPermission: args.perPermission,
              }
            : {}),
        };
        const cur = e.permission.current();
        const refused = askHumanGate(
          "set_permission_policy",
          { mode: cur.mode, overrides: cur.perPermission },
          { mode: next.mode, overrides: next.perPermission },
          SUPPORTED_PERMISSIONS,
        );
        if (refused) return refused;
        // Resolve the Playwright context before mutating policy state so a
        // non-Playwright or closed session never leaves an ok:false call with
        // modified state.
        const pwContext = e.mode !== "attached" ? requirePlaywright(e.session).context : null;
        const resolved = e.permission.set(next);
        // Re-apply the CDP baseline on owned sessions only so attached
        // sessions keep unrelated browser tabs' existing permissions.
        if (pwContext) {
          await applyPermissionCdpBaseline(pwContext, e.permission).catch(() => undefined);
        }
        const warnings: string[] = [];
        if (e.mode === "attached") warnings.push(BYOB_PERMISSION_WARNING);
        const tokensEstimate = estimateTokens(JSON.stringify(resolved));
        const body: Record<string, unknown> = {
          ok: true,
          session: e.id,
          policy: resolved,
          tokensEstimate,
        };
        if (warnings.length) body.warnings = warnings;
        return jsonResult(body);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  register(
    "set_fs_picker_policy",
    {
      capability: "action",
      description:
        'Change at runtime how the session answers File System Access picker calls (`showOpenFilePicker`, `showSaveFilePicker`, `showDirectoryPicker`). Without a policy a headless page deadlocks on the picker. The initial policy comes from `open_session({fsPickerPolicy})`; this replaces it, persists across navigation and returns the resolved policy. Modes:\n  - "allow": the page gets synthetic file handles built from files you stage with `fs_picker_respond` (stage them first or in parallel; the queue is per API). Save pickers write to the staged `path`; open pickers read `contents` or `path`. The directory picker returns a handle with only `.name`.\n  - "deny": the picker throws `NotAllowedError`.\n  - "raise" (default): throw `NotAllowedError`, record the call, and make the next ActionResult `ok:false` with `failure:{source:"app"}` and a hint to set fsPickerPolicy.\n  - "ask-human": the server waits for the human\'s file list from the DevTools `browxai-…` console context (see `await_human`; page scripts cannot answer), then resolves with it or denies.\nLeaving `ask-human` (through `mode` or `perAPI`) is refused with `requiredCapability:"human-gate-override"` unless the operator enabled that capability (off by default), so the agent cannot switch to `allow` and answer itself. Changes that keep it are accepted. Fired pickers appear on `ActionResult.fsPickerRequests[]`.',
      inputSchema: {
        mode: z
          .enum(["allow", "deny", "raise", "ask-human"])
          .describe('Policy mode: "allow", "deny", "raise" (default) or "ask-human".'),
        perAPI: z
          .record(z.string(), z.enum(["allow", "deny", "raise", "ask-human"]))
          .optional()
          .describe(
            "Per-picker overrides of `mode`, keyed by showOpenFilePicker, showSaveFilePicker or showDirectoryPicker. Unknown keys are rejected.",
          ),
        ...SESSION_ARG,
      },
    },
    async (args) => {
      const g = gateCheck("set_fs_picker_policy");
      if (g) return g;
      const e = await entryFor(args.session);
      try {
        const next: FsPickerPolicy = {
          mode: args.mode,
          ...(args.perAPI
            ? {
                perAPI: args.perAPI,
              }
            : {}),
        };
        const cur = e.fsPicker.current();
        const refused = askHumanGate(
          "set_fs_picker_policy",
          { mode: cur.mode, overrides: cur.perAPI },
          { mode: next.mode, overrides: next.perAPI },
          SUPPORTED_FS_PICKER_APIS,
        );
        if (refused) return refused;
        const resolved = e.fsPicker.set(next);
        const tokensEstimate = estimateTokens(JSON.stringify(resolved));
        return jsonResult({ ok: true, session: e.id, policy: resolved, tokensEstimate });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  register(
    "fs_picker_respond",
    {
      capability: "file-io",
      description:
        'Stage files for the next File System Access picker call, for use with `set_fs_picker_policy({mode:"allow"})` or a `perAPI` override. The queue is per API: files staged for `showSaveFilePicker` do not satisfy `showOpenFilePicker`. Each file is inline `{contents, name?, mimeType?}` (base64) or workspace-rooted `{path}` (inside `$BROWX_WORKSPACE` only). For `showSaveFilePicker` the supplied `path` is where the page\'s `createWritable()` writes land (`write()`, `truncate()` and `close()` persist there). For `showOpenFilePicker` the server reads `path` once, at this call, and inlines the bytes. Returns `{ok, session, queued:{api, fileCount}, tokensEstimate}`. Requires the `file-io` capability (off by default).',
      inputSchema: {
        api: z
          .enum(SUPPORTED_FS_PICKER_APIS)
          .describe(
            "The picker API this response is for. Must match the call the page will make next.",
          ),
        files: z
          .array(
            z.object({
              path: z
                .string()
                .optional()
                .describe(
                  "Workspace-rooted file path. Mutually exclusive with `contents`. For save-pickers: write destination. For open-pickers: source file bytes are inlined at respond-time. For directory-picker: basename becomes the handle's `.name`.",
                ),
              contents: z
                .string()
                .optional()
                .describe(
                  "base64 file content. Mutually exclusive with `path`. Open-picker only — for save-pickers the writable stream needs a destination path, not source bytes.",
                ),
              name: z
                .string()
                .optional()
                .describe(
                  'Filename presented to the page when `contents` is used. Default `"browxai-virtual"`. Ignored when `path` is used (basename of `path` is taken).',
                ),
              mimeType: z
                .string()
                .optional()
                .describe(
                  'MIME type for the synthetic `File` exposed to the page. Default `"application/octet-stream"`.',
                ),
            }),
          )
          .max(MAX_FS_PICKER_FILES)
          .describe(
            "Files to hand back to the page. `showSaveFilePicker` consumes only the first entry; `showOpenFilePicker` consumes all (the page sees an Array<FileSystemFileHandle>); `showDirectoryPicker` consumes only the first entry and reads its basename as the directory `.name`.",
          ),
        ...SESSION_ARG,
      },
    },
    async (args) => {
      const g = gateCheck("fs_picker_respond");
      if (g) return g;
      const e = await entryFor(args.session);
      try {
        const api = args.api;
        let prepared = prepareFsPickerRespondFiles(workspace.root, api, args.files);
        // A directory handle carries only a name: queue the path's basename with it.
        if (api === "showDirectoryPicker") {
          prepared = prepared.map((f) =>
            f.path === undefined ? f : { ...f, name: pathBasename(f.path) },
          );
        }
        e.fsPicker.pushResponse(api, prepared);
        const body = {
          ok: true,
          session: e.id,
          queued: { api, fileCount: prepared.length },
          tokensEstimate: estimateTokens(JSON.stringify({ api, fileCount: prepared.length })),
        };
        return jsonResult(body);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
