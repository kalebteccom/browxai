// The policy half of `open_session`: gate the arguments that need a capability
// beyond the tool's own, parse the four policy arguments, then run the
// `ask-human` reopen gate over them. Split out of the lifecycle tools so the
// handler stays a short sequence and this stays one reason to change.

import { parseDialogPolicyArg, type DialogPolicy } from "../session/dialog.js";
import { parsePermissionPolicyArg, type PermissionPolicy } from "../session/permission.js";
import { parseNotificationPolicyArg, type NotificationPolicy } from "../session/notification.js";
import { parseFsPickerPolicyArg, type FsPickerPolicy } from "../session/fs-picker.js";
import type { HeldAskHuman } from "../session/registry.js";
import { askHumanReopenGate } from "./ask-human-gate.js";
import type { GateHost, ToolResponse } from "./host.js";
import { harWritesBodies } from "../page/har.js";
import { fileReadGate, fileWriteGate } from "./file-write-gate.js";
import { errorResult } from "./json-result.js";

/** The parsed policy bundle `open_session` threads into `registry.get`. */
export interface ParsedOpenSessionPolicies {
  dialogPolicy?: DialogPolicy;
  permissionPolicy?: PermissionPolicy;
  notificationPolicy?: NotificationPolicy;
  fsPickerPolicy?: FsPickerPolicy;
}

/** The four optional policy args as the tool receives them. */
export interface OpenSessionPolicyArgs {
  dialogPolicy?: string | DialogPolicy;
  permissionPolicy?: string | PermissionPolicy;
  notificationPolicy?: string | NotificationPolicy;
  fsPickerPolicy?: string | FsPickerPolicy;
  /** `har.content`: `embed` / `attach` write bodies to disk and need
   *  `network-body`, as on `start_har`. */
  harContent?: "embed" | "attach" | "omit";
  /** Set when the call seeds the new session's state (`storageState`, or a
   *  saved `authState` slot) or answers its requests from recorded HARs
   *  (`hars`). Each changes what the page sees, as `inject_storage_state`,
   *  `auth_load` and `route` do, so each needs `action`. Workspace path reads
   *  (`storageStatePath`, `hars`) also need `file-io`. */
  seeds?: {
    storageState: boolean;
    storageStatePath?: boolean;
    authState?: boolean;
    hars: boolean;
  };
  /** Set when the new session records to a workspace file for its lifetime: a
   *  HAR (`har`) or a video (`recordVideo`). Both need `file-io`. */
  records?: { har: boolean; video: boolean };
}

/** The `action` refusal for an argument that seeds the new session, or null. */
function seedingRefusal(
  gateCheck: GateHost["gateCheck"],
  seeds: OpenSessionPolicyArgs["seeds"],
): ToolResponse | null {
  if (seeds?.storageState) {
    const reason = "`storageState` writes cookies and storage into the new session";
    const refused = gateCheck("open_session", ["action"], reason);
    if (refused) return refused;
  }
  if (seeds?.authState) {
    const reason = "`authState` writes a saved slot's cookies and storage into the new session";
    const refused = gateCheck("open_session", ["action"], reason);
    if (refused) return refused;
  }
  if (seeds?.hars) {
    const reason = "`hars` answers the new session's requests from recorded responses";
    const refused = gateCheck("open_session", ["action"], reason);
    if (refused) return refused;
  }
  if (seeds?.storageStatePath) {
    const refused = fileReadGate(gateCheck, "open_session", "a `storageState` file");
    if (refused) return refused;
  }
  if (seeds?.hars) {
    return fileReadGate(gateCheck, "open_session", "recorded `hars` files");
  }
  return null;
}

/** The `file-io` refusal for an argument that records to a file, or null. */
function recordingRefusal(
  gateCheck: GateHost["gateCheck"],
  records: OpenSessionPolicyArgs["records"],
): ToolResponse | null {
  if (records?.har) {
    const refused = fileWriteGate(gateCheck, "open_session", "the `har` recording as a file");
    if (refused) return refused;
  }
  if (records?.video) {
    return fileWriteGate(gateCheck, "open_session", "the `recordVideo` recording as a file");
  }
  return null;
}

/** Parse the four optional policy args. Throws on a malformed policy string. */
function parseOpenSessionPolicies(args: OpenSessionPolicyArgs): ParsedOpenSessionPolicies {
  return {
    dialogPolicy: args.dialogPolicy ? parseDialogPolicyArg(args.dialogPolicy) : undefined,
    permissionPolicy: args.permissionPolicy
      ? parsePermissionPolicyArg(args.permissionPolicy)
      : undefined,
    notificationPolicy: args.notificationPolicy
      ? parseNotificationPolicyArg(args.notificationPolicy)
      : undefined,
    fsPickerPolicy: args.fsPickerPolicy ? parseFsPickerPolicyArg(args.fsPickerPolicy) : undefined,
  };
}

/** Parse the policy args into the bundle `open_session` opens with, or the
 *  refusal to return instead: the `action` refusal for a state-seeding argument
 *  on a server without it, the `network-body` refusal for a HAR that would
 *  write bodies, the `file-io` refusal for a HAR or video recording, a structured `ok:false` for a malformed policy, or
 *  the `human-gate-override` refusal when a name that held `ask-human` when it
 *  last closed would reopen with a policy that moves a held key off it. Nothing
 *  has launched yet when this runs. */
export function resolveOpenSessionPolicies(
  gateCheck: GateHost["gateCheck"],
  session: string,
  held: HeldAskHuman | undefined,
  args: OpenSessionPolicyArgs,
): { ok: true; policies: ParsedOpenSessionPolicies } | { ok: false; response: ToolResponse } {
  const seeding = seedingRefusal(gateCheck, args.seeds);
  if (seeding) return { ok: false, response: seeding };
  if (harWritesBodies(args.harContent)) {
    const reason = `har.content "${args.harContent}" writes request and response bodies to disk`;
    const bodies = gateCheck("open_session", ["network-body"], reason);
    if (bodies) return { ok: false, response: bodies };
  }
  const recording = recordingRefusal(gateCheck, args.records);
  if (recording) return { ok: false, response: recording };
  let policies: ParsedOpenSessionPolicies;
  try {
    policies = parseOpenSessionPolicies(args);
  } catch (err) {
    return { ok: false, response: errorResult(err) };
  }
  const refused = askHumanReopenGate(gateCheck, session, held, {
    permission: policies.permissionPolicy,
    notification: policies.notificationPolicy,
    fsPicker: policies.fsPickerPolicy,
  });
  return refused ? { ok: false, response: refused } : { ok: true, policies };
}
