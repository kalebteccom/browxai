// The BrowserEngine port — the seam beneath the session layer that lets browxai
// drive engines other than Chromium without rewriting the ~139 tools that
// already speak only Playwright's cross-browser surface. See
// docs/ai-context/architecture/engine-adapters.md for the strangler-fig design.
//
// Today Chromium is the only implemented engine. The port exists so the second
// engine (Firefox) lands as a new adapter, not a core rewrite — the proven-seam
// test in architecture-principles.md is satisfied because Firefox/WebKit are the
// committed next engines and every coupling seam is already named.

import type { Browser, BrowserContext, CDPSession, Page } from "playwright-core";

/** The browser engines this port targets. chromium / firefox / webkit are the
 *  desktop engines. `android` is real Chrome-on-Android attached
 *  over adb + CDP — it IS Chromium, so it reuses the CDP substrates verbatim and
 *  declares `deep: true` (every tool, including the CDP-deep ones, works). It is
 *  a DISTINCT kind, not `chromium`, because its launch model is attach-only
 *  (adb socket discovery → `connectOverCDP`) and managed/ephemeral launch on a
 *  phone is not a thing the desktop adapters' shape covers. */
// `safari` is the FIRST non-Playwright engine: real Safari.app driven over
// safaridriver (WebDriver Classic workhorse + experimental BiDi for console/nav
// events), non-BYOB isolated automation windows. It has NO Playwright Page and NO
// CDP, so its session is Safari-native and drives the engine entirely through the
// no-Playwright-Page seam.
// The native-app engines take an `-app` qualifier. `ios-app` drives the iOS
// Simulator's XCUITest element hierarchy over `xcrun simctl` for lifecycle and an
// XCUITest driver for reads and input; `android-app` drives an Android emulator
// over adb's UiAutomator dump and input pipeline (RFC 0008). Neither has a
// Playwright `Page`, CDP, a DOM, a URL or a document, which is why RFC 0009 had
// to land first. Both are DISTINCT from `android`, which keeps its meaning — real
// Chrome on a real phone over adb + CDP, `deep: true`, every tool works. Two
// kinds that both say "android" is a documentation cost, and renaming a shipped
// engine kind would be a breaking config change, so the NEW kinds take the
// qualifier.
//
// `electron` is a desktop Electron application (VS Code, Slack, Discord, …)
// attached over its `--remote-debugging-port`. Like `android` it IS Chromium —
// full CDP, `deep: true`, the verbatim CDP substrates — and like `android` it is
// a DISTINCT kind rather than `chromium` because the protocol surface differs in
// ways the tool gate has to know about, not just the launch shape:
//   - `Target.createTarget` answers "Not supported" (measured, Electron 39.8.8),
//     so the attach pool cannot mint a target and must refuse instead.
//   - Loading a URL into the app's own renderer is the Electron remote-content
//     hazard, so `navigate` is a declared refusal (`refusedTools`).
// Both facts are per-ENGINE capability declarations, and the gate that reads them
// keys on `EngineKind`. A flag on a chromium session would have to be re-read by
// every consumer as a second, undeclared oracle.
//
// `macos-app`, `windows-app` and `linux-app` (RFC 0016) drive a plain desktop
// application through the OS accessibility API and OS input, with no CDP,
// Electron or WebDriver endpoint. One kind per OS: each OS has its own refusals,
// its own helper and its own evidence row. Every kind registers on every OS and
// a session on the wrong OS refuses with `<kind>-os-unsupported`.
export type EngineKind =
  | "chromium"
  | "firefox"
  | "webkit"
  | "android"
  | "safari"
  | "ios-app"
  | "android-app"
  | "electron"
  | "macos-app"
  | "windows-app"
  | "linux-app";

export const ENGINE_KINDS: readonly EngineKind[] = [
  "chromium",
  "firefox",
  "webkit",
  "android",
  "safari",
  "ios-app",
  "android-app",
  "electron",
  "macos-app",
  "windows-app",
  "linux-app",
];

/** Capability-segregated sub-interfaces of the port. An adapter declares which
 *  ones it supports via `EngineCapabilities`; a tool that needs `deep` (CDP) is
 *  refused on an engine that lacks it through the existing capability gate.
 *
 *  The method set is derived from what the session layer + tools ACTUALLY call
 *  today — interface segregation means each sub-interface is only what real
 *  callers need, not a speculative superset.
 *
 *  Today the live port surface is intentionally thin: the session layer is the
 *  only consumer, so the port exposes the lifecycle handles the rest of the
 *  server already builds on (`Page`, `BrowserContext`, optional `CDPSession`).
 *  The sub-interface NAMES below are the typed map of where each engine-specific
 *  behavior lives as adapters grow; they are documented on
 *  `EngineCapabilities`, not yet split into separate method bundles, because
 *  splitting before the second adapter exists would be the speculative
 *  generality the doctrine forbids. */
export type EngineSubInterface =
  | "lifecycle"
  | "navigation"
  | "snapshot"
  | "input"
  | "network"
  | "storage"
  | "script"
  | "emulation"
  | "capture"
  // Element resolution, measurement and reading (RFC 0009 P2). Present iff the
  // engine has an `ElementSubstrate` that can turn a ref or a selector into a
  // live element and read its state — which is what the `verify_*` family, the
  // gesture geometry and `find`'s candidate probes all need.
  //
  // Distinct from `page`, and the distinction is the point: `page` says "there is
  // a Playwright `Page` behind this session", `element` says "this engine can
  // resolve an element". They coincide today only because Playwright is the one
  // engine with an element implementation. RFC 0008's native engines will declare
  // `element` and NOT `page`, and `verify_visible` must run on them — which it
  // cannot if the gate keeps asking about a Playwright object.
  //
  // ABSENT on safari: safaridriver resolves elements over WebDriver Classic
  // element ids, and no implementation drives them yet
  // (`element-substrate-safari.ts` refuses on all four members). So safari refuses
  // the verify family exactly as it did when the gate read `page`.
  | "element"
  // The Playwright-`Page` capability (RFC 0004 D5). Present iff the engine backs
  // a session with a real Playwright `Page` (chromium / firefox / webkit /
  // android); ABSENT on safari (no-Playwright-Page). Declaring page-availability
  // is what closes the Safari LSP leak: a no-Page engine omits this sub-interface
  // and its post-wire skips every Playwright-only step, so no caller reaches the
  // `page()`-throws fallback — replacing the 17 scattered `!== "safari"` guards.
  | "page";

/** Declares what an adapter supports. Composes with the existing per-tool
 *  capability system (util/capabilities.ts) — this is the ENGINE dimension.
 *  Chromium declares every sub-interface plus `deep`, so nothing is newly gated
 *  today. An adapter that lacks `deep` (no CDP escape hatch) declares
 *  `deep: false`; the ~19 CDP-hard tools are then refused on it
 *  through the capability gate, not by throwing a vague error mid-call. */
export interface EngineCapabilities {
  readonly engine: EngineKind;
  /** Sub-interfaces this adapter implements. Chromium: all of them. */
  readonly subInterfaces: ReadonlySet<EngineSubInterface>;
  /** Whether the adapter exposes the `Deep` (raw-CDP) escape hatch — the typed
   *  home for the ~19 CDP-hard operations. Chromium: true. Firefox/WebKit will
   *  declare false and gate those tools. */
  readonly deep: boolean;
  /** Tools this engine refuses BY NAME, mapped to the reason the refusal exists.
   *  The third gate dimension, and the one for a tool that neither needs `deep`
   *  nor a missing sub-interface — it would RUN, and running it is the harm.
   *
   *  `navigate` on electron is the case that forced it: `page.goto()` loads the
   *  page INTO the application's own renderer process, which on many Electron apps
   *  is privileged (a preload script exposes IPC to the main process) — and it
   *  discards every scrap of the app's in-memory renderer state on the way.
   *  The mechanism is present (electron declares `navigation`; `go_back` /
   *  `go_forward` both work on it), so omitting the sub-interface would
   *  refuse two working tools to gate one, and the sub-interface-conformance
   *  gate forbids omitting `navigation` at all — it is one of the four an engine
   *  cannot be an engine without.
   *
   *  Omitted on every engine that refuses nothing by name, which is all of them
   *  but electron. */
  readonly refusedTools?: ReadonlyMap<string, string>;
}

/** A live engine-backed session. The adapter owns engine selection + launch;
 *  the rest of the server consumes these handles exactly as it did before the
 *  seam existed — `page()` / `context()` are the cross-browser surface, `cdp()`
 *  is the engine-specific (Chromium) escape hatch and is now OPTIONAL.
 *
 *  `cdp()` was a mandatory member of `BrowserSession`; that single line hard-
 *  gated multi-engine because `newCDPSession` throws off-Chromium. It is now a
 *  capability the adapter exposes: present + fully functional on Chromium,
 *  absent on engines without CDP. Consumers that need it go through
 *  `requireCdp()` (see ./session-cdp.ts), which asserts presence with a
 *  structured, engine-naming error — never a silent failure. */
export interface EngineSession {
  readonly engine: EngineKind;
  readonly capabilities: EngineCapabilities;
  page(): Page;
  context(): BrowserContext;
  /** Raw CDP handle. Present only when `capabilities.deep` is true (Chromium).
   *  Undefined on engines without a CDP escape hatch. */
  cdp?(): CDPSession;
  close(): Promise<void>;
}

/** Internal handles an adapter wires up at launch, before the session-layer
 *  bookkeeping (buffers, bridge, policies) attaches to them. */
export interface EngineLaunchHandles {
  browser?: Browser;
  context: BrowserContext;
  page: Page;
  cdp?: CDPSession;
}
