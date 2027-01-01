// Chromium engine registration (RFC 0004 D1). Registers the one `EngineEntry`
// for the chromium engine — the byte-identity-critical path. No adapter LOGIC
// moves here: the Playwright launch calls stay in `PlaywrightChromiumAdapter`,
// the substrate selection delegates to the existing CDP/Playwright selectors, and
// the post-wire is the full Playwright bookkeeping set (the always-true branch the
// three factories ran for every non-Safari engine). This is pure wiring
// relocation behind the registry. The chromium CDP path is verbatim, except that
// each launch now also carries the OS-sandbox decision (src/session/chromium-sandbox-launch.ts).

import type { BrowserSession, SessionOptions } from "../../session/types.js";
import { registerEngine } from "../registry.js";
import { capabilitiesFor } from "../capabilities.js";
import { playwrightSubstrateBundle } from "../../page/substrate-bundle.js";
import { playwrightPostWire } from "../../session/playwright-post-wire.js";
import {
  buildManagedLaunch,
  buildIncognitoContextOptions,
  buildIncognitoLaunchOptions,
  finalizeManagedSession,
  finalizeIncognitoSession,
} from "../../session/launch-options.js";
import {
  chromiumIgnoreDefaultArgsOptions,
  launchWithChannelPlan,
  planChromiumChannel,
} from "../../session/chromium-launch-posture.js";
import {
  launchWithSandboxPlan,
  type SandboxOutcome,
} from "../../session/chromium-sandbox-launch.js";
import { PlaywrightChromiumAdapter } from "./playwright-chromium.js";
import { attachByobDesktop } from "../../session/byob-attach.js";

/** Build a chromium `BrowserSession` for the requested launch mode. The
 *  per-engine launch dispatch the three factories carried (`engine === "…"`)
 *  collapses to this one method; the mode is threaded via `opts.launchMode`
 *  (defaulting to managed). Every option-built value + adapter call is the verbatim
 *  pre-seam chromium path, so the chromium keystone stays byte-identical. */
async function makeChromiumAdapter(opts: SessionOptions): Promise<BrowserSession> {
  const mode = opts.launchMode ?? "managed";
  if (mode === "byob") {
    return attachByobDesktop(opts);
  }
  const plan = planChromiumChannel(opts);
  // Both launches below pass `chromiumSandbox: true` or nothing: the sandbox mode
  // decides, and Playwright adds `--no-sandbox` when the option is absent.
  const sandboxMode = opts.chromiumSandbox ?? "auto";
  // An installed channel (Chrome, Edge) can run sandboxed on a host where the bundled
  // build cannot, so the sandbox plan hears which one this attempt launches.
  // The outcome of the attempt that succeeded, reported on the session.
  let sandbox: SandboxOutcome | undefined;
  const sandboxPlan = (channelOption: { channel?: string }) => ({
    target: channelOption.channel ? ("installed" as const) : ("bundled" as const),
    source: opts.chromiumSandboxSource,
    onOutcome: (outcome: SandboxOutcome) => {
      sandbox = outcome;
    },
  });
  const withSandbox = (session: BrowserSession): BrowserSession =>
    sandbox ? { ...session, chromiumSandbox: sandbox } : session;
  if (mode === "incognito") {
    const incogLaunchOptions = buildIncognitoLaunchOptions("chromium", opts);
    const adapter = new PlaywrightChromiumAdapter();
    const { browser, context, page, cdp } = await launchWithChannelPlan(plan, (channelOption) =>
      launchWithSandboxPlan(
        sandboxMode,
        (sandboxOption) =>
          adapter.launchEphemeral({
            launchOptions: {
              ...incogLaunchOptions,
              ...chromiumIgnoreDefaultArgsOptions({
                mode: "ephemeral",
                channel: channelOption.channel,
                headless: incogLaunchOptions.headless,
              }),
              ...channelOption,
              ...sandboxOption,
            },
            contextOptions: buildIncognitoContextOptions(opts),
          }),
        sandboxPlan(channelOption),
      ),
    );
    return withSandbox(finalizeIncognitoSession("chromium", { browser, context, page, cdp }));
  }
  const { profileDir, options, chromiumArgs } = buildManagedLaunch("chromium", opts);
  const adapter = new PlaywrightChromiumAdapter();
  const { context, page, cdp } = await launchWithChannelPlan(plan, (channelOption) =>
    launchWithSandboxPlan(
      sandboxMode,
      (sandboxOption) =>
        adapter.launchPersistent({
          profileDir,
          options: {
            ...options,
            ...(chromiumArgs.length ? { args: chromiumArgs } : {}),
            ...chromiumIgnoreDefaultArgsOptions({
              mode: "persistent",
              channel: channelOption.channel,
              headless: options.headless,
            }),
            ...channelOption,
            ...sandboxOption,
          },
        }),
      sandboxPlan(channelOption),
    ),
  );
  return withSandbox(
    await finalizeManagedSession("chromium", opts, profileDir, { context, page, cdp }),
  );
}

registerEngine({
  kind: "chromium",
  capabilities: capabilitiesFor("chromium")!,
  launchesChromium: true,
  makeAdapter: makeChromiumAdapter,
  makeSubstrates: (deps) => playwrightSubstrateBundle(deps),
  postWire: (entry, deps) => playwrightPostWire(entry, deps),
});
