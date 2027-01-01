// PlaywrightWebKitAdapter — the THIRD BrowserEngine adapter.
// It mirrors PlaywrightFirefoxAdapter's three launch shapes over
// `resolveBrowserType("webkit")` (Playwright's bundled WebKit build — the
// WebKit-ENGINE correctness lane, NOT Safari; a real-Safari surface is a
// separate, tiered companion product, never a browxai engine
// adapter). Like the Firefox adapter it mints NO eager CDP session — WebKit has
// no CDP at all (measured: `newCDPSession` throws "CDP session is only available
// in Chromium"), and `WEBKIT_CAPABILITIES` declares `deep: false`, so the raw-CDP
// escape hatch is absent and the ~26 CDP-deep tools structured-refuse via the
// CAPABILITY-based engine gate (src/engine/tool-gate.ts) with NO per-engine edit
// — the gate keys on `deep:false`, not an engine name, so a new engine that drops
// `deep` auto-gates. That is the open/closed-correct design the doctrine asks for.
//
// Dependency direction (architecture doctrine): port → adapter → Playwright. The
// adapter delegates directly to Playwright on the per-action path exactly like
// the chromium + firefox ones — no added allocation on the hot path.
//
// Substrates: both already engine-agnostic. WebKit (CDP-absent) selects the
// page-side `PlaywrightSnapshotSubstrate` walker (`snapshotSubstrateFor` keys on
// CDP capability, not engine name), so `snapshot`/`find`/`navigate`/`click`/
// `fill`/`text_search`/`extract`/`set_of_marks`/`plan` work on WebKit with no
// substrate code change. The network slice rides the Playwright-event substrate
// (selected by `networkSubstrateFor` on CDP absence, same as Firefox).
//
// Persistent mode: measured against the installed Playwright, WebKit DOES support
// `launchPersistentContext` (unlike the "persistent-mode-on-WebKit is a
// known loss" caveat, which is about real-Safari, not the WebKit engine build) —
// so the managed path is real. Should a future Playwright/WebKit build drop it,
// the launch throws and the session factory surfaces it; the reserved structured
// reason name is `webkit-persistent-not-supported`.

import type { BrowserContextOptions, LaunchOptions } from "playwright-core";
import { resolveBrowserType } from "../select.js";
import { capabilitiesFor } from "../capabilities.js";
import { withInstallHint } from "../../util/missing-browser-hint.js";
import type { EngineCapabilities, EngineKind, EngineLaunchHandles } from "../types.js";
import {
  awaitWithAbortCleanup,
  openEphemeralHandles,
  openPersistentHandles,
  throwIfAborted,
  withDiagnosticHints,
} from "./playwright-launch-helpers.js";

/** Persistent (managed) launch spec — the subset the managed factory passes to
 *  `launchPersistentContext`. Same shape as the chromium/firefox adapters' so the
 *  session factories thread one spec regardless of engine. */
export interface WebKitPersistentLaunchSpec {
  profileDir: string;
  options: Parameters<ReturnType<typeof resolveBrowserType>["launchPersistentContext"]>[1];
}

/** Ephemeral (incognito) launch spec — a `launch` + `newContext` pair. */
export interface WebKitEphemeralLaunchSpec {
  launchOptions: LaunchOptions;
  contextOptions: BrowserContextOptions;
}

/** The WebKit engine adapter. One instance per launch; it owns engine selection
 *  and surfaces the handles the session layer wires its bookkeeping onto. Like
 *  the firefox adapter it carries no `cdp` on its handles — WebKit has no CDP
 *  escape hatch (measured: `newCDPSession` throws off Chromium). */
export class PlaywrightWebKitAdapter {
  readonly engine: EngineKind = "webkit";
  readonly capabilities: EngineCapabilities;

  constructor() {
    // webkit always has a declaration (see capabilities.ts).
    this.capabilities = capabilitiesFor("webkit")!;
  }

  /** Persistent-profile launch — wraps `launchPersistentContext`. No eager CDP
   *  session (WebKit has none). Mirrors the firefox adapter's shape. If a future
   *  WebKit build lacks persistent-context support, `launchPersistentContext`
   *  throws and the failure surfaces through the session factory (the
   *  `webkit-persistent-not-supported` reason is reserved for a structured refusal). */
  async launchPersistent(
    spec: WebKitPersistentLaunchSpec,
    signal?: AbortSignal,
  ): Promise<EngineLaunchHandles> {
    throwIfAborted(signal);
    const browserType = resolveBrowserType(this.engine);
    const context = await awaitWithAbortCleanup(
      browserType.launchPersistentContext(spec.profileDir, spec.options).catch((err: unknown) => {
        throw withDiagnosticHints(withInstallHint("webkit", err), spec.options?.headless, "webkit");
      }),
      signal,
    );
    return openPersistentHandles(context, this.engine, signal);
  }

  /** Ephemeral launch — wraps `launch` + `newContext`. No eager CDP session. */
  async launchEphemeral(
    spec: WebKitEphemeralLaunchSpec,
    signal?: AbortSignal,
  ): Promise<EngineLaunchHandles> {
    throwIfAborted(signal);
    const browserType = resolveBrowserType(this.engine);
    const browser = await awaitWithAbortCleanup(
      browserType.launch(spec.launchOptions).catch((err: unknown) => {
        throw withDiagnosticHints(
          withInstallHint("webkit", err),
          spec.launchOptions.headless,
          "webkit",
        );
      }),
      signal,
    );
    return openEphemeralHandles(browser, spec.contextOptions, signal);
  }

  /** BYOB attach. WebKit has no CDP attach client and no BiDi attach client
   *  either (Safari has not shipped BiDi as of June 2026), and the
   *  WebKit engine build exposes no remote-debugging attach surface browxai can
   *  drive. Per the doctrine's no-silent-no-op rule this rejects with a
   *  structured, RFC-naming error rather than failing quietly. Promise-returning
   *  (not `async`) so the eslint require-await rule is honest: there is no awaited
   *  work — it is a structured refusal. */
  attach(_endpoint: string): Promise<EngineLaunchHandles> {
    return Promise.reject(
      new Error(
        "webkit-attach-not-supported: browxai cannot attach to a running WebKit or Safari over " +
          "CDP or BiDi. WebKit has no CDP, and Safari does not offer WebDriver BiDi, so automation " +
          "always runs in a clean managed window. Use a managed WebKit session, or a chromium " +
          "session if you need to attach to a running browser.",
      ),
    );
  }
}
