// BrowserSession is the lifecycle abstraction the rest of the server uses.
// Two implementations: managed.ts (we launch the browser, we own its lifecycle)
// and byob.ts (we attach to an externally-launched Chrome via CDP; not-owned —
// no close, no storage reset on shutdown).

import type { CDPSession, Page } from "playwright-core";
import type {
  DesktopSessionHandle,
  EngineKind,
  NativeSessionHandle,
  SafariSessionHandle,
} from "../engine/index.js";
import type { ChromiumSandboxMode, ChromiumSandboxSource } from "../util/chromium-sandbox.js";
import type { SandboxOutcome } from "./chromium-sandbox-launch.js";
import type { OperatorChannel } from "../helper/operator-channel.js";

export type SessionMode = "managed" | "byob";

/** resolved device/viewport emulation options applied at context
 *  creation. A subset of Playwright's context options — enough for
 *  responsive / touch / DPR testing without re-exposing the whole API. */
export interface DeviceConfig {
  viewport?: { width: number; height: number };
  deviceScaleFactor?: number;
  isMobile?: boolean;
  hasTouch?: boolean;
  userAgent?: string;
}

export interface SessionOptions {
  headless?: boolean;
  /** BYOB only: `http://127.0.0.1:9222` etc. Loopback enforced. */
  attachCdp?: string;
  /** Workspace-rooted profile dir (managed only). */
  profileDir?: string;
  /** device/viewport emulation, applied at context creation. */
  device?: DeviceConfig;
  /** launch with `--disable-web-security --disable-site-isolation-trials`
   *  (SOP/CORS OFF browser-wide). managed/incognito only; loud-warned. */
  disableWebSecurity?: boolean;
  /** Seed the new context's storage state at creation. Honoured by
   *  **incognito** mode (where `browser.newContext({storageState})` is the
   *  native primitive). For **persistent** (managed) mode the context's
   *  state is on disk in the profile dir — the storageState is applied
   *  post-create via `context.setStorageState`, which CLEARS the profile's
   *  existing cookies / localStorage first. For BYOB/attached the value is
   *  ignored (not-owned: we don't mutate the consumer's Chrome). */
  storageState?: import("./storage.js").StorageStateBlob;
  /** Enable HAR recording at context creation via Playwright's native
   *  `recordHar` context option. Honoured by managed + incognito (we own the
   *  context); ignored on BYOB/attached (not-owned). The HAR is finalized by
   *  Playwright when the context closes. The path is workspace-rooted by
   *  construction (resolved upstream). */
  recordHar?: {
    path: string;
    mode?: "full" | "minimal";
    content?: "embed" | "attach" | "omit";
    urlFilter?: string | RegExp;
  };
  /** Enable video recording at context creation via Playwright's native
   *  `recordVideo` context option. Honoured by managed + incognito (we own
   *  the context); ignored on BYOB/attached (not-owned). The .webm is
   *  finalized by Playwright when the context closes — the registry's
   *  teardown calls `page.video().saveAs(targetPath)` for a deterministic
   *  output filename. The `dir` is workspace-rooted by construction
   *  (resolved upstream — Playwright auto-names the file inside). */
  recordVideo?: {
    dir: string;
    size?: { width: number; height: number };
  };
  /** Absolute filesystem paths to unpacked Chromium extension directories
   *  (each containing `manifest.json`). Honoured by **persistent (managed)**
   *  launches in **headed** mode only — chromium's `--load-extension` +
   *  `--disable-extensions-except` flags are emitted from this list. Empty /
   *  unset → no extension flags. Path safety (workspace-rooted) is enforced
   *  at the tool layer (`extensions_install`); this option is the trusted
   *  internal pipe. Refused on incognito / attached at the tool layer. */
  extensionPaths?: readonly string[];
  /** Playwright browser `channel` for the chromium launch — `"chrome"`,
   *  `"msedge"`, … Unset launches the operator's installed Google Chrome and is
   *  refused with `chrome-not-installed` when Chrome is not installed;
   *  `"chromium"` launches Playwright's bundled build. A launch with extension
   *  paths and no channel is refused with `extensions-need-chromium`. Read only
   *  by the chromium engine module:
   *  firefox resolves its own channel from `BROWX_FIREFOX_CHANNEL`, and webkit /
   *  safari / android have none. */
  channel?: string;
  /** Chromium's OS sandbox for the launch (src/session/chromium-sandbox-launch.ts):
   *  `auto` (the default when unset) turns it on when the host supports it and falls
   *  back to `--no-sandbox` with a warning, `on` requires it, `off` keeps Playwright's
   *  default of no sandbox. Read only by the chromium engine module's managed and
   *  incognito launches. */
  chromiumSandbox?: ChromiumSandboxMode;
  /** Which config layer `chromiumSandbox` came from, so a failed `on` launch can say
   *  what to change. Unset is read as the environment. */
  chromiumSandboxSource?: ChromiumSandboxSource;
  /** Chrome pauses `requestAnimationFrame`, throttles timers to once a minute
   *  after five minutes, and can freeze a hidden+occluded tab. `"disabled"`
   *  launches chromium with `--disable-background-timer-throttling
   *  --disable-backgrounding-occluded-windows --disable-renderer-backgrounding`
   *  so a session that sits in the background keeps running at full rate —
   *  recommended for pooled multi-agent attached work, where an agent polling a
   *  backgrounded tab otherwise stalls to its deadline and reads as a page bug.
   *  Default `"default"` (Chrome's own behaviour), because the opposite need is
   *  real: reproducing a lifecycle bug requires a genuinely throttled tab. */
  backgroundThrottling?: "default" | "disabled";
  /** Which browser engine to launch. Defaults to `"chromium"` everywhere — the
   *  default makes every launch byte-identical to the pre-seam behavior.
   *  chromium, firefox, webkit, and android are all implemented (each via its
   *  adapter); a future-declared engine without an adapter throws
   *  `engine-not-yet-supported` at the launch path (see src/engine/). `android`
   *  is attach-only (real Chrome-on-Android over adb + CDP) — managed/ephemeral
   *  launch refuses with `android-launch-not-supported`. */
  browserType?: EngineKind;
  /** The launch mode the EngineRegistry's `makeAdapter` builds for. The three
   *  session factories (managed / incognito / byob) thread this through so the
   *  per-engine launch/attach branching collapses into one registry lookup —
   *  the factory keeps the MODE concern (option-building), the engine entry owns
   *  the per-engine launch. Defaults to `"managed"` (a bare `makeAdapter(opts)`
   *  with no `launchMode` is the managed launch, matching the 0004-03 §1 safari
   *  example). Internal: never set from the wire — `open_session` carries
   *  `mode`, which the factory maps to this. */
  launchMode?: "managed" | "incognito" | "byob";
  /** The registry id this session is being opened under. Attached (BYOB) modes
   *  file their target lease against it, so two sessions on one Chrome never
   *  claim the same tab. Internal: never set from the wire. */
  sessionId?: string;
  /** The server's operator channel, for a prompt an engine must put to a person
   *  before the session exists (a desktop-app open on a high-reach app). The
   *  session's own bridge wraps the same channel once the session is built.
   *  Internal: never set from the wire. */
  operator?: OperatorChannel | null;
  /** Target desktop app identity for `open_session` when opening a desktop
   *  session on an explicit app (RFC 0025 section 1.3). */
  desktopApp?: { id: string };
  /** Per-server desktop permission runtime (prompt cooldown and live
   *  file-derived allows). Internal: never set from the wire. */
  desktopRuntime?: import("../engine/adapters/desktop/desktop-prompt-cooldown.js").DesktopPolicyRuntime;
}

export interface BrowserSession {
  readonly mode: SessionMode;
  readonly ownsBrowser: boolean;
  /** The engine backing this session. Always `"chromium"` today. */
  readonly engine: EngineKind;
  /** The on-disk profile directory this session launched with. Present on
   *  managed (persistent) launches only — incognito and attached sessions have
   *  no profile of their own. */
  readonly profileDir?: string;
  /** The Playwright `Page` backing this session. OPTIONAL, and deprecated the
   *  moment it became so.
   *
   *  It is optional for exactly one phase, as a compile-error enumeration device
   *  (RFC 0009 P1): the member promised a `Page` that Safari cannot supply and
   *  implemented the promise by throwing `safari-no-playwright-page`, which was the
   *  present-but-unconditionally-throwing port method RFC 0004 named as the L5
   *  violation. That throw is gone: Safari's session now OMITS the member, and
   *  `test/architecture/port-conformance.test.ts` holds every engine's declaration
   *  and its session shape in agreement. Making it optional makes the compiler list every caller that
   *  assumed a `Page`, which is what sizes the remaining phases.
   *
   *  Nothing is designed around the optional form and NO NEW CODE MAY CALL IT.
   *  Page-availability is already declared once, as
   *  `caps.subInterfaces.has("page")`; `if (session.page)` is a second spelling of
   *  that fact and the two can disagree. Read the declaration. RFC 0009 P5 deletes
   *  this member for `playwright?(): PlaywrightSessionHandle`, the engine-named
   *  escape hatch that mirrors `safari?()`.
   *
   *  @deprecated Reach the session through a capability substrate. */
  page?(): Page;
  /** The CDP target this session is leased to. Present on the attached (BYOB)
   *  engines, absent where there is no CDP target (Safari). */
  targetId?(): string;
  /** Raw CDP handle. Optional: present + fully functional on chromium (the only
   *  engine wired today), absent on engines without a CDP escape hatch. This is
   *  the one mandatory interface member that used to hard-gate multi-engine.
   *  Consumers that need the handle route through `requireCdp()` (src/engine/),
   *  which asserts presence with a structured, engine-naming error. */
  cdp?(): CDPSession;
  /** The Safari-native handle — present ONLY on the `safari` engine, the first
   *  engine with no Playwright `Page`. On a Safari session,
   *  the `page` member is ABSENT; consumers that can run on
   *  Safari (snapshot/find/navigate/screenshot/cookies via this handle's
   *  WebDriver Classic + BiDi clients) route through `safari()` instead, and the
   *  capability gate refuses the rest up front. Absent on every other engine. */
  safari?(): SafariSessionHandle;
  /** The native-engine handle — present ONLY on the native-app engines
   *  (`ios-app`, `android-app`). RFC 0008 §1 item 4, which RFC 0009 left standing
   *  and generalised: every engine reaches its own concrete world through an
   *  optional, engine-named accessor, and no engine promises a handle it lacks.
   *
   *  A native session has no Playwright `Page`, no CDP and no DOM, so the `page`,
   *  `cdp` and `targetId` members are all ABSENT and its substrate bundle reads
   *  this handle instead — exactly as the Safari bundle reads `safari()`. The
   *  handle carries the platform, the device id, the app under test and the
   *  `NativeDriver` each adapter drives its own device and screen objects behind.
   *  Absent on every browser engine. */
  native?(): NativeSessionHandle;
  /** The desktop-app handle: present ONLY on `macos-app`, `windows-app` and
   *  `linux-app` (RFC 0016 section 1.2). It carries the app process the session
   *  is bound to, the helper driver and the session's policy. `page`, `cdp`,
   *  `targetId` and `native` are all ABSENT on a desktop session. Absent on
   *  every other engine. */
  desktop?(): DesktopSessionHandle;
  /** Whether Chromium's OS sandbox is on for this browser and why. Present on the
   *  chromium sessions browxai launches (managed and incognito), absent on an
   *  attached browser and on every other engine. Reported by `open_session` and
   *  `list_sessions` (src/session/chromium-sandbox-launch.ts). */
  readonly chromiumSandbox?: SandboxOutcome;
  /** Subscribe to unexpected browser death (disconnect, context close, or page
   *  crash). Returns an unsubscribe function. Absent on non-browser engines. */
  onDead?(listener: (reason: string) => void): () => void;
  close(): Promise<void>;
}
