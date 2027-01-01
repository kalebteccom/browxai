// Firefox engine registration (RFC 0004 D1). Registers the one `EngineEntry` for
// the firefox engine. No adapter logic moves: the Juggler launch stays in
// `PlaywrightFirefoxAdapter`; the substrate bundle is the shared Playwright one
// (firefox has a Page, no CDP → the page-side snapshot walker + Playwright network
// substrate are selected by CDP-absence); the post-wire is the full Playwright set.
// BYOB attach surfaces the adapter's structured `firefox-attach-not-supported`
// error directly (without requiring `BROWX_ATTACH_CDP`).

import type { BrowserSession, SessionOptions } from "../../session/types.js";
import { registerEngine } from "../registry.js";
import { capabilitiesFor } from "../capabilities.js";
import { PlaywrightFirefoxAdapter, firefoxChannelFromEnv } from "./playwright-firefox.js";
import { playwrightSubstrateBundle } from "../../page/substrate-bundle.js";
import { playwrightPostWire } from "../../session/playwright-post-wire.js";
import {
  buildManagedLaunch,
  buildIncognitoLaunchOptions,
  buildIncognitoContextOptions,
  finalizeManagedSession,
  finalizeIncognitoSession,
} from "../../session/launch-options.js";
import { log } from "../../util/logging.js";

async function makeFirefoxAdapter(opts: SessionOptions): Promise<BrowserSession> {
  const mode = opts.launchMode ?? "managed";
  if (mode === "byob") {
    // Reject with `firefox-attach-not-supported` before any CDP endpoint check
    // so users without `BROWX_ATTACH_CDP` are not misled into setting one.
    await new PlaywrightFirefoxAdapter().attach(opts.attachCdp ?? "");
    throw new Error("unreachable: firefox attach always refuses");
  }
  if (mode === "incognito") {
    const { headless } = buildIncognitoLaunchOptions("firefox", opts);
    const adapter = new PlaywrightFirefoxAdapter({ channel: firefoxChannelFromEnv() });
    const { browser, context, page } = await adapter.launchEphemeral({
      launchOptions: { headless },
      contextOptions: buildIncognitoContextOptions(opts),
    });
    return finalizeIncognitoSession("firefox", { browser, context, page });
  }
  if (opts.extensionPaths?.length) {
    log.warn(
      "session.managed: browser extensions (extensionPaths) are Chromium-only and are not loaded on the firefox engine.",
      { count: opts.extensionPaths.length, paths: opts.extensionPaths },
    );
  }
  const managedOpts = opts.extensionPaths?.length ? { ...opts, extensionPaths: undefined } : opts;
  const { profileDir, options } = buildManagedLaunch("firefox", managedOpts);
  const adapter = new PlaywrightFirefoxAdapter({ channel: firefoxChannelFromEnv() });
  const { context, page } = await adapter.launchPersistent({ profileDir, options });
  return finalizeManagedSession("firefox", opts, profileDir, { context, page });
}

registerEngine({
  kind: "firefox",
  capabilities: capabilitiesFor("firefox")!,
  makeAdapter: makeFirefoxAdapter,
  makeSubstrates: (deps) => playwrightSubstrateBundle(deps),
  postWire: (entry, deps) => playwrightPostWire(entry, deps),
});
