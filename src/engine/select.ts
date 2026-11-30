// Engine selection. The launch path resolves an `EngineKind` to a Playwright
// browser-type and rejects the not-yet-implemented engines with a structured
// error — the doctrine's no-silent-no-op rule: an unsupported engine must fail
// loudly, naming the engines that are available, not quietly fall back to
// Chromium.

import { chromium, firefox, webkit, type BrowserType } from "playwright-core";
import type { EngineKind } from "./types.js";

// `android` resolves to Playwright's `chromium` BrowserType — Chrome-on-Android
// speaks full CDP, so the adapter attaches with `chromium.connectOverCDP(wsUrl)`
// over an adb-forwarded socket, reusing the exact Chromium transport.
// `safari` has NO entry: it is the first non-Playwright engine (driven over
// safaridriver, not a Playwright BrowserType), so `resolveBrowserType` is never
// the path for it — the SafaridriverHybridAdapter owns its own transport. The map
// is `Partial` to make that explicit at the type level.
const BROWSER_TYPES: Partial<Record<EngineKind, BrowserType>> = {
  chromium,
  firefox,
  webkit,
  android: chromium,
  // `electron` resolves to Playwright's `chromium` BrowserType for the same
  // reason android does — an Electron app IS Chromium and the adapter attaches
  // with `chromium.connectOverCDP(endpoint)` over the app's loopback debugging
  // port, reusing the exact Chromium transport.
  electron: chromium,
};

/** Engines wired today. Chromium + Firefox (Playwright's bundled Juggler build)
 *  + WebKit (Playwright's bundled WebKit build — the WebKit-ENGINE correctness
 *  lane, NOT Safari) + Android (real Chrome-on-Android attached over adb + CDP —
 *  full CDP, `deep: true`) + Safari (REAL Safari.app over safaridriver — the
 *  first non-Playwright engine, no Playwright Page, curated subset) + iOS-app and
 *  Android-app (the NON-BROWSER engines — an app on the iOS Simulator over
 *  XCUITest, and a React Native app on an Android emulator over adb) + Electron (a
 *  desktop Electron app attached over its --remote-debugging-port — full CDP,
 *  `deep: true`, attach-only) + the three desktop-app engines (RFC 0016), which
 *  register and refuse until their helpers ship. All eleven `EngineKind` members
 *  are accepted; the
 *  no-silent-no-op selection error remains for any future engine declared before
 *  its adapter lands. */
export const IMPLEMENTED_ENGINES: readonly EngineKind[] = [
  "chromium",
  "firefox",
  "webkit",
  "android",
  "safari",
  // The NON-BROWSER engines (RFC 0008): the iOS Simulator's XCUITest hierarchy
  // over `simctl` plus an XCUITest driver, and an Android emulator over adb's
  // UiAutomator dump and input pipeline. Like safari neither has a Playwright
  // `BrowserType`, so neither has a `BROWSER_TYPES` entry below and
  // `resolveBrowserType` is never their path — each engine owns its transport.
  // Both are additionally gated on the `native-device` capability at session
  // creation.
  "ios-app",
  "android-app",
  // The DESKTOP-app engine: an Electron application attached over its
  // `--remote-debugging-port`. It IS Chromium, so it maps to the chromium
  // `BrowserType` above and reuses the CDP transport verbatim; it is attach-only
  // and rides the `byob-attach` capability at session creation.
  "electron",
  // The plain desktop-app engines (RFC 0016). Accepted by name so the refusal is
  // the engine's own: each needs `native-desktop` at session creation, refuses
  // on the wrong OS, and refuses on the right one until its helper ships.
  "macos-app",
  "windows-app",
  "linux-app",
];

export class EngineNotYetSupportedError extends Error {
  readonly engine: EngineKind;
  constructor(engine: EngineKind) {
    super(
      `engine-not-yet-supported: "${engine}" is declared but not yet implemented. ` +
        `${IMPLEMENTED_ENGINES.join(", ")} are wired today. ` +
        `Use browserType:"chromium" (the default) or any of ${IMPLEMENTED_ENGINES.slice(1)
          .map((k) => `"${k}"`)
          .join(", ")}.`,
    );
    this.name = "EngineNotYetSupportedError";
    this.engine = engine;
  }
}

/** Map an `EngineKind` to the Playwright `BrowserType` that drives it. Throws
 *  `EngineNotYetSupportedError` for engines without an adapter yet. The mapping
 *  is `playwright[browserType]` — the same surface every Playwright client
 *  selects on. */
export function resolveBrowserType(engine: EngineKind): BrowserType {
  if (!IMPLEMENTED_ENGINES.includes(engine)) {
    throw new EngineNotYetSupportedError(engine);
  }
  // chromium + firefox + webkit + android all reach here today (android maps to
  // the chromium BrowserType — it attaches to real Chrome-on-Android over CDP).
  // safari has no Playwright BrowserType (it is driven over safaridriver), so it
  // is not in BROWSER_TYPES — the guard keeps this total without a fake mapping.
  const browserType = BROWSER_TYPES[engine];
  if (!browserType) {
    throw new EngineNotYetSupportedError(engine);
  }
  return browserType;
}

/** Raised when the operator names an engine that browxai does not implement —
 *  the top-level `BROWX_ENGINE` / `--engine` validation error. Distinct from
 *  `EngineNotYetSupportedError` (which guards a *declared-but-unadaptered*
 *  `EngineKind` at the launch path): this one fires on an arbitrary operator
 *  string (a typo, an unsupported browser, …) that is not even a known engine,
 *  BEFORE the server starts. The message lists the implemented engines so the fix
 *  is in the error. */
export class UnknownEngineError extends Error {
  readonly value: string;
  constructor(value: string) {
    super(
      `engine "${value}" is not available. Use one of: ${IMPLEMENTED_ENGINES.join(", ")} ` +
        "(set BROWX_ENGINE or --engine, or pass `engine` to open_session).",
    );
    this.name = "UnknownEngineError";
    this.value = value;
  }
}

/** Validate an operator-supplied engine string against `IMPLEMENTED_ENGINES`.
 *  Returns the value narrowed to `EngineKind` on success; throws
 *  `UnknownEngineError` (structured, listing the valid engines) otherwise. The
 *  comparison is exact + case-sensitive: engine kinds are lowercase tokens, and
 *  silently accepting `Firefox`/`FIREFOX` would mask a misconfiguration. */
export function validateEngine(value: string): EngineKind {
  if ((IMPLEMENTED_ENGINES as readonly string[]).includes(value)) {
    return value as EngineKind;
  }
  throw new UnknownEngineError(value);
}

/** Resolve the operator's engine selection for the MCP server. Precedence:
 *  an explicit `--engine <kind>` CLI flag wins over the `BROWX_ENGINE` env var,
 *  which wins over the default `chromium`. Both inputs are validated against
 *  `IMPLEMENTED_ENGINES`; an unknown value throws `UnknownEngineError`. Returns
 *  `undefined` when neither is set, so the caller can omit `browserType` and let
 *  `server.ts` apply its own default (byte-identical to never passing the option).
 *
 *  Pure over (argv, env) so it unit-tests without a browser. Mirrors the inline
 *  env/flag idiom the rest of cli.ts uses (BROWX_HEADLESS, BROWX_ATTACH_CDP),
 *  lifted into a function only because it carries validation + precedence worth
 *  testing in isolation. */
export function resolveEngineSelection(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): EngineKind | undefined {
  const flag = readEngineFlag(argv);
  if (flag !== undefined) return validateEngine(flag);
  const fromEnv = env.BROWX_ENGINE?.trim();
  if (fromEnv) return validateEngine(fromEnv);
  return undefined;
}

/** Extract the `--engine <kind>` / `--engine=<kind>` value from an argv slice,
 *  or undefined when the flag is absent. A bare trailing `--engine` with no
 *  value throws (an obvious operator mistake, not a silent no-op). */
function readEngineFlag(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--engine") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error("--engine requires a value, e.g. `--engine firefox`. See BROWX_ENGINE.");
      }
      return next;
    }
    if (arg.startsWith("--engine=")) {
      return arg.slice("--engine=".length);
    }
  }
  return undefined;
}
