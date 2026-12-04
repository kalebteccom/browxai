// Per-engine capability declarations — the ENGINE dimension that composes with
// the per-tool capability system in util/capabilities.ts. An adapter declares
// which port sub-interfaces it implements and whether it exposes the `Deep`
// (raw-CDP) escape hatch; the per-tool gate consults this to refuse a CDP-hard
// tool on an engine that can't run it.
//
// Chromium declares EVERYTHING — every sub-interface plus `deep` — so no tool
// is newly gated; that is what makes the chromium path byte-identical.
// Firefox declares the cross-browser sub-interfaces but `deep: false`: the
// Juggler build over Playwright has no raw-CDP escape hatch (`newCDPSession`
// throws on Firefox — measured), so the ~19 CDP-hard tools
// structured-refuse on it. WebKit is the same shape — all nine cross-
// browser sub-interfaces, `deep: false` (WebKit has no CDP at all — measured:
// `newCDPSession` throws "CDP session is only available in Chromium"). Android
// is the standout: it IS Chromium (attached over adb + CDP), so it declares
// `deep: true` like desktop Chromium — every tool, including the CDP-deep ones,
// works, and no new substrate is needed (the CDP substrates serve it verbatim).

import type { EngineCapabilities, EngineKind, EngineSubInterface } from "./types.js";

// The full Playwright-backed sub-interface set — every cross-browser
// sub-interface PLUS `element` (RFC 0009 P2: they all resolve elements through
// `PlaywrightElementSubstrate`) and `page` (RFC 0004 D5: they all back a real
// Playwright `Page`). Safari declares its own subset below and omits both, which
// is what its post-wire and the verify-family gate key off.
const ALL_SUB_INTERFACES: readonly EngineSubInterface[] = [
  "lifecycle",
  "navigation",
  "snapshot",
  "input",
  "network",
  "storage",
  "script",
  "emulation",
  "capture",
  "element",
  "page",
];

/** Chromium supports the whole port surface, including the CDP escape hatch.
 *  Declaring everything is what makes the chromium path byte-identical: the
 *  engine dimension is present but gates nothing. */
export const CHROMIUM_CAPABILITIES: EngineCapabilities = {
  engine: "chromium",
  subInterfaces: new Set(ALL_SUB_INTERFACES),
  deep: true,
};

/** Firefox (Playwright's bundled Juggler build, the default cross-browser lane).
 *  It serves the same cross-browser sub-interfaces as Chromium — Playwright
 *  abstracts navigation, input, storage, script, emulation, capture, and the
 *  snapshot / network substrates (the latter two move onto Playwright-portable
 *  mechanisms) — but exposes NO `deep` (raw-CDP) escape hatch. `deep: false` is what
 *  the engine gate keys on to refuse the ~19 CDP-hard tools (perf / coverage /
 *  heap / CPU throttle / SW interception / extensions / pdf) with a hint. */
export const FIREFOX_CAPABILITIES: EngineCapabilities = {
  engine: "firefox",
  subInterfaces: new Set(ALL_SUB_INTERFACES),
  deep: false,
};

/** WebKit (Playwright's bundled WebKit build — the WebKit-ENGINE correctness lane,
 *  NOT Safari). It serves the same nine cross-browser sub-interfaces
 *  as Chromium/Firefox (Playwright abstracts navigation, input, storage, script,
 *  emulation, capture, and the snapshot substrate — the page-side walker serves
 *  WebKit just as it serves Firefox; the network substrate ports onto Playwright
 *  events) — but exposes NO `deep` (raw-CDP) escape hatch. WebKit has no
 *  CDP at all (measured: `newCDPSession` throws "CDP session is only available in
 *  Chromium"), so `deep: false` is what the CAPABILITY-based engine gate keys on
 *  to refuse the ~26 CDP-deep tools with a hint — no per-engine gate edit. */
export const WEBKIT_CAPABILITIES: EngineCapabilities = {
  engine: "webkit",
  subInterfaces: new Set(ALL_SUB_INTERFACES),
  deep: false,
};

/** Android (real Chrome-on-Android attached over adb + CDP). The
 *  STANDOUT among the non-chromium engines: Android Chrome speaks FULL CDP, so
 *  this engine exposes the `deep` (raw-CDP) escape hatch just like desktop
 *  Chromium — `deep: true`. That single fact is why Android needs NO new
 *  substrate: the CDP capability signal routes it through the EXISTING
 *  `CdpSnapshotSubstrate` + `CdpNetworkSubstrate` (via `snapshotSubstrateFor` /
 *  `networkSubstrateFor`, which key on CDP presence), and the capability-based
 *  engine gate auto-ALLOWS every tool (it refuses only on `deep: false`). So
 *  unlike firefox/webkit, EVERYTHING works on Android — the CDP-deep tools too
 *  (perf / coverage / heap / cpu / clock / CDP input dispatch / closed-shadow).
 *  The only Android-specific limits are launch-shape, not capability: managed /
 *  ephemeral launch isn't a thing on a phone (the adapter's launch path returns
 *  a structured `android-launch-not-supported` — Android is attach-only). */
export const ANDROID_CAPABILITIES: EngineCapabilities = {
  engine: "android",
  subInterfaces: new Set(ALL_SUB_INTERFACES),
  deep: true,
};

/** Safari (real Safari.app over safaridriver, the FIRST non-Playwright,
 *  non-CDP engine). A curated SUBSET, not the full port:
 *  Classic owns input/capture(screenshot)/cookies + navigation + exec; experimental
 *  BiDi owns script + browsingContext nav/lifecycle/viewport + the console/nav
 *  events. NETWORK is omitted entirely — Safari has no protocol-level network tap
 *  or interception at all (worse than firefox/webkit, which get the Playwright-event
 *  substrate), so the network tools must REFUSE on Safari, not skip. EMULATION is
 *  omitted too — only `browsingContext.setViewport` works; the rest of the emulation
 *  surface (geolocation/locale/timezone/UA/network-conditions/CPU/clock) is absent,
 *  so it gates uniformly. ELEMENT is omitted (RFC 0009 P2): safaridriver resolves
 *  elements over WebDriver Classic element ids and no ElementSubstrate drives them
 *  yet, so the verify family refuses here — the same refusal it already produced
 *  when that gate read `page`, which safari also omits. `deep: false` (no CDP)
 *  gates the ~26 CDP-deep tools via the existing caps.deep gate with no per-engine
 *  edit. */
/** Safari refuses `shortcut` by name. Its WebDriver Classic lane sends keys
 *  into one element as text (`press` with a target), with no page-level chord and
 *  no held modifier, and the handled report needs a Playwright `Page`. */
const SAFARI_REFUSED_TOOLS: ReadonlyMap<string, string> = new Map([
  [
    "shortcut",
    "The safari engine has no key-chord path: safaridriver sends keys into one element as " +
      "text, with no held modifier. Use `press` on a target element for a single key, or open " +
      'a chromium session (`open_session({ engine: "chromium" })`) for chords.',
  ],
]);

export const SAFARI_CAPABILITIES: EngineCapabilities = {
  engine: "safari",
  subInterfaces: new Set<EngineSubInterface>([
    "lifecycle",
    "navigation",
    "snapshot",
    "input",
    "storage",
    "script",
    "capture",
  ]),
  deep: false,
  refusedTools: SAFARI_REFUSED_TOOLS,
};

/** ios-app (the iOS Simulator over XCUITest — the FIRST native-app engine, and the
 *  first with no document at all). A curated SUBSET, and each omission is a thing
 *  the platform genuinely does not have rather than a thing not written yet:
 *
 *  DECLARED. `lifecycle` (boot / install / launch / terminate over `simctl`),
 *  `navigation` (deep links — `simctl openurl`; there is no address bar and no
 *  history stack), `snapshot` (the XCUITest accessibility hierarchy, which is
 *  richer than a DOM walk), `input` (tap, element-scoped set-value, key input,
 *  scroll, and swipe and pinch as real XCUITest primitives), `capture`
 *  (`simctl io screenshot`) and `element` — the native engines are what RFC 0009
 *  P2 split `element` from `page` FOR, and the verify family runs here.
 *
 *  OMITTED. `page`: there is no Playwright `Page`, no document and no frame tree.
 *  `network`: there is no protocol-level tap on a native app without a system
 *  proxy or a VPN profile, and installing either is the operator's decision.
 *  `storage`: cookies / localStorage / IndexedDB / the Cache API are
 *  document-scoped web-platform stores. `script`: a release-configuration app has
 *  no scriptable context, and reaching into a development bridge would be a
 *  different trust posture. `emulation`: geolocation, appearance and reduced
 *  motion are DEVICE settings that outlive the session, not per-session overrides.
 *
 *  `deep: false` — no CDP — gates the CDP-deep tools through the existing
 *  `caps.deep` gate with no per-engine edit. */
/** Tools every phone native-app engine refuses by name. `act_and_diff` diffs a
 *  DOM (`classDelta`, `styleDelta`, `attrDelta` inside a CSS `scope`), which a
 *  native app does not have. `shortcut` sends modifier chords, and neither
 *  phone input path has one: XCUITest and `adb shell input` send one key or
 *  button at a time, with no held Control, Command or Shift. */
const PHONE_REFUSED_TOOLS: ReadonlyMap<string, string> = new Map([
  [
    "act_and_diff",
    "act_and_diff diffs a DOM, and an app on a phone has none. Run the action on its own and " +
      "call `snapshot` before and after it.",
  ],
  [
    "shortcut",
    "This engine has no key-chord path: the phone's input pipeline sends one key or button at " +
      "a time, with no held modifier. Use `press` for a single key (`enter`, `back`, a " +
      "character) or tap the control the shortcut would trigger.",
  ],
]);

export const IOS_APP_CAPABILITIES: EngineCapabilities = {
  engine: "ios-app",
  subInterfaces: new Set<EngineSubInterface>([
    "lifecycle",
    "navigation",
    "snapshot",
    "input",
    "capture",
    "element",
  ]),
  deep: false,
  refusedTools: PHONE_REFUSED_TOOLS,
};

/** Android-app (a React Native app on an emulator, over adb — RFC 0008 P2). The
 *  first NON-BROWSER engine, and its subset is smaller than Safari's for reasons
 *  that are facts about the platform rather than gaps in the adapter:
 *
 *  DECLARED. `lifecycle` / `navigation` / `snapshot` / `input` are the four every
 *  engine must declare, and a native session honours all four: it opens and closes
 *  a device lease, `navigate` opens a deep link, `snapshot` composes the
 *  UiAutomator view hierarchy into `A11yNode`, and the whole input pipeline is
 *  real OS input. `capture` is `adb exec-out screencap`. `element` is a testID
 *  query against a freshly-dumped hierarchy, which is what lets the `verify_*`
 *  family and the gesture geometry run — RFC 0009 P2 split `element` from `page`
 *  precisely so a Page-free engine could declare it.
 *
 *  OMITTED, each because the platform has no such thing:
 *  - `network` — there is no protocol-level tap on a native app without a system
 *    proxy or a VPN profile, and installing either is the operator's decision,
 *    which browxai never makes on their behalf (RFC 0008, Honest limits).
 *  - `storage` — cookies, localStorage, IndexedDB and the Cache API are web
 *    storage. An app's data lives in its private sandbox and is reached with
 *    `app_reset`, not with a cookie jar.
 *  - `script` — there is no scriptable context in a release-configuration React
 *    Native app, and reaching into a dev bridge would be a different trust
 *    posture. `eval_js` / `poll_eval` refuse.
 *  - `emulation` — geolocation, colour scheme and reduced motion are device
 *    SETTINGS here, not per-session overrides; changing them would outlive the
 *    session and mutate the operator's device.
 *  - `page` — no Playwright `Page`, the same as safari.
 *
 *  `deep: false`: no CDP anywhere near a native app, so the CDP-hard tools refuse
 *  through the existing gate with no per-engine edit. */
export const ANDROID_APP_CAPABILITIES: EngineCapabilities = {
  engine: "android-app",
  subInterfaces: new Set<EngineSubInterface>([
    "lifecycle",
    "navigation",
    "snapshot",
    "input",
    "capture",
    "element",
  ]),
  deep: false,
  refusedTools: PHONE_REFUSED_TOOLS,
};

/** The one tool `electron` refuses by name. `navigate` would RUN — that is the
 *  problem. It loads a URL INTO the application's own renderer process, which is
 *  a privileged place on many Electron apps: a preload script routinely exposes
 *  IPC to the main process there, and the app's own document is often a
 *  `file://`-class origin. Putting arbitrary web content in it is the Electron
 *  remote-content hazard, and it holds however the app copes afterwards.
 *
 *  ON RECOVERY — what the measurement actually said. The first draft of this
 *  reason claimed the app never comes back. That is wrong, at least here: driving
 *  VS Code 1.122.1 / Electron 39.8.8 to `https://example.com` and then calling
 *  `goBack` restored `workbench.html` and the workbench re-rendered (172 monaco
 *  elements, title back). What is gone either way is every scrap of in-memory
 *  renderer state — open editors, unsaved buffers, the app's whole store. Whether
 *  the bootstrap survives a re-navigation at all is per-app and per-version: VS
 *  Code re-bootstraps from a document, while an app that received its state over
 *  IPC once at first load and never re-requests it comes back empty. Untested
 *  elsewhere; browxai does not have the operator's Slack to experiment on.
 *
 *  `go_back` / `go_forward` are NOT here: they operate within the renderer's own
 *  history and are exactly what the app's own keyboard shortcuts do. `go_back`
 *  is what recovered the window in the measurement above. There is no `reload`
 *  tool; an agent that needs one uses the app's own reload command, the menu
 *  item or shortcut the app defines (VS Code has the Developer: Reload Window
 *  command, with no default shortcut). */
const ELECTRON_REFUSED_TOOLS: ReadonlyMap<string, string> = new Map([
  [
    "navigate",
    "Loading a URL into an attached Electron app would run that page inside the " +
      "app's own renderer process, which is privileged on many Electron apps (a preload " +
      "script exposes IPC to the main process). It would also replace the app's " +
      "document and lose all in-memory state, such as open editors and unsaved buffers. " +
      "Drive the app through its own UI: click, press and fill on the elements `snapshot` " +
      "and `find` return. `go_back` and `go_forward` stay on the app's own document and are allowed. " +
      "To fetch a URL, open a separate chromium session " +
      '(`open_session({ engine: "chromium" })`).',
  ],
]);

/** Electron (a desktop Electron application attached over its
 *  `--remote-debugging-port`). Like android it IS Chromium and speaks FULL CDP, so
 *  it declares `deep: true` and needs no new substrate — the CDP snapshot/network
 *  substrates and the full Playwright post-wire serve it verbatim. Measured
 *  against VS Code 1.122.1 / Electron 39.8.8: `snapshot` returned a 132-line tree
 *  in 36ms, `find` ranked three real candidates with bboxes, and the `locatorFor`
 *  behind them resolved to exactly one element. 113 of 118 named refs held across
 *  two consecutive snapshots.
 *
 *  Every sub-interface is declared, including `navigation` — the renderer has a
 *  real history and `go_back` / `go_forward` both work on it. The ONE
 *  navigation verb that must not run is `navigate`, and it is declared in
 *  `refusedTools` above rather than by dropping the sub-interface, because
 *  dropping it would refuse two working tools to gate one (and `navigation` is
 *  one of the four sub-interfaces no engine may omit).
 *
 *  The other Electron limit is not a capability but a lease shape:
 *  `Target.createTarget` answers "Not supported" (measured), so the attach pool
 *  claims pre-existing renderer targets and structured-refuses when they are all
 *  leased. That lives in the attach lane (`session/attach-pool.ts`), where the
 *  pool can name which sessions hold what. */
export const ELECTRON_CAPABILITIES: EngineCapabilities = {
  engine: "electron",
  subInterfaces: new Set(ALL_SUB_INTERFACES),
  deep: true,
  refusedTools: ELECTRON_REFUSED_TOOLS,
};

/** The five tools every desktop-app engine refuses by name (RFC 0016 section 4,
 *  D24). Each would reach a working code path on a declared sub-interface, so
 *  neither of the other two gate dimensions can say no to it. */
const DESKTOP_REFUSED_TOOLS: ReadonlyMap<string, string> = new Map([
  [
    "navigate",
    "A desktop app has no address browxai may load. A link into another app is a launch, and " +
      "launches go through BROWX_DESKTOP_APPS: use `desktop_app_launch` for an app on that list. " +
      "Drive this app through its own controls with `snapshot`, `find`, `click` and `fill`.",
  ],
  [
    "go_back",
    "A desktop app has no history browxai may drive. Use the app's own back control: find it " +
      "with `snapshot` or `find` and `click` it, or `press` the app's own shortcut.",
  ],
  [
    "go_forward",
    "A desktop app has no history browxai may drive. Use the app's own forward control: find " +
      "it with `snapshot` or `find` and `click` it, or `press` the app's own shortcut.",
  ],
  [
    "set_viewport",
    "The window belongs to the operator's desktop, and resizing it is not something a desktop " +
      "session does in this version. Read the window's frame from `desktop_window_list`.",
  ],
  [
    "act_and_diff",
    "act_and_diff diffs a DOM, and a desktop app has none. Run the action on its own and call " +
      "`snapshot` before and after it.",
  ],
]);

/** The capability row all three desktop-app engines share (RFC 0016 section 1.1).
 *
 *  DECLARED. `lifecycle` (launch, attach, close), `navigation` (mandatory for any
 *  engine; every navigation tool refuses by name above), `snapshot` (the OS
 *  accessibility tree), `input` (element actions, pointer, keyboard), `capture`
 *  (window screenshots) and `element` (a ref resolved against a fresh tree, which
 *  runs the `verify_*` family).
 *
 *  OMITTED. `network`: a desktop app has no protocol tap browxai may read.
 *  `storage`: no web storage. `script`: no scriptable context browxai may enter.
 *  `emulation`: locale, time zone and appearance are OS settings that outlive the
 *  session. `page`: no Playwright `Page`.
 *
 *  `deep: false`: no CDP. */
function desktopCapabilities(engine: EngineKind): EngineCapabilities {
  return {
    engine,
    subInterfaces: new Set<EngineSubInterface>([
      "lifecycle",
      "navigation",
      "snapshot",
      "input",
      "capture",
      "element",
    ]),
    deep: false,
    refusedTools: DESKTOP_REFUSED_TOOLS,
  };
}

/** macOS apps through the Accessibility API, from a signed helper (RFC 0016 Phase 1). */
export const MACOS_APP_CAPABILITIES: EngineCapabilities = desktopCapabilities("macos-app");
/** Windows apps through UI Automation, from a signed helper (RFC 0016 Phase 2). */
export const WINDOWS_APP_CAPABILITIES: EngineCapabilities = desktopCapabilities("windows-app");
/** Linux apps through AT-SPI2, from a helper (RFC 0016 Phase 3). */
export const LINUX_APP_CAPABILITIES: EngineCapabilities = desktopCapabilities("linux-app");

const DECLARATIONS: Partial<Record<EngineKind, EngineCapabilities>> = {
  chromium: CHROMIUM_CAPABILITIES,
  firefox: FIREFOX_CAPABILITIES,
  webkit: WEBKIT_CAPABILITIES,
  android: ANDROID_CAPABILITIES,
  safari: SAFARI_CAPABILITIES,
  "ios-app": IOS_APP_CAPABILITIES,
  "android-app": ANDROID_APP_CAPABILITIES,
  electron: ELECTRON_CAPABILITIES,
  "macos-app": MACOS_APP_CAPABILITIES,
  "windows-app": WINDOWS_APP_CAPABILITIES,
  "linux-app": LINUX_APP_CAPABILITIES,
};

/** The capability declaration for an engine. All eleven engine kinds have
 *  declarations today; the partial map keeps room for engines whose adapter
 *  hasn't landed yet (returns undefined for those). */
export function capabilitiesFor(engine: EngineKind): EngineCapabilities | undefined {
  return DECLARATIONS[engine];
}
