// The one registration all three desktop-app engines share (RFC 0016 section
// 1.1). Each kind's own `<kind>.engine.ts` module calls this once, so a kind is
// still one adapter module plus one barrel line, and the three stay identical
// where RFC 0016 says they are.

import type { DesktopEngineKind } from "../../desktop-types.js";
import { registerEngine } from "../../registry.js";
import { capabilitiesFor } from "../../capabilities.js";
import { buildDesktopSession } from "../../../session/desktop-session.js";
import { desktopSubstrateBundle } from "../../../page/substrate-bundle-desktop.js";
import { connectorFor } from "./desktop-connect.js";
import { launchDesktopSession } from "./desktop-launch.js";

export function registerDesktopEngine(kind: DesktopEngineKind): void {
  registerEngine({
    kind,
    capabilities: capabilitiesFor(kind)!,
    // Off by default and loud-warned (RFC 0016 section 8.1). Checked by the
    // session factory before `makeAdapter` runs, so nothing reaches the
    // allowlist, the OS or a helper without it. `native-device` is not reused:
    // an operator who allows a simulator has not allowed their desktop.
    requiresCapability: "native-desktop",
    videoUnsupported: {
      code: "desktop-video-unsupported",
      error: `desktop-video-unsupported: video recording is not supported on the "${kind}" engine yet.`,
      hint: "Use `screenshot` or `screenshot_region` for desktop visual evidence, or use a browser or mobile engine for video capture.",
    },
    // A desktop app, never a browser profile directory.
    usesBrowserProfile: false,
    // The open prompt runs before the session and its bridge exist, so it asks
    // on the server's operator channel, threaded in through `opts`.
    makeAdapter: async (opts) =>
      buildDesktopSession(
        await launchDesktopSession(kind, opts, {
          connect: connectorFor(kind),
          operator: opts.operator ?? null,
          runtime: opts.desktopRuntime,
        }),
      ),
    makeSubstrates: (deps) => desktopSubstrateBundle(kind, deps),
    // Nothing to wire: every Playwright post-creation step needs a `Page` or a
    // `BrowserContext`, and a desktop session has neither.
    postWire: () => {},
  });
}
