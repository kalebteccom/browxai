// PlaywrightFirefoxAdapter — the second BrowserEngine adapter, the proof the
// port generalizes to a second engine. It mirrors PlaywrightChromiumAdapter's
// three launch shapes over `resolveBrowserType("firefox")` (Playwright's bundled
// Juggler Firefox, the default supported lane) — but it mints NO eager CDP
// session: `newCDPSession` throws on Firefox (measured), and Firefox declares
// `deep: false`, so the raw-CDP escape hatch is absent. Sessions on this engine
// run the cross-browser surface; the ~19 CDP-hard tools structured-refuse via
// the engine gate (src/engine/tool-gate.ts).
//
// Dependency direction (architecture doctrine): port → adapter → Playwright.
// The adapter delegates directly to Playwright on the per-action path exactly
// like the chromium one — no added allocation on the hot path.
//
// Two-track design: the default lane is Juggler (full Playwright API — routes,
// video, HAR — so the ~139 class-A tools are real). The experimental stock-
// Firefox `moz-firefox` BiDi channel rides behind `BROWX_FIREFOX_CHANNEL`
// (see firefoxChannelFromEnv); it is NOT gated by the keystone. Measured against
// the installed Playwright: the channel IS recognised (it launches a real BiDi
// session against stock Firefox) but the session immediately hits a Mozilla-side
// BiDi gap (`network.addDataCollector: unknown command`) — the M20 streaming /
// network gaps the research predicted. So the flag is wired and the channel
// resolves; stock-Firefox-BiDi is just not usable for browxai's surface yet.
// Flip the default to this lane when Mozilla M20 closes.

import type { BrowserContextOptions, LaunchOptions } from "playwright-core";
import { resolveBrowserType } from "../select.js";
import { capabilitiesFor } from "../capabilities.js";
import { log } from "../../util/logging.js";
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
 *  `launchPersistentContext`. Same shape as the chromium adapter's so the
 *  session factories thread one spec regardless of engine. */
export interface FirefoxPersistentLaunchSpec {
  profileDir: string;
  options: Parameters<ReturnType<typeof resolveBrowserType>["launchPersistentContext"]>[1];
}

/** Ephemeral (incognito) launch spec — a `launch` + `newContext` pair. */
export interface FirefoxEphemeralLaunchSpec {
  launchOptions: LaunchOptions;
  contextOptions: BrowserContextOptions;
}

/** The experimental stock-Firefox BiDi channel name (Playwright `channel`).
 *  Selected via `BROWX_FIREFOX_CHANNEL=moz-firefox`. */
export const MOZ_FIREFOX_CHANNEL = "moz-firefox";

/** Resolve the optional `BROWX_FIREFOX_CHANNEL` flag. Returns the channel string
 *  to pass to Playwright's `launch`/`launchPersistentContext`, or undefined for
 *  the default Juggler lane. Only `moz-firefox` is recognised; any other value
 *  is rejected loudly (no silent fallback). */
export function firefoxChannelFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.BROWX_FIREFOX_CHANNEL?.trim();
  if (!raw) return undefined;
  if (raw !== MOZ_FIREFOX_CHANNEL) {
    throw new Error(
      `BROWX_FIREFOX_CHANNEL: unknown value "${raw}". The only supported value is ` +
        `"${MOZ_FIREFOX_CHANNEL}" (the experimental stock-Firefox WebDriver-BiDi channel). ` +
        "Unset it for the default bundled-Juggler lane.",
    );
  }
  log.warn(
    `engine.firefox: BROWX_FIREFOX_CHANNEL=${MOZ_FIREFOX_CHANNEL} is experimental and currently ` +
      "has known WebDriver BiDi gaps (such as `network.addDataCollector: unknown command`). " +
      "Unset BROWX_FIREFOX_CHANNEL for the default bundled-Juggler lane.",
  );
  return MOZ_FIREFOX_CHANNEL;
}

/** The Firefox engine adapter. One instance per launch; it owns engine
 *  selection and surfaces the handles the session layer wires its bookkeeping
 *  onto. Unlike the chromium adapter it carries no `cdp` on its handles —
 *  Firefox has no CDP escape hatch. */
export class PlaywrightFirefoxAdapter {
  readonly engine: EngineKind = "firefox";
  readonly capabilities: EngineCapabilities;
  private readonly channel: string | undefined;

  constructor(opts: { channel?: string } = {}) {
    // firefox always has a declaration (see capabilities.ts).
    this.capabilities = capabilitiesFor("firefox")!;
    this.channel = opts.channel;
  }

  /** Persistent-profile launch — wraps `launchPersistentContext`. No eager CDP
   *  session (Firefox has none). Mirrors the chromium adapter's shape. */
  async launchPersistent(
    spec: FirefoxPersistentLaunchSpec,
    signal?: AbortSignal,
  ): Promise<EngineLaunchHandles> {
    throwIfAborted(signal);
    const browserType = resolveBrowserType(this.engine);
    const options = this.withChannel(spec.options);
    const context = await awaitWithAbortCleanup(
      browserType.launchPersistentContext(spec.profileDir, options).catch((err: unknown) => {
        throw withDiagnosticHints(this.hint(err), options?.headless, "firefox");
      }),
      signal,
    );
    return openPersistentHandles(context, this.engine, signal);
  }

  /** Ephemeral launch — wraps `launch` + `newContext`. No eager CDP session. */
  async launchEphemeral(
    spec: FirefoxEphemeralLaunchSpec,
    signal?: AbortSignal,
  ): Promise<EngineLaunchHandles> {
    throwIfAborted(signal);
    const browserType = resolveBrowserType(this.engine);
    const launchOptions = this.withChannel(spec.launchOptions);
    const browser = await awaitWithAbortCleanup(
      browserType.launch(launchOptions).catch((err: unknown) => {
        throw withDiagnosticHints(this.hint(err), launchOptions?.headless, "firefox");
      }),
      signal,
    );
    return openEphemeralHandles(browser, spec.contextOptions, signal);
  }

  /** BYOB attach. browxai does not support Firefox BYOB attach or glass-box
   *  profile launch today: Firefox removed CDP in v141 and Playwright has no
   *  public `connectOverBiDi` for a user's running Firefox. Rejects with a
   *  structured, explanatory error rather than silently failing (the doctrine's
   *  no-silent-no-op rule). The `BROWX_ATTACH_BIDI` name is reserved for it.
   *  Promise-returning (not `async`) so the eslint require-await rule is honest:
   *  there is no awaited work — it is a structured refusal. */
  attach(_endpoint: string): Promise<EngineLaunchHandles> {
    return Promise.reject(
      new Error(
        "firefox-attach-not-supported: browxai does not support Firefox BYOB attach or " +
          "glass-box profile launch today. Firefox removed CDP in v141 and Playwright has no " +
          "public `connectOverBiDi` for a user's running Firefox yet (the `BROWX_ATTACH_BIDI` " +
          "name is reserved for future WebDriver BiDi support). Use a managed Firefox session " +
          "(the default), or a chromium session for CDP-attach BYOB.",
      ),
    );
  }

  /** Add the install hint for the bundled Juggler lane, or a stock-Firefox
   *  hint on the `moz-firefox` channel (which `playwright-core install` does
   *  not fetch). */
  private hint(err: unknown): unknown {
    if (!this.channel) return withInstallHint("firefox", err);
    if (
      !(err instanceof Error) ||
      (!err.message.includes("Executable doesn't exist") &&
        !err.message.includes("Firefox distribution"))
    ) {
      return err;
    }
    return new Error(
      `${err.message}\n\n` +
        `browxai: stock Firefox for channel "${this.channel}" was not found. ` +
        `Install stock Firefox or unset BROWX_FIREFOX_CHANNEL to use the bundled Juggler build.`,
      { cause: err },
    );
  }

  /** Splice the optional `moz-firefox` BiDi channel into a launch options bag.
   *  No-op for the default Juggler lane. */
  private withChannel<T extends { channel?: string } | undefined>(options: T): T {
    if (!this.channel) return options;
    return { ...(options ?? {}), channel: this.channel } as T;
  }
}
