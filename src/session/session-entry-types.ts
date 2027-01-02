// Per-session role-bundle TYPE catalogue. The static shape of one isolated
// SessionEntry — its engine-core identity, the ISP role bundles its consumers
// depend on, and the `OpenSpec` creation contract. This is a leaf TYPES file:
// it imports only the per-subsystem state types it composes and is re-exported
// verbatim by `registry.ts` (the barrel), so importers see no path change.
//
// Split from the runtime `SessionRegistry` class on purpose — one reason to
// change: this catalogue grows when a feature field is added; the class changes
// when the session lifecycle changes. Keeping them apart stops a field-add from
// recompiling the lifecycle and vice-versa.

import type { BrowserSession, DeviceConfig } from "./types.js";
import type { EngineKind } from "../engine/types.js";
import type { RefRegistry } from "../page/refs.js";
import type { FulfilScope } from "../page/fulfil-policy.js";
import type { SnapshotSubstrate } from "../page/snapshot-substrate.js";
import type { EventSubstrate } from "../page/event-substrate.js";
import type { FrameRegistry } from "../page/frames.js";
import type { PersistentWatchManager } from "./persistent-watch.js";
import type { ConsoleBuffer } from "../page/console.js";
import type { SessionNetworkRing, SessionWsRing } from "../page/network.js";
import type { NetworkSubstrate } from "../page/network-substrate.js";
import type { WsInteractiveRegistry } from "../page/ws-interactive.js";
import type { WorkersRegistry } from "../page/workers.js";
import type { BrowxBridge } from "../helper/bridge.js";
import type { Recorder } from "../page/recording.js";
import type { FeedbackMemory } from "../page/learning.js";
import type { ClipboardBuffer } from "../page/clipboard.js";
import type { RegionRegistry } from "../page/regions.js";
import type { EmulationRegistry } from "../page/emulation.js";
import type { ClockRegistry } from "../page/clock.js";
import type { SeededRandomRegistry } from "../page/seed-random.js";
import type { SessionPopups } from "./session-popups.js";
import type { PerfTracingState } from "../page/perf.js";
import type { CoverageTrackerState } from "../page/coverage.js";
import type { WedgeTracker } from "./wedge.js";
import type { SessionMetrics } from "./metrics.js";
import type { DialogPolicy, DialogPolicyState } from "./dialog.js";
import type { PermissionPolicy, PermissionPolicyState } from "./permission.js";
import type { NotificationPolicy, NotificationPolicyState } from "./notification.js";
import type { FsPickerPolicy, FsPickerPolicyState } from "./fs-picker.js";
import type { EmulationState as DeviceEmulationState } from "./emulation.js";
import type { DeviceEmulationState as WebDeviceEmulationState } from "./device-emu.js";
import type { SecretRegistry } from "../util/secrets.js";
import type { HarRecorderState, HarStartConfig } from "../page/har.js";
import type { VideoRecorderState, VideoStartConfig } from "../page/video.js";
import type { ExtensionRegistry } from "./extensions.js";
import type { DownloadsRegistry } from "../page/downloads.js";
import type { DetectionWatchFactory } from "../page/until-conditions.js";
import type { ArtifactsRegistry } from "./artifacts.js";
import type { ReplaySession } from "../replay/session.js";
import type { EgressLog } from "../policy/egress-log.js";

export type SessionMode = "persistent" | "incognito" | "attached";

/** Recorded when the underlying browser process or context dies unexpectedly. */
export interface DeadSessionInfo {
  readonly reason: string;
  readonly at: number;
}

/**
 * RFC 0004 P3 / D3 (ISP). The per-session state is segregated into the role
 * bundles its consumers actually use — engine-core, observation, network, the
 * four page-policy buffers, live + deep emulation, capture/artifact, and the
 * cross-cutting feature concerns — instead of one 40-field record every tool
 * depends on whole. `SessionEntry` stays the composed WHOLE (the intersection of
 * the bundles, declared at the bottom), so no field moves at runtime and the
 * factory keeps building one object; a consumer that reads only `e.refs` /
 * `e.dialog` can depend on `SessionObserveRole` / `SessionPolicyRole` and stop
 * recompiling when an unrelated feature field changes. Per 0004-03 §3.
 */

/** Engine-core identity + lifecycle. The fields every consumer that touches the
 *  live browser handle reads. */
export interface SessionCore {
  id: string;
  mode: SessionMode;
  session: BrowserSession;
  openedAt: number;
  /** What the open left out, for the `open_session` result's `warnings`. */
  openWarnings?: readonly string[];
  /** epoch ms of the last `get()` or completed tool call for this id - drives
   *  idle-age reaping (`close_sessions({ idleMs })`) at multi-agent scale. */
  lastActivityAt: number;
  /** Number of tool calls currently executing against this session. Idle
   *  reaping skips entries with `inflightCalls > 0`. */
  inflightCalls?: number;
  /** Explicit profile name used at launch (persistent mode only). Recorded
   *  so the rebuild path used by `extensions_*` can recompute the same
   *  profileDir without re-deriving the spec. Undefined for incognito /
   *  attached sessions and for a persistent session on the workspace's
   *  default profile. */
  launchProfile?: string;
  /** Browser channel the persistent session launched with (per-session spec,
   *  else config `channel` / `BROWX_CHANNEL`), so the `extensions_*` rebuild
   *  relaunches on the same browser. Undefined when no channel was set. */
  launchChannel?: string;
  /** Headless setting and device the session launched with. The
   *  `extensions_*` rebuild relaunches with them, so a later `set_config`
   *  only reaches sessions opened after it. */
  launchHeadless?: boolean;
  launchDevice?: DeviceConfig;
  /** Aborted when the session begins tearing down (`close_session` /
   *  `close_sessions` / server shutdown) so long-running loops such as
   *  `screenshot_schedule` stop immediately. */
  closeSignal?: AbortSignal;
  /** Set when the underlying browser disconnects, closes, or fails to relaunch.
   *  Dead entries throw `SessionDeadError` on tool access, are replaced by
   *  `open_session`, and are excluded from daemon drain counts. */
  dead?: DeadSessionInfo;
  /** Unsubscribe hook for the current `session.onDead` listener. */
  unwatchDead?: () => void;
}

/** Observation role — the snapshot/find/frames/console reads. */
export interface SessionObserveRole {
  refs: RefRegistry;
  /** Engine-agnostic snapshot/a11y tree source. Chromium gets the
   *  verbatim CDP substrate (Accessibility.getFullAXTree + DOM-walk); firefox /
   *  webkit get the page-side Playwright walker. The snapshot / find / extract /
   *  text_search / set-of-marks tools and the action-window pre/post deltas mint
   *  refs through this seam instead of reaching a raw CDPSession — so they run on
   *  any engine, not only chromium. Selected once at session creation
   *  (`snapshotSubstrateFor`) so the hot path is a captured-handle delegate. */
  snapshotSubstrate: SnapshotSubstrate;
  /** Engine-agnostic network tap + ActionResult-network-slice source.
   *  Chromium gets the verbatim CDP substrate (NetworkBuffer / WsBuffer /
   *  NetworkTap / fetchResponseBody); firefox / webkit get the Playwright context-
   *  event substrate. The session-wide rings below (`network` / `ws`) ARE this
   *  substrate's rings; the action window mints its per-action tap from it and
   *  `network_body` fetches through it — so the network tools + the envelope's
   *  network slice run on any engine. Selected once at session creation
   *  (`networkSubstrateFor`) so the hot path is a captured-handle delegate. */
  networkSubstrate: NetworkSubstrate;
  /** Engine-agnostic event subscription seam (RFC 0009 P4). Feeds
   *  `ConsoleBuffer` and `ReplaySession` without reaching a Playwright Page. */
  eventSubstrate?: EventSubstrate;
  /** per-session frame ID assignment. `frames_list` mints/looks up
   *  stable `fN` IDs from this registry; snapshot/find/action consult it to
   *  resolve a `frame` arg back to a Playwright `Frame` handle. */
  frames: FrameRegistry;
  console: ConsoleBuffer;
  /** Per-session persistent background DOM event watcher (CDP isolated world +
   *  MutationObserver). Wired lazily by the Playwright post-wire when CDP is
   *  present; absent on non-CDP engines. */
  persistentWatch?: PersistentWatchManager;
}

/** Network role — the session-wide rings + the engine-selected network substrate
 *  and the interactive-WS / workers / route registries. */
export interface SessionNetworkRole {
  /** session-wide HTTP request ring (`networkSubstrate.http`). */
  network: SessionNetworkRing;
  /** session-wide WebSocket/SSE frame ring (`networkSubstrate.ws`). */
  ws: SessionWsRing;
  /** per-session interactive-WS registry (capability `action`). Lazy:
   *  the page-side wrapper is only installed on first `ws_send` /
   *  `ws_intercept`. Holds the active interceptor patterns server-side
   *  so `unintercept` / `list` answer locally without a page round-trip. */
  wsInteractive: WsInteractiveRegistry;
  /** per-session worker visibility (Web Workers + Service Workers).
   *  Holds the page-side `__browxWorkers` wrapper state + the CDP-side SW
   *  attachments. Lazy in the same shape as `wsInteractive` — eagerly
   *  installed at session creation when `read` is on so workers opened by
   *  the initial document are seen; otherwise the wrapper installs on first
   *  `workers_list` / `worker_message_send` / `sw_intercept_fetch` call. */
  workers: WorkersRegistry;
  /** The egress guard's policy and refusals for this session. Set when the
   *  session is built, on every engine; the Playwright post-wire adds the
   *  in-browser layers (`session/egress-guard.ts`). Optional for test doubles. */
  egress?: EgressLog;
  /** The egress guard installed on this session's browser, to dispose when
   *  the session closes or its browser is replaced. */
  egressGuard?: { dispose(): Promise<void> };
  /** Takes this session's listeners off the browser context and its page. Set by the
   *  Playwright post-wire, and run when an attached session closes: the user's browser
   *  goes on, and the listeners would answer its dialogs and cancel its downloads. */
  unwire?: () => void;
  // `routes: RouteRegistry` used to sit here. A route is a handler installed on
  // an engine handle, so the registry belongs to the engine's NetworkSubstrate
  // and lives there now; the three `route_*` handlers reached it by passing
  // `requirePage(e.session)`, which is the bypass RFC 0009 P3 closed.
}

/** One pending `await_human` prompt: its kind and its ticket. */
export interface PendingHumanPrompt {
  kind: string;
  ticket: string;
}

/** Feature role — the cross-cutting per-session services a handler reaches for
 *  one feature at a time (the helper bridge, the recorder, learning feedback,
 *  the clipboard model, and the named-region store). */
export interface SessionFeatureRole {
  bridge: BrowxBridge;
  /** The `await_human` prompts pending on this session, oldest first. While
   *  any is pending the session's input-capable tools refuse with
   *  `human-prompt-pending` (`src/tools/human-hold.ts`). Written only by
   *  `await_human`; absent until the first prompt. */
  humanPending?: PendingHumanPrompt[];
  /** Starts `await_human` detection (`until`) on the session's page. Set by
   *  the Playwright engines' post-wire; absent elsewhere, where an `until`
   *  never fires and the person ends the wait. */
  humanWatch?: DetectionWatchFactory;
  recorder: Recorder;
  feedback: FeedbackMemory;
  /** per-session clipboard model (capability `clipboard`). Isolated so
   *  concurrent sessions don't clobber each other through the shared OS
   *  clipboard; the OS clipboard is touched only transactionally. */
  clipboard: ClipboardBuffer;
  /** per-session named visual regions (capability `human`). */
  regions: RegionRegistry;
}

/** Live-emulation role — the runtime knobs that re-apply on navigation
 *  (network/CPU throttling, virtual clock, seeded randomness). */
export interface SessionEmulationRole {
  /** per-session network + CPU emulation overrides (capability `action`).
   *  Caches active state and re-applies on main-frame navigation. */
  emulation: EmulationRegistry;
  /** per-session virtual-time clock controller (capability `action`).
   *  Wraps CDP `Emulation.setVirtualTimePolicy` for deterministic
   *  date-sensitive testing; re-applies on main-frame navigation. */
  clock: ClockRegistry;
  /** per-session seeded `Math.random` override (capability `action`). Init
   *  script wraps Mulberry32 so date / pick-randomly / id-gen flake repros
   *  are deterministic. Per-session; `crypto.randomUUID` /
   *  `crypto.getRandomValues` NOT touched in MVP. */
  seededRandom: SeededRandomRegistry;
  /** The open popups of an attached session, set when its context is wired. Absent
   *  on a session with a context of its own, where the context covers every tab. */
  popups?: SessionPopups;
}

/** Deep role — the CDP-deep tracing/coverage state the `perf_*` / `coverage_*`
 *  tools drive (Chromium-only). */
export interface SessionDeepRole {
  /** per-session CDP performance tracing state (capability `action`). One
   *  trace lifecycle at a time per session; `perf_start` while a trace is
   *  already running cleanly restarts (see src/page/perf.ts). */
  perf: PerfTracingState;
  /** per-session CDP precise-coverage tracker (capability split — `coverage_start`
   *  is `action`, `coverage_stop` is `read`). Pairs JS Profiler + CSS rule
   *  usage trackers into one lifecycle. Internally used by `perf_audit`. */
  coverage: CoverageTrackerState;
}

/** Health role — the per-session anti-wedge + metrics bookkeeping the dispatch
 *  wrapper accumulates. */
export interface SessionHealthRole {
  /** Per-session consecutive anti-wedge-timeout counter; drives the
   *  `sessionWedged` signal once the session times out repeatedly. */
  wedge: WedgeTracker;
  /** Per-session cumulative tool-call metrics (counts, latency,
   *  tokensEstimate sum, capability denials, errors). Accumulated by the
   *  dispatch wrapper in `server.ts`; surfaced via the `session_metrics`
   *  tool. Read-only from the agent's side — no per-call disk writes. */
  metrics: SessionMetrics;
}

/** Policy role — the four page-policy buffers (dialog / permission / notification
 *  / fs-picker) a handler reads or mutates together. */
export interface SessionPolicyRole {
  /** per-session dialog policy + per-page handler bookkeeping. Survives
   *  navigation: the `context.on('page')` install re-attaches the handler on
   *  every new page (capability `action` — no separate capability). */
  dialog: DialogPolicyState;
  /** per-session permission policy + per-context binding/init-script
   *  bookkeeping. Sibling of `dialog`: governs camera/microphone/geolocation/
   *  clipboard/notification/sensor permission requests fired from the page.
   *  Default `raise` (deterministic anti-deadlock). Mutable at runtime via
   *  `set_permission_policy`; persists across navigation (init-script is
   *  re-injected on every new document). Capability `action`. */
  permission: PermissionPolicyState;
  /** per-session notification policy + per-context binding/init-script
   *  bookkeeping. Sibling of `permission`: governs `new Notification(...)`
   *  *constructor* calls (the page actually attempting to notify the human).
   *  Distinct from `permission.notifications` — that gates the W3C permission
   *  check (`Notification.requestPermission` + `Notification.permission`),
   *  this gates the constructor surface. The two policies compose. Default
   *  `allow` (browser default — most apps expect the constructor to succeed).
   *  Mutable at runtime via `set_notification_policy`; persists across
   *  navigation. Capability `action`. */
  notification: NotificationPolicyState;
  /** per-session File System Access picker policy + per-context binding /
   *  init-script bookkeeping. Sibling of `dialog` / `permission`: governs
   *  `showOpenFilePicker` / `showSaveFilePicker` / `showDirectoryPicker`
   *  calls fired from the page. Default `raise` (deterministic anti-
   *  deadlock — without a policy, headless sessions deadlock on the picker
   *  dialog that has no driver). Mutable at runtime via
   *  `set_fs_picker_policy`; persists across navigation (init-script is
   *  re-injected on every new document). Capability `action` for the
   *  policy mutators; `file-io` for `fs_picker_respond`. */
  fsPicker: FsPickerPolicyState;
}

/** Device-emulation role — the per-primitive live-emulation state + the synthetic
 *  Web Bluetooth/USB/HID device catalogs. */
export interface SessionDeviceRole {
  /** Per-primitive runtime device-emulation state (locale, timezone,
   *  geolocation, colour scheme, reduced motion, user-agent, permissions).
   *  Mutated by the 7 `set_*` / `grant_permissions` tools and re-applied
   *  when a new page opens in the context. Distinct from `emulation`
   *  (which holds network/cpu throttling state). */
  deviceEmulation: DeviceEmulationState;
  /** Per-session Web Bluetooth / WebUSB / WebHID device-catalog state. Off
   *  by default — empty catalogs until `emulate_bluetooth` / `emulate_usb`
   *  / `emulate_hid` populate them. Capability `device-emulation`. When
   *  the capability is off, the page-side wrappers still install (so the
   *  default user-dismissed-picker shape is delivered without a deadlock
   *  on headless), but the check binding short-circuits to `refused`. */
  webDeviceEmulation: WebDeviceEmulationState;
}

/** Capture role — the artifact-egress + sensitive-data state: HAR / video
 *  recorders, the secrets registry, loaded extensions, and the download /
 *  artifact stores. */
export interface SessionCaptureRole {
  /** Per-session HAR recorder state (HTTP Archive record/replay). Drives the
   *  `start_har`/`stop_har` tools and tracks any HAR wired at session creation
   *  via `open_session({har})`. Capability `action` (writes a file). The HAR
   *  file is written when the recording stops (`stop_har`, its budget, or the
   *  session close) and scrubbed right after. */
  har: HarRecorderState;
  /** Per-session video recorder state. Drives the `stop_video` / `get_video`
   *  tools and tracks any video wired at session creation via
   *  `open_session({recordVideo})`. Same finalize-on-close caveat as HAR:
   *  Playwright writes the .webm only when the context closes; the
   *  registry's teardown calls `page.video().saveAs(targetPath)` for a
   *  deterministic output filename. Capability `file-io` (writes a file). */
  video: VideoRecorderState;
  /** per-session sensitive-data registry (capability `secrets`). Off by
   *  default — empty until `register_secret` is called. When non-empty, every
   *  egress sink masks occurrences of the real value back to `<NAME>` before
   *  emitting; `fill`/`press` materialise `<NAME>` to the real value at
   *  dispatch. The registry is per-session so concurrent sessions don't share
   *  an auth-flow's secrets. */
  secrets: SecretRegistry;
  /** per-session loaded Chrome extensions (capability `extensions`). Empty
   *  by default; mutated by `extensions_install` / `extensions_reload` /
   *  `extensions_uninstall`. The list also drives the launch flags
   *  (`--load-extension`, `--disable-extensions-except`) when the underlying
   *  browser context is (re)built — extensions are a launch-time concern in
   *  Chromium. Persistent (headed) sessions only — `incognito` / `attached`
   *  reject the mutators with a structured error. */
  extensions: ExtensionRegistry;
  /** per-session download-capture registry (capability `file-io`). Off by
   *  default — every Playwright `download` event is intercepted and discarded
   *  until `downloads_capture({on:true})` toggles capture on. When on, the
   *  artifact is persisted to `$BROWX_WORKSPACE/.downloads/<sessionId>/` and
   *  surfaced on `ActionResult.downloads[]`. Same posture as `upload_file`'s
   *  workspace-rooted-paths model — the reverse direction. */
  downloads: DownloadsRegistry;
  /** per-session artifact KV (capabilities `action` for save, `read` for
   *  get/list). Workspace-rooted at `$BROWX_WORKSPACE/.artifacts/<sessionId>/`.
   *  Capacity-bounded (200 entries / 50 MiB; oldest-write evicted past the
   *  cap). The on-disk dir is wiped on session teardown — sessions that
   *  never wrote an artifact leave no trace. */
  artifacts: ArtifactsRegistry;
  /** Per-session replay-artifact orchestrator (capability `replay`). Off by
   *  default — a fresh `ReplaySession` allocated at session creation whose
   *  `active()` returns false until `start_recording({replay})` engages it.
   *  The orchestrator holds the ReplayLog, redactor, DOM capture handle and
   *  the network/console subscriptions; `end_recording` writes the `.browx`
   *  artifact under the workspace. */
  replay: ReplaySession;
}

/** Per-session state. Everything here was a server-singleton pre-multi-session;
 *  one of these exists per live session id. Composed (RFC 0004 P3 / D3) as the
 *  INTERSECTION of the role bundles above — no field moved at runtime; a consumer
 *  may depend on the narrow role it reads (e.g. `SessionPolicyRole`) instead of
 *  the whole record. The factory in server.ts still builds one object. */
export interface SessionEntry
  extends
    SessionCore,
    SessionObserveRole,
    SessionNetworkRole,
    SessionFeatureRole,
    SessionEmulationRole,
    SessionDeepRole,
    SessionHealthRole,
    SessionPolicyRole,
    SessionDeviceRole,
    SessionCaptureRole {}

/** Per-session creation spec, supplied by `open_session` (or undefined for the
 *  lazily-created default, which falls back to the server's launch mode). */
export interface OpenSpec {
  mode?: SessionMode;
  /** Browser engine for THIS session, overriding the server default
   *  (`createServer({browserType})` / `--engine` / `BROWX_ENGINE`, else
   *  `chromium`). Lets one server drive sessions on different engines at once.
   *  Omitted ⇒ inherit the server default (byte-identical legacy behaviour).
   *  Validated at the `open_session` handler (`validateEngine`) so an
   *  unimplemented engine fails with a structured error, never a silent
   *  fallback. */
  engine?: EngineKind;
  /** Persistent mode only: named profile dir under `<workspace>/profiles/`.
   *  Unset ⇒ the workspace's default profile (`defaultProfile()`). */
  profile?: string;
  /** Playwright browser `channel` for a chromium session (`"chrome"`,
   *  `"msedge"`, …). Falls back to config `channel` / `BROWX_CHANNEL`; unset
   *  everywhere launches the installed Google Chrome, and is refused with
   *  `chrome-not-installed` when Chrome is not installed. `"chromium"` launches
   *  the bundled build.
   *  Ignored on `attached` (externally launched) and on the non-chromium
   *  engines. */
  channel?: string;
  /** `"disabled"` launches chromium with the three background-lifecycle flags
   *  off, so a backgrounded tab keeps timers and rAF running. Default
   *  `"default"` — Chrome's own throttling, which some QA work needs to
   *  reproduce. Ignored on `attached` (launch-time flags on a not-owned
   *  browser). */
  backgroundThrottling?: "default" | "disabled";
  /** Playwright device-preset name (e.g. "iPhone 14"). */
  device?: string;
  /** explicit viewport; overrides a preset's viewport. */
  viewport?: { width: number; height: number };
  /** initial dialog policy for this session (default `{mode:"raise"}`).
   *  Mutable at runtime via `set_dialog_policy`; see src/session/dialog.ts. */
  dialogPolicy?: DialogPolicy;
  /** initial permission policy for this session (default `{mode:"raise"}`).
   *  Mutable at runtime via `set_permission_policy`; see
   *  src/session/permission.ts. */
  permissionPolicy?: PermissionPolicy;
  /** initial notification policy for this session (default `{mode:"allow"}`).
   *  Governs `new Notification(...)` constructor calls (distinct from the
   *  permission check, which lives in `permissionPolicy.notifications`).
   *  Mutable at runtime via `set_notification_policy`; see
   *  src/session/notification.ts. */
  notificationPolicy?: NotificationPolicy;
  /** initial File System Access picker policy for this session (default
   *  `{mode:"raise"}`). Mutable at runtime via `set_fs_picker_policy`;
   *  see src/session/fs-picker.ts. */
  fsPickerPolicy?: FsPickerPolicy;
  /** Seed the new context's storage state at creation (bulk layer).
   *  Either an inline blob (as returned by `dump_storage_state`) or a
   *  workspace-rooted JSON path. Mutually exclusive with `authState`.
   *  See `src/session/storage.ts` for the per-mode semantics
   *  (incognito: native primitive; managed: post-create + clears profile;
   *   attached: ignored). */
  storageState?: import("./storage.js").StorageStateBlob | string;
  /** Seed the new context's storage state at creation from a named slot
   *  (`$BROWX_WORKSPACE/.auth-states/<name>.json`, written by `auth_save`).
   *  Mutually exclusive with `storageState`. */
  authState?: string;
  /** Start HAR recording right after the context opens, through the same
   *  `tracing.startHar` recorder `start_har` uses. `stop_har` or the session
   *  close writes the file. */
  har?: HarStartConfig;
  /** Enable video recording at context creation via Playwright's native
   *  `recordVideo` context option. The .webm is finalized when the session
   *  closes. There is no runtime `start_video` tool (Playwright doesn't
   *  expose a mid-context start) — wire it here at session creation. The
   *  target path is workspace-rooted (default
   *  `<workspace>/videos/<session-id>-<ISO>.webm`); on `close_session` the
   *  registry calls `page.video().saveAs(targetPath)` for a deterministic
   *  filename. Honoured on `persistent` + `incognito`; refused on
   *  `attached` (not-owned). */
  recordVideo?: VideoStartConfig;
  /** Workspace-rooted HAR file path(s) to REPLAY against this session. Each
   *  file is wired post-create with `context.routeFromHAR(file,
   *  {notFound:"fallback"})` — requests in the archive are served from it,
   *  anything missing falls through to the live network. */
  hars?: string[];
  /** Which requests the replayed HARs answer: `"data"` (the default) serves
   *  data and static requests only, `"all"` serves every match and is what a
   *  server with `eval` passes. */
  harsFulfils?: FulfilScope;
}
