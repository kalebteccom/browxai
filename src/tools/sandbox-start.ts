import type { EngineKind } from "../engine/index.js";
import { engineLaunchesChromium } from "../engine/registry.js";
import type { SessionMode } from "../session/registry.js";
import { warnSandboxAtStart } from "../session/chromium-sandbox-launch.js";
import type { ResolvedConfig } from "../util/config-store.js";
import type { StartOptions } from "./start-options.js";

/** The server's start-time Chromium sandbox line. It speaks only when the server's
 *  default session is a Chromium browser browxai launches: an attach-only engine, a
 *  BYOB server and another engine say nothing. The daemon socket is remembered either
 *  way, so a Chromium session opened later still names it when it falls back. */
export function warnSandboxAtServerStart(
  config: Pick<ResolvedConfig, "chromiumSandbox">,
  opts: StartOptions,
  engine: EngineKind,
  defaultMode: SessionMode,
): void {
  const launches = defaultMode !== "attached" && engineLaunchesChromium(engine);
  warnSandboxAtStart(config.chromiumSandbox ?? "auto", opts.daemonSocket, launches);
}
