// App-aware hint for disabled capabilities (RFC 0024 S15, G3.5, rule E8).
//
// When the server runs inside Browxai.app and the capability can be toggled in
// the existing Capabilities pane, point the user there in one plain sentence.
// Capabilities that are still environment-only on this build (no dedicated app
// pane yet) and npm/CLI servers keep the BROWX_CAPABILITIES environment hint.

import {
  capabilitiesWith,
  type Capability,
  type CapabilityOffReason,
} from "../util/capabilities.js";
import { docsUrl } from "../util/docs-links.js";

/** Capabilities the Browxai.app Capabilities pane cannot toggle (matches
 *  `CapabilityTier.needsSetup` in `macos/launcher/status-capability-model.swift`). */
const ENV_ONLY_CAPABILITIES: ReadonlySet<Capability> = new Set([
  "captcha",
  "credentials",
  "native-secrets",
  "operator-channel",
  "live-view",
]);

/** Plain-language display label for capabilities in app-aware hints. */
const CAPABILITY_LABELS: ReadonlyMap<Capability, string> = new Map([
  ["native-desktop", "desktop apps"],
]);

export interface CapabilityHintOptions {
  /** True when the server runs inside the macOS Browxai.app bundle. */
  readonly runningInApp: boolean;
  /** Structured off-reason from `capabilityOffReason`, when sources are known. */
  readonly whyOff?: CapabilityOffReason;
}

/** Build the `hint` string for a disabled-capability tool refusal. */
export function capabilityDisabledHint(
  requiredCapability: Capability | null,
  options: CapabilityHintOptions,
): string {
  const narrowed = options.whyOff?.cause === "saved-config";
  if (
    options.runningInApp &&
    requiredCapability !== null &&
    !ENV_ONLY_CAPABILITIES.has(requiredCapability)
  ) {
    const label = CAPABILITY_LABELS.get(requiredCapability) ?? requiredCapability;
    if (narrowed) {
      return (
        `Turn on ${label} in Browxai > Capabilities, or add "${requiredCapability}" to your saved ` +
        "capability list and restart Browxai. (settings.saved-list-narrows)"
      );
    }
    return `Turn on ${label} in Browxai > Capabilities.`;
  }

  const assignment = capabilitiesWith(requiredCapability ?? "<capability>");
  const codeTail = narrowed ? " (settings.saved-list-narrows)" : "";
  return (
    "Add the capability to `BROWX_CAPABILITIES` and restart the browxai server. " +
    "The variable replaces the default set, so keep the defaults in it, e.g. " +
    `\`BROWX_CAPABILITIES=${assignment}\`. ` +
    "`set_config` cannot enable it: capabilities are read once at server start, and a saved " +
    "list can only narrow them. If it stays off after a restart, run " +
    '`reset_config({scope:"user"})` or `reset_config({scope:"project"})` to clear ' +
    "a saved list that omits it (or edit `$BROWX_WORKSPACE/config.json` when " +
    '`BROWX_CONFIG_READONLY=1`), then check `get_config({scope:"resolved"}).capabilities`, ' +
    `which is the set this gate enforces. See ${docsUrl.threatModelConfiguring}.${codeTail}`
  );
}
