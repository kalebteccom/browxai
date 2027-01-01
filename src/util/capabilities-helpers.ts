// Capability vocabulary type, startup warning table, and confirm-hook policy
// helpers for `src/util/capabilities.ts`. Leaf module with zero imports.

export type Capability =
  | "read"
  | "navigation"
  | "action"
  | "human"
  | "eval"
  | "byob-attach"
  | "file-io"
  | "network-body"
  | "clipboard"
  | "secrets"
  | "extensions"
  | "stealth"
  | "captcha"
  | "credentials"
  | "device-emulation"
  | "diagnostics"
  | "canvas"
  | "replay"
  | "native-device"
  | "native-desktop"
  | "native-secrets"
  | "self-approval"
  | "human-gate-override"
  | "operator-channel"
  | "live-view";

/** Runtime context the few dynamic capability warnings need to render their
 *  string (the static ones ignore it). `provider` feeds the `credentials`
 *  warning; `retentionDays` feeds the `diagnostics` warning. */
export interface CapabilityWarningContext {
  /** The resolved credentials backend name (for the `credentials` warning). */
  credentialsProvider: string;
  /** Resolved diagnostics retention window in days (for the `diagnostics` warning). */
  diagnosticsRetentionDays: number;
}

/** One row of the off-by-default-capability warning table: the capability it
 *  belongs to and either a static warning string or a renderer that closes over
 *  the runtime context (provider name / retention window). */
export interface CapabilityWarning {
  capability: Capability;
  /** The one-time warning text. A function for the two warnings that
   *  interpolate runtime values; a string for the rest. server.ts passes the
   *  text to `log.warn`, which adds the `browxai:` prefix. */
  message: string | ((ctx: CapabilityWarningContext) => string);
}

/**
 * The off-by-default-capability startup warning table (the data behind the
 * formerly ~95 lines of per-capability `if (caps.enabled.has(...)) log.warn(...)`
 * blocks in server.ts). server.ts iterates this in order, emitting one loud
 * `log.warn(message)` per ENABLED capability, once per startup, in table order.
 * Each message is one or two short sentences: what the capability lets an agent
 * do, and how to turn it off. Keeping the data here (next to the
 * `Capability` vocabulary) leaves server.ts pure composition/wiring.
 *
 * NOTE: ordering is load-bearing; the rows appear in the same sequence the
 * inline blocks emitted them, so the startup log reads identically. The two
 * dynamic rows (`credentials`, `diagnostics`) render from the runtime context;
 * the `diagnostics` row's side effects (root creation + retention sweep) stay in
 * server.ts and run AFTER the warning, exactly as before.
 */
export const CAPABILITY_WARNINGS: readonly CapabilityWarning[] = [
  {
    capability: "eval",
    message:
      "eval is on: eval_js and poll_eval run any script in the page. Remove eval from BROWX_CAPABILITIES to turn it off.",
  },
  {
    capability: "byob-attach",
    message:
      "byob-attach is on: the agent can attach to a browser or app you already run, with your real cookies and logins. Remove byob-attach from BROWX_CAPABILITIES to turn it off.",
  },
  {
    capability: "network-body",
    message:
      "network-body is on: network_body returns full response bodies, which can hold tokens and personal data. Remove network-body from BROWX_CAPABILITIES to turn it off.",
  },
  {
    capability: "secrets",
    message:
      "secrets is on: register_secret keeps values out of tool output and types the real value into the page, but screenshots are not masked. Remove secrets from BROWX_CAPABILITIES to turn it off.",
  },
  {
    capability: "credentials",
    message: (ctx) =>
      `credentials is on: get_totp and get_credential run the "${ctx.credentialsProvider}" password manager CLI. Remove credentials from BROWX_CAPABILITIES to turn it off.`,
  },
  {
    capability: "extensions",
    message:
      "extensions is on: extensions_install loads Chromium extensions that can read every page in the session. Remove extensions from BROWX_CAPABILITIES to turn it off.",
  },
  {
    capability: "stealth",
    message:
      "stealth is on: sessions hide signs of automation from pages, which some sites forbid in their terms. Remove stealth from BROWX_CAPABILITIES to turn it off.",
  },
  {
    capability: "device-emulation",
    message:
      "device-emulation is on: emulate_bluetooth, emulate_usb and emulate_hid make pages see devices that do not exist. Remove device-emulation from BROWX_CAPABILITIES to turn it off.",
  },
  {
    capability: "canvas",
    message:
      "canvas is on: canvas_capture reads canvas pixels and gesture_chain sends scripted pointer input. Remove canvas from BROWX_CAPABILITIES to turn it off.",
  },
  {
    capability: "replay",
    message:
      "replay is on: start_recording({replay}) writes a .browx file with page DOM, network and console, as sensitive as the session. Remove replay from BROWX_CAPABILITIES to turn it off.",
  },
  {
    capability: "native-device",
    message:
      "native-device is on: ios-app and android-app sessions can install apps, launch them and send OS-level input. Remove native-device from BROWX_CAPABILITIES to turn it off.",
  },
  {
    capability: "native-desktop",
    message:
      "native-desktop is on: macos-app, windows-app and linux-app sessions read and act on the desktop apps you allow, with OS-level input. Remove native-desktop from BROWX_CAPABILITIES to turn it off.",
  },
  {
    capability: "native-secrets",
    message:
      "native-secrets is on: android-app and ios-app sessions may type a registered secret named in BROWX_NATIVE_SECRET_NAMES into a verified password field, and the screen and the device link are not masked. Remove native-secrets from BROWX_CAPABILITIES to turn it off.",
  },
  {
    capability: "self-approval",
    message:
      "self-approval is on: approve_actions lets the agent approve the confirmation prompts that hold its own actions. Remove self-approval from BROWX_CAPABILITIES to turn it off.",
  },
  {
    capability: "human-gate-override",
    message:
      "human-gate-override is on: the agent can set permission, file-picker and notification policies to allow without asking you. Remove human-gate-override from BROWX_CAPABILITIES to turn it off.",
  },
  {
    capability: "operator-channel",
    message:
      "operator-channel is on: when the operator socket is set, human prompts go to the host daemon and only its answers count. Remove operator-channel from BROWX_CAPABILITIES to turn it off.",
  },
  {
    capability: "live-view",
    message:
      "live-view is on: the host daemon can stream the browser screen to the operator, and secret masking does not cover pixels. Remove live-view from BROWX_CAPABILITIES to turn it off.",
  },
  {
    capability: "captcha",
    message:
      "captcha is on: solve_captcha sends challenges to the third-party service in BROWX_CAPTCHA_PROVIDER, which some sites forbid. Remove captcha from BROWX_CAPABILITIES to turn it off.",
  },
  {
    capability: "diagnostics",
    message: (ctx) =>
      `diagnostics is on: tool calls are logged under $BROWX_WORKSPACE/diagnostics for ${ctx.diagnosticsRetentionDays} days, with sensitive arguments hashed. Remove diagnostics from BROWX_CAPABILITIES to turn it off.`,
  },
];

/** Confirm-required policy. Each name corresponds to a runtime hook (see
 *  src/policy/confirm.ts). Default: `navigate_off_allowlist,byob_action,
 *  native_device_app,native_desktop_app`. The first acts when
 *  `BROWX_ALLOWED_ORIGINS` is set, the second in a session whose mode is
 *  `attached`, the third in an `ios-app` session on a real iPhone
 *  (`BROWX_IOS_TARGET=device`) or an `android-app` session on an allowlisted
 *  physical Android device (`BROWX_ANDROID_DEVICE_ALLOWLIST`), the fourth in a
 *  desktop-app session (`macos-app`, `windows-app`, `linux-app`) on an app off
 *  BROWX_DESKTOP_APPS or on the built-in high-reach list. `native_secret_type`
 *  is not a default: a blind secret fill on a real phone always asks a person,
 *  and listing the hook makes an emulator or simulator ask too. */
export type ConfirmHook =
  | "navigate_off_allowlist"
  | "file_download"
  | "file_upload"
  | "byob_action"
  | "native_device_app"
  | "native_desktop_app"
  | "native_secret_type";

export const ALL_CONFIRM_HOOKS: readonly ConfirmHook[] = [
  "navigate_off_allowlist",
  "file_download",
  "file_upload",
  "byob_action",
  "native_device_app",
  "native_desktop_app",
  "native_secret_type",
];

const DEFAULT_CONFIRM_HOOKS: readonly ConfirmHook[] = [
  "navigate_off_allowlist",
  "byob_action",
  "native_device_app",
  "native_desktop_app",
];

/** Default hooks whose absence makes the server stricter, so leaving one out
 *  of a custom list needs no warning, and a saved config layer may remove one
 *  but never add one the environment left out (`config-ceiling.ts`). Without
 *  `native_device_app` an app off the device app allowlist (`BROWX_IOS_DEVICE_APPS`
 *  or `BROWX_ANDROID_DEVICE_APPS`) refuses on a physical phone with no prompt.
 *  Without `native_desktop_app` a desktop session on an app off
 *  BROWX_DESKTOP_APPS, or on a high-reach app, refuses with no prompt. */
export const STRICTER_WHEN_ABSENT: readonly ConfirmHook[] = [
  "native_device_app",
  "native_desktop_app",
];

/** Hooks the parser accepts that no tool consults yet. */
const RESERVED_CONFIRM_HOOKS: readonly ConfirmHook[] = ["file_download", "file_upload"];

/** What stops being held when a default hook is left out of the list. */
const DEFAULT_HOOK_ABSENT: Record<string, string> = {
  navigate_off_allowlist:
    "a navigation off the allowed-origins list proceeds with a log line and no prompt",
  byob_action: "attached sessions run without a hold",
};

export function resolveConfirmHooks(
  env: NodeJS.ProcessEnv = process.env,
): ReadonlySet<ConfirmHook> {
  const raw = env.BROWX_CONFIRM_REQUIRED?.trim();
  if (!raw) return new Set(DEFAULT_CONFIRM_HOOKS);
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length === 0) return new Set(DEFAULT_CONFIRM_HOOKS);
  const unknown = list.filter((h) => !ALL_CONFIRM_HOOKS.includes(h as ConfirmHook));
  if (unknown.length) {
    throw new Error(
      `BROWX_CONFIRM_REQUIRED: unknown ${unknown.length === 1 ? "hook" : "hooks"} ${unknown.map((u) => JSON.stringify(u)).join(", ")}. ` +
        `Valid: ${ALL_CONFIRM_HOOKS.join(", ")}. Fix the spelling or remove the entry, then restart the server.`,
    );
  }
  return new Set(list as ConfirmHook[]);
}

/**
 * Warnings for a resolved confirm-hook set. `BROWX_CONFIRM_REQUIRED` replaces
 * the default set, so a list written to add a hook also removes the defaults it
 * leaves out, and a reserved name holds nothing. Both are legal and both are
 * said out loud at startup. The default set gives no warning.
 */
export function confirmHookWarnings(hooks: ReadonlySet<ConfirmHook>): string[] {
  const warnings: string[] = [];
  for (const hook of RESERVED_CONFIRM_HOOKS) {
    if (!hooks.has(hook)) continue;
    warnings.push(
      `BROWX_CONFIRM_REQUIRED: "${hook}" is accepted and reserved. No tool consults it yet, so it holds nothing.`,
    );
  }
  for (const hook of DEFAULT_CONFIRM_HOOKS) {
    if (hooks.has(hook) || STRICTER_WHEN_ABSENT.includes(hook)) continue;
    const kept = [...hooks, hook].join(",");
    warnings.push(
      `BROWX_CONFIRM_REQUIRED replaces the default set, and "${hook}" is not in the list: ${DEFAULT_HOOK_ABSENT[hook]}. ` +
        `To keep it, set BROWX_CONFIRM_REQUIRED=${kept}.`,
    );
  }
  return warnings;
}
