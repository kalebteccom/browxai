// The desktop-app vocabulary RFC 0016's three engines share: `macos-app`,
// `windows-app` and `linux-app`. A tree node, a window, an app, the driver port
// one helper per OS answers, and the session handle `BrowserSession.desktop?()`
// returns.
//
// A LEAF, like `native-types.ts` beside it. Nothing here imports an OS binding,
// a helper transport or Playwright, so the session layer, the substrates and the
// tools can all name these types without a cycle. Every declaration is plain
// data or a method over plain data.
//
// WHY NOT `NativeSessionHandle`. A phone handle has a device, an app and a
// lifecycle; a desktop handle has a process, its windows, a pointer and a
// keyboard. Putting window and pointer members on the phone handle would give
// every phone session members nothing calls (RFC 0016 section 1.2). The two
// share `NativeRect`, `NativePoint` and the ref rules.

import type { NativePoint, NativeRect } from "./native-types.js";

/** Which desktop OS a session drives. */
export type DesktopPlatform = "macos" | "windows" | "linux";

/** The three desktop-app engine kinds, one per OS. */
export type DesktopEngineKind = "macos-app" | "windows-app" | "linux-app";

/** Which engine kind serves which OS, and the reverse. */
export const DESKTOP_ENGINE_FOR: Readonly<Record<DesktopPlatform, DesktopEngineKind>> = {
  macos: "macos-app",
  windows: "windows-app",
  linux: "linux-app",
};

export const DESKTOP_PLATFORM_OF: Readonly<Record<DesktopEngineKind, DesktopPlatform>> = {
  "macos-app": "macos",
  "windows-app": "windows",
  "linux-app": "linux",
};

/** The desktop OS behind a Node `process.platform` value, or undefined for a host
 *  no desktop engine serves (FreeBSD, AIX and the rest). */
export function desktopPlatformOf(nodePlatform: string): DesktopPlatform | undefined {
  if (nodePlatform === "darwin") return "macos";
  if (nodePlatform === "win32") return "windows";
  if (nodePlatform === "linux") return "linux";
  return undefined;
}

/** One node of a desktop accessibility tree, as the helper reports it.
 *
 *  The fields of `NativeNode`, plus what a desktop tree adds. Field names stay
 *  the platform's own and the snapshot substrate maps them to `A11yNode` in one
 *  place, as `native-hierarchy.ts` does for phones. */
export interface DesktopNode {
  /** The toolkit's class name where the platform reports one (the AppKit class,
   *  UIA `ClassName`, the AT-SPI toolkit name). Informational. */
  type: string;
  /** The platform's raw role or control type: `AXButton`, `Button`,
   *  `push button`. `desktop-roles.ts` maps it. */
  role: string;
  /** The platform's subrole where it has one: macOS `AXSecureTextField`,
   *  `AXDialog`. The Windows helper reports `IsDialog` here for a window whose
   *  UIA `IsDialog` is true. */
  subrole?: string;
  /** The developer-set identifier: `AXIdentifier`, `AutomationId`, the AT-SPI
   *  accessible id. The tier-1 selector (RFC 0016 section 3.2). */
  identifier?: string;
  /** Title, label or description, in that order. */
  label?: string;
  /** Current value. Never read from a `secure` node: the helper reports
   *  `"<secure>"` there and the daemon masks it again. */
  value?: string;
  placeholder?: string;
  /** A password field. Its value is never read (RFC 0016 section 9). */
  secure: boolean;
  enabled: boolean;
  /** On screen and not zero-size. */
  visible: boolean;
  focused?: boolean;
  selected?: boolean;
  /** A check box, radio button, switch or toggle's state, from its value. The
   *  macOS helper sends it; a node without it shows no checked state. */
  checked?: "true" | "false" | "mixed";
  /** Frame in screen coordinates. */
  rect: NativeRect;
  /** The top-level window the node belongs to. A string, because an HWND is
   *  64 bits wide and a JSON number is not. */
  windowId: string;
  /** The process that owns the node. */
  pid: number;
  children: DesktopNode[];
}

/** One top-level window of an app. */
export interface DesktopWindow {
  windowId: string;
  pid: number;
  /** Set by the app's own content. Never an identity (RFC 0016 section 2.1). */
  title: string;
  frame: NativeRect;
  onScreen: boolean;
  focused: boolean;
  minimized: boolean;
}

/** One running app, as the helper reports it. */
export interface DesktopApp {
  /** The platform identity in its allowlist form: a bundle id on macOS,
   *  `aumid:` or `path:` on Windows, `exe:` or `desktop:` on Linux. */
  identity: string;
  pid: number;
  name: string;
  frontmost: boolean;
  /** On a `launch` result only: whether this call started the process. Absent
   *  means it did not, or the helper cannot tell. */
  started?: boolean;
}

/** Permission state reported by the desktop helper. macOS reports booleans for
 *  Accessibility and Screen Recording; other OSes answer `"not-applicable"`. */
export interface DesktopPermissions {
  accessibility: boolean | "not-applicable";
  screenRecording: boolean | "not-applicable";
}

/** What the helper says about itself when the daemon connects. */
export interface DesktopHello {
  /** The protocol version the helper speaks. */
  protocol: number;
  helperVersion: string;
  platform: DesktopPlatform;
  osVersion: string;
  /** macOS: Accessibility and Screen Recording, read inside the helper, which is
   *  the process that holds the grants. Elsewhere `"not-applicable"`. */
  permissions: DesktopPermissions;
  /** True after the operator pressed Stop: every input refuses until the
   *  helper restarts (RFC 0016 G13). */
  stopped: boolean;
  /** Optional methods this helper serves (RFC 0021 section 3.7), such as
   *  `"ax-tree"` and `"ax-enhanced"`. A helper that sends no list serves none of them. */
  features?: string[];
}

/** What `axTreeEnable` or `axEnhancedEnable` did to an app's accessibility flag
 *  (RFC 0021 section 4.1 and Q5). `set`: the helper recorded the prior value and
 *  turned it on. `already-on`: it was on, and nothing was recorded or changed.
 *  `unsupported`: the app does not have the attribute. `voiceover-skipped`:
 *  screen-reader mode was not changed because VoiceOver is running or its status
 *  could not be checked. */
export type DesktopAxTreeState = "set" | "already-on" | "unsupported" | "voiceover-skipped";

/** The walk limits for one `tree` call (RFC 0016 section 3.3, D15). */
export interface DesktopTreeBudget {
  maxNodes: number;
  maxDepth: number;
  maxMs: number;
  includeHidden: boolean;
  /** `window` walks the target window, `app` every window of the app. */
  scope: "window" | "app";
}

/** A walked tree. `truncated` is set when a limit stopped the walk. */
export interface DesktopTree {
  root: DesktopNode;
  nodes: number;
  ms: number;
  truncated?: { reason: "nodes" | "depth" | "time"; nodes: number; ms: number };
  /** Check boxes, radio buttons, switches and toggles that gave no checked
   *  state. The macOS helper sends it; the daemon logs it. */
  toggleGaps?: DesktopToggleGaps;
}

/** How many toggles of one walk gave no checked state, and for the first few
 *  each read the helper made: the attribute, the call, the AXError name and the
 *  value's Core Foundation type. Never a title or a value. */
export interface DesktopToggleGaps {
  count: number;
  samples: DesktopToggleGapSample[];
}

/** One sampled toggle without a state. `hasRoleDescription`, `attributes` and
 *  `scalars` come from a helper that lists the element's attribute names
 *  (sorted, at most 64) and reads up to 32 that can hold a number or a boolean.
 *  A scalar's `value` is there only for a boolean or a number. */
export interface DesktopToggleGapSample {
  role: string;
  subrole?: string;
  reads: Array<{ attribute: string; call: string; error: string; valueType: string }>;
  hasRoleDescription?: boolean;
  attributes?: string[];
  scalars?: DesktopToggleScalar[];
}

/** One attribute read for a sampled toggle: the name, the Core Foundation type
 *  of what came back and, for a boolean or a number only, the value. */
export interface DesktopToggleScalar {
  attribute: string;
  type: string;
  value?: boolean | number;
}

/** Where an element sits: the process, the window and the child-index path from
 *  the window root. `identifier` is carried when the node has one, so the helper
 *  can re-resolve by it first. */
export interface DesktopElementPath {
  pid: number;
  windowId: string;
  indexPath: number[];
  identifier?: string;
  /** The raw role and label the snapshot saw at the end of the path. The macOS
   *  helper checks the node at the index against them and, when the index
   *  moved, takes the one child of the same parent that matches both. */
  role?: string;
  label?: string;
}

/** A tree query. Every set field must match. */
export interface DesktopQuery {
  pid: number;
  windowId?: string;
  identifier?: string;
  role?: string;
  label?: string;
}

/** One query hit. */
export interface DesktopMatch {
  path: DesktopElementPath;
  node: DesktopNode;
}

/** The element actions every platform names one way or another
 *  (`AXPress` / `Invoke` / `DoAction`, and so on). */
export type DesktopElementAction =
  "press" | "showMenu" | "confirm" | "increment" | "decrement" | "scrollToVisible" | "focus";

/** The process and window an input event is meant for. The helper fences and
 *  hit-tests against it immediately before it posts the event (RFC 0016 D11). */
export interface DesktopInputTarget {
  pid: number;
  windowId: string;
}

export type DesktopMouseButton = "left" | "right" | "middle";

/** One pointer event, in screen coordinates. */
export interface DesktopPointerEvent {
  kind: "move" | "down" | "up" | "click" | "doubleClick";
  at: NativePoint;
  button: DesktopMouseButton;
}

export type DesktopModifier = "shift" | "control" | "alt" | "meta";

/** One key chord in the platform key vocabulary. */
export interface DesktopKeyChord {
  key: string;
  modifiers: DesktopModifier[];
}

/** The frontmost app and its focused window. `identity` is absent when the
 *  helper could not read one. */
export interface DesktopForeground {
  pid: number;
  identity?: string;
  focusedWindowId?: string;
}

/** What sits at a screen point. */
export interface DesktopHit {
  pid: number;
  windowId?: string;
  role?: string;
}

/** A window capture. */
export interface DesktopCapture {
  png: Buffer;
  width: number;
  height: number;
}

/** The driver port. One method per protocol method; the protocol client in
 *  `adapters/desktop/desktop-client.ts` implements it over the helper, and the
 *  fake helper in its `__fixtures__` answers it in tests. */
export interface DesktopDriver {
  hello(): Promise<DesktopHello>;
  /** Trigger the OS permission prompts (macOS Accessibility + Screen Recording)
   *  and return the current state. Called only from the operator CLI command,
   *  never from `hello` or an MCP tool. Helpers on other OSes answer
   *  `"not-applicable"`. */
  requestPermissions(): Promise<DesktopPermissions>;
  apps(): Promise<DesktopApp[]>;
  launch(identity: string): Promise<DesktopApp>;
  /** Polite quit: the app may ask to save. Never a forced kill (D27). With `pid`
   *  only that process is asked. A helper that reports `started` on a launch
   *  honours it; an older one asks every instance. */
  quit(identity: string, pid?: number): Promise<void>;
  windows(pid: number): Promise<DesktopWindow[]>;
  focusWindow(windowId: string): Promise<void>;
  tree(pid: number, windowId: string, budget: DesktopTreeBudget): Promise<DesktopTree>;
  find(query: DesktopQuery): Promise<DesktopMatch[]>;
  act(path: DesktopElementPath, action: DesktopElementAction): Promise<void>;
  setValue(path: DesktopElementPath, text: string): Promise<void>;
  pointer(target: DesktopInputTarget, event: DesktopPointerEvent): Promise<void>;
  keys(target: DesktopInputTarget, chord: DesktopKeyChord): Promise<void>;
  /** Typed text, sent in chunks with a focus check between them. Resolves with
   *  the number of characters sent. */
  text(target: DesktopInputTarget, text: string): Promise<{ sent: number }>;
  scroll(target: DesktopInputTarget, at: NativePoint, dx: number, dy: number): Promise<void>;
  frontmost(): Promise<DesktopForeground>;
  hitTest(point: NativePoint): Promise<DesktopHit>;
  captureWindow(windowId: string): Promise<DesktopCapture>;
  /** Milliseconds since the person last moved the mouse or typed. */
  humanIdleMs(): Promise<number>;
  /** Turn on the app's web accessibility tree (`AXManualAccessibility` on
   *  macOS) for the length of this connection. Only on a helper that lists the
   *  `ax-tree` feature. */
  axTreeEnable(pid: number): Promise<DesktopAxTreeState>;
  /** Put back the value `axTreeEnable` found. A no-op when nothing is recorded. */
  axTreeRestore(pid: number): Promise<void>;
  /** Turn on screen-reader accessibility mode (`AXEnhancedUserInterface` on
   *  macOS) for the length of this connection. Only on a helper that lists the
   *  `ax-enhanced` feature. */
  axEnhancedEnable(pid: number): Promise<DesktopAxTreeState>;
  /** Put back the value `axEnhancedEnable` found. A no-op when nothing is recorded. */
  axEnhancedRestore(pid: number): Promise<void>;
  close(): Promise<void>;
}

/** The verbs the app policy decides on. `open` is a session open on an app. */
export type DesktopAppVerb = "open" | "launch" | "quit";

/** What the app policy says about one verb on one app (RFC 0016 G1, G3, G4; RFC 0025 section 1.3). */
export type DesktopAppVerdict =
  | {
      kind: "allow";
      identity: string;
      /** Set on row R4 and R5 (file-sourced Permanent Allow for open/launch) so
       *  `desktop-open-notice` derives directly from the verdict decision
       *  without re-reading live lists at attach time (RFC 0025 section 3.5). */
      openNoticeVia?: "always-allow" | "always-allow-high-reach";
      /** Set on row R5 (file-sourced high-reach allow after P8) for audit log and notice. */
      audit?: true;
      /** High-reach category on row R5. */
      category?: string;
    }
  /** Allowed once a person approves it, through the `native_desktop_app` hook.
   *  `category` is the app's built-in high-reach category, absent when it has none.
   *  `rememberable` is true when the prompt may offer "Always allow" (RFC 0025 section 3.6). */
  | {
      kind: "confirm";
      identity: string;
      why: string;
      category?: string;
      rememberable?: true;
      expiryDays?: number;
      expired?: true;
    }
  /** `detail` holds machine-readable facts (the identity, which list refused
   *  it) for a refusal whose text names no identity. */
  | {
      kind: "refuse";
      identity: string;
      code: string;
      error: string;
      detail?: Readonly<Record<string, string | number | boolean>>;
    };

/** The per-session counters (RFC 0016 G11). */
export type DesktopLimitKind = "input" | "launch" | "focus";

/** Per-operation context shared across pre- and post-launch R4 signer
 *  verification calls (one overall deadline plus intra-operation bundle cache). */
export interface DesktopSignerVerifyOperation {
  readonly deadlineMs: number;
  readonly bundleCache: Map<string, { ok: true }>;
}

/** The session's policy, bound to the operator's allowlist and limits. */
export interface DesktopGuard {
  /** Parse an identity string in this OS's allowlist form, or throw. */
  canonical(raw: string): string;
  /** Whether an identity is on BROWX_DESKTOP_APPS. */
  listed(identity: string): boolean;
  verdict(verb: DesktopAppVerb, identity: string): DesktopAppVerdict;
  /** Count one call, or throw `desktop-rate-limit`. A refused call is not counted. */
  take(kind: DesktopLimitKind): void;
  /** Acquire the daemon's single pending desktop prompt slot after checking
   *  cooldown. Returns an idempotent release callback. Optional on test doubles. */
  beginPrompt?(identity: string): () => void;
  /** Record an explicit denial of a desktop prompt for `identity`. */
  recordDenial?(identity: string): void;
  /** Record an explicit approval of a desktop prompt for `identity`. */
  recordApproval?(identity: string): void;
  /** Add `identity` to the daemon's live file-derived allow set after a
   *  successful `remember: "saved"` write. */
  addLiveFileAllow?(identity: string): void;
  /** Emit a `desktop-open-notice` frame on the operator channel when a saved
   *  file allow (row R4 or R5) permits an open or launch (RFC 0025 section 3.5). */
  notifySavedAllowOpen?(identity: string, verdict: DesktopAppVerdict): void;
  /** Re-verify a macOS app's code signature against its recorded signer `teamId`
   *  before permitting a silent R4/R5 open or launch (RFC 0025 P7/P8). Returns
   *  `{ ok: true }` when no team binding applies or verification succeeds.
   *  `allowHighReach` is true ONLY for verified R5 high-reach saved allows. */
  verifySavedAllowSigner?(
    verb: DesktopAppVerb,
    identity: string,
    pid?: number,
    operation?: DesktopSignerVerifyOperation,
    allowHighReach?: boolean,
  ): Promise<{ ok: true } | { ok: false; reason: string }>;
}

/** The app process a session is bound to. */
export interface DesktopTarget {
  identity: string;
  pid: number;
  name: string;
}

/** The apps a session launched, which close may quit with
 *  BROWX_DESKTOP_QUIT_ON_CLOSE=1. */
export interface DesktopLaunchRecords {
  /** A launch is about to reach the helper. Call the result once, with the
   *  launched app, or with nothing when it failed. Throws once close began. */
  begin(): (launched?: { identity: string; app: DesktopApp }) => void;
  /** `desktop_app_quit` on `identity` succeeded. */
  forget(identity: string): void;
}

/** The one window of the target app a session may send input to (RFC 0016 G5).
 *  Granted on the first read of the session's window and moved only by
 *  `desktop_window_focus`. Every input event names this window, and the daemon
 *  and the helper refuse it unless this window is the key and frontmost one. */
export interface DesktopWindowLock {
  /** The granted window id, or undefined before the first grant. */
  readonly windowId: string | undefined;
  grant(windowId: string): void;
}

/** The desktop session handle: `BrowserSession.desktop?()`. */
export interface DesktopSessionHandle {
  readonly engine: DesktopEngineKind;
  readonly platform: DesktopPlatform;
  readonly target: DesktopTarget;
  readonly driver: DesktopDriver;
  readonly guard: DesktopGuard;
  readonly windowLock: DesktopWindowLock;
  /** Warnings from the open that every snapshot repeats, such as a web
   *  accessibility tree the app could not turn on. */
  readonly openWarnings?: readonly string[];
  readonly launches?: DesktopLaunchRecords;
  close(): Promise<void>;
}
