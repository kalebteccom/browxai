// The refusals the desktop-app engines raise (RFC 0016). Every message starts
// with a stable code, so a caller matches on the code and a person reads the
// rest. The codes RFC 0016 names are listed first; the ones after them fill
// places the RFC leaves open, and each says what it refuses.

/** Codes RFC 0016 names. `<kind>-os-unsupported` and `<kind>-helper-missing`
 *  take the engine kind as their prefix. */
export const DESKTOP_CODES = {
  notAllowlisted: "desktop-app-not-allowlisted",
  notFrontmost: "desktop-target-not-frontmost",
  /** The target app is frontmost, but the session's locked window is not its
   *  key and frontmost window (or the helper could not tell which window is). */
  windowNotFrontmost: "desktop-target-window-not-frontmost",
  /** `desktop_window_focus` asked the OS to focus the window, and the key
   *  window did not move to it within the bounded wait. */
  windowFocusFailed: "desktop-window-focus-failed",
  pointNotInTarget: "desktop-point-not-in-target",
  humanActive: "desktop-human-active",
  rateLimit: "desktop-rate-limit",
  leased: "desktop-app-leased",
  stopped: "desktop-stopped-by-operator",
  focusMoved: "desktop-focus-moved",
  secureField: "desktop-secure-field",
  staleElement: "stale-element",
  macosNotTrusted: "macos-app-not-trusted",
  macosNoScreenRecording: "macos-app-no-screen-recording",
  macosSecureInput: "macos-app-secure-input",
  windowsFocusDenied: "windows-app-focus-denied",
  windowsElevatedTarget: "windows-app-elevated-target",
  linuxNoAccessibility: "linux-app-no-accessibility",
  linuxNoX11: "linux-app-no-x11",
  linuxX11IdleUnavailable: "linux-app-x11-idle-unavailable",
  linuxWaylandUnsupported: "linux-app-wayland-unsupported",
  linuxWaylandForegroundUnavailable: "linux-app-wayland-foreground-unavailable",
  linuxWaylandIdleUnavailable: "linux-app-wayland-idle-unavailable",
  linuxPortalUnavailable: "linux-app-portal-unavailable",
  linuxPortalDenied: "linux-app-portal-denied",
  linuxPortalError: "linux-app-portal-error",
  linuxNoAtspiBus: "linux-app-no-atspi-bus",
  linuxActionUnsupported: "linux-app-action-unsupported",
  linuxCaptureFailed: "linux-app-capture-failed",
  linuxUnsupportedMethod: "linux-app-unsupported-method",
} as const;

/** Codes for cases RFC 0016 does not name. */
export const DESKTOP_EXTRA_CODES = {
  /** An entry in BROWX_DESKTOP_APPS does not parse in this OS's form. The whole
   *  list is refused: a typo must not narrow or widen it silently. */
  listInvalid: "desktop-app-list-invalid",
  /** BROWX_DESKTOP_APP names an app that is not on BROWX_DESKTOP_APPS. */
  defaultNotListed: "desktop-app-default-not-listed",
  /** The list has several entries and BROWX_DESKTOP_APP names none of them. */
  noTarget: "desktop-app-no-target",
  /** The target app is not running, and a session never starts one unasked. */
  notRunning: "desktop-app-not-running",
  /** Several running instances of the target app, and nothing picks one. */
  ambiguous: "desktop-app-ambiguous",
  /** An app on the built-in high-reach list that the operator did not list. */
  highReach: "desktop-app-high-reach",
  /** Browxai's own app, its helper or any other id in its family on the
   *  built-in block list. Refused for every verb, listed or not: a session on
   *  the companion window could click its own settings. */
  selfApp: "desktop-app-self",
  /** Any other entry on the built-in block list (System Settings, the OS's
   *  authentication and consent dialogs). Refused for every verb before any
   *  prompt or allowlist check, listed or not. */
  permabanned: "desktop-app-permabanned",
  /** A session open or launch that needs a person, refused because nobody was asked. */
  needsPerson: "desktop-app-needs-person",
  /** Another desktop prompt is already pending in this daemon (RFC 0025 section 1.3). */
  promptBusy: "desktop-app-prompt-busy",
  /** Three denials for the same app within 10 minutes block further prompts for 10 minutes. */
  promptCooldown: "desktop-app-prompt-cooldown",
  /** A limit or budget variable that is not a whole number. */
  settingInvalid: "desktop-setting-invalid",
  /** The helper speaks a different protocol version. */
  protocolMismatch: "desktop-helper-protocol-mismatch",
  /** The helper did not answer within the call's timeout. */
  helperTimeout: "desktop-helper-timeout",
  /** The connection to the helper closed with calls pending. */
  helperClosed: "desktop-helper-closed",
  /** A malformed frame from the helper. */
  helperProtocol: "desktop-helper-protocol-error",
  /** A tool argument that is not an app identity in this OS's form. */
  idInvalid: "desktop-app-id-invalid",
  /** No window of the target app matches the selector. */
  windowNotFound: "desktop-window-not-found",
  /** The macOS helper could not read the target app's windows from
   *  Accessibility. The message names the AXError and the pid. Never an empty
   *  window list. */
  axError: "desktop-ax-error",
  /** The helper already serves its maximum number of connections. */
  helperBusy: "desktop-helper-busy",
  /** No signed release artifact is pinned for this OS and architecture yet. */
  helperNotPublished: "desktop-helper-not-published",
  /** Installed or downloaded helper SHA-256 or byte length disagrees with its pin. */
  helperDigestMismatch: "desktop-helper-digest-mismatch",
  /** Windows desktop helper binary failed Authenticode signature verification. */
  helperSignatureInvalid: "desktop-helper-signature-invalid",
  /** Helper pin metadata is malformed (for example non-HTTPS URL or bad hash). */
  helperInvalidPin: "desktop-helper-invalid-pin",
  /** Helper binary or install directory failed ownership or permission checks. */
  helperUnsafePath: "desktop-helper-unsafe-path",
  /** An input or lifecycle method was called on a read-only desktop build. */
  inputNotBuilt: "desktop-input-not-built",
  /** Window capture is not built in this read-only desktop build. */
  captureNotBuilt: "desktop-capture-not-built",
  /** Windows UIA COM or Win32 error in the helper. */
  windowsUiaError: "windows-app-uia-error",
  /** Windows window capture failure (minimized, occluded, or GDI/WGC error). */
  windowsCaptureFailed: "windows-app-capture-failed",
  /** Windows named pipe creation or transport error. */
  windowsPipeError: "windows-app-pipe-error",
  /** Connecting client SID did not match the helper's user SID. */
  windowsClientSidMismatch: "windows-app-client-sid-mismatch",
  /** The helper socket path failed POSIX owner/mode/symlink safety checks. */
  socketUnsafe: "desktop-helper-socket-unsafe",
  /** The element does not list the Accessibility action, or its value is not
   *  settable. The one helper error a macOS session may answer with a pointer
   *  or typed fallback. */
  actionUnsupported: "desktop-action-unsupported",
  /** The element lists the action but the call failed (a busy or hung app, an
   *  element that went away). On macOS it never falls back to the pointer or
   *  keys; the Windows helper still reports a missing UIA pattern this way. */
  actionFailed: "desktop-action-failed",
  /** The macOS helper could not write the web accessibility tree journal, so
   *  it changed nothing: a flag is only ever set once its prior value is on
   *  disk (RFC 0021 section 4.3). */
  axTreeJournalFailed: "desktop-ax-tree-journal-failed",
} as const;

/** Machine-readable facts a refusal carries next to its text. The text may be
 *  shown to a person and names no identity; the identity rides here. */
export type DesktopRefusalDetail = Readonly<Record<string, string | number | boolean>>;

export class DesktopError extends Error {
  readonly code: string;
  readonly detail?: DesktopRefusalDetail;
  constructor(code: string, detail: string, facts?: DesktopRefusalDetail) {
    super(`${code}: ${detail}`);
    this.name = "DesktopError";
    this.code = code;
    if (facts) this.detail = facts;
  }
}

/** Rebuild a refusal from its code and its full message (which already starts
 *  with the code), so the code is not repeated. */
export function refusalFrom(
  code: string,
  message: string,
  facts?: DesktopRefusalDetail,
): DesktopError {
  const prefix = `${code}: `;
  return new DesktopError(
    code,
    message.startsWith(prefix) ? message.slice(prefix.length) : message,
    facts,
  );
}
