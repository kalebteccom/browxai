// A listed app's web accessibility tree (`AXManualAccessibility`) and optional
// screen-reader accessibility mode (`AXEnhancedUserInterface`) for the length
// of one session (RFC 0021 section 4 and Q5). At open, after the lease claim,
// the daemon asks the helper to turn each opted-in flag on; at close, and on an
// open that fails after that call, it asks the helper to put back the value it
// found. The helper records each prior value in its journal before it sets
// anything and restores on its own when the connection ends, the operator
// presses Stop, or it is killed and restarts, so a daemon that dies mid-session
// still leaves the app as it was.
//
// Each flag is requested only when the helper lists its feature in `hello`
// (`ax-tree` or `ax-enhanced`). An older helper, or a Linux or Windows helper,
// opens the session with a warning.

import type { DesktopAxTreeState, DesktopDriver, DesktopHello } from "../../desktop-types.js";
import { log } from "../../../util/logging.js";
import { AX_ENHANCED_APPS_ENV, AX_TREE_APPS_ENV } from "./desktop-config.js";
import { DESKTOP_FEATURE_AX_ENHANCED, DESKTOP_FEATURE_AX_TREE } from "./desktop-protocol.js";

/** What the open did, and how close undoes it. */
export interface AxTreeOpen {
  /** Repeated by every snapshot of the session. */
  warnings: string[];
  /** Puts back the prior value. Never throws. */
  restore: () => Promise<void>;
}

const nothingToRestore = (): Promise<void> => Promise.resolve();

/** The app is not opted in: nothing to turn on or off. */
export const AX_TREE_UNTOUCHED: AxTreeOpen = { warnings: [], restore: nothingToRestore };

interface AxFlagSpec {
  feature: string;
  label: string;
  enable: (driver: DesktopDriver, pid: number) => Promise<DesktopAxTreeState>;
  restore: (driver: DesktopDriver, pid: number) => Promise<void>;
  missingFeatureWarning: (identity: string) => string;
  unsupportedWarning: (identity: string) => string;
  voiceOverSkippedWarning?: (identity: string) => string;
}

const AX_TREE_SPEC: AxFlagSpec = {
  feature: DESKTOP_FEATURE_AX_TREE,
  label: "web accessibility tree",
  enable: (driver, pid) => driver.axTreeEnable(pid),
  restore: (driver, pid) => driver.axTreeRestore(pid),
  missingFeatureWarning: (identity) =>
    `${AX_TREE_APPS_ENV} lists "${identity}", but this desktop helper cannot turn on an ` +
    "app's web accessibility tree, so web content inside the app may not show in a " +
    "snapshot. Update the Browxai app to get a helper that can.",
  unsupportedWarning: (identity) =>
    `${AX_TREE_APPS_ENV} lists "${identity}", but the app has no web accessibility tree ` +
    "switch (AXManualAccessibility), so web content inside the app may not show in a snapshot.",
};

const AX_ENHANCED_SPEC: AxFlagSpec = {
  feature: DESKTOP_FEATURE_AX_ENHANCED,
  label: "screen-reader accessibility mode",
  enable: (driver, pid) => driver.axEnhancedEnable(pid),
  restore: (driver, pid) => driver.axEnhancedRestore(pid),
  missingFeatureWarning: (identity) =>
    `${AX_ENHANCED_APPS_ENV} lists "${identity}", but this desktop helper cannot turn on ` +
    "screen-reader accessibility mode (AXEnhancedUserInterface), so some controls inside " +
    "the app may not expose full state in a snapshot. Update the Browxai app to get a " +
    "helper that can.",
  unsupportedWarning: (identity) =>
    `${AX_ENHANCED_APPS_ENV} lists "${identity}", but the app does not support ` +
    "screen-reader accessibility mode (AXEnhancedUserInterface), so some controls inside " +
    "the app may not expose full state in a snapshot.",
  voiceOverSkippedWarning: (identity) =>
    `${AX_ENHANCED_APPS_ENV} lists "${identity}", but screen-reader mode was not turned on ` +
    "because VoiceOver is running or its status could not be checked, so some controls inside " +
    "the app may not report their state in a snapshot.",
};

function restoreFor(
  driver: DesktopDriver,
  pid: number,
  identity: string,
  spec: AxFlagSpec,
): () => Promise<void> {
  return () =>
    spec.restore(driver, pid).catch((err: unknown) => {
      // The helper restores this connection's flags when it closes, and its
      // journal covers a crash, so a failed call here is logged, not raised.
      log.warn(`session.desktop: ${spec.label} restore failed`, {
        app: identity,
        pid,
        error: err instanceof Error ? err.message : String(err),
      });
    });
}

async function enableAxFlag(
  driver: DesktopDriver,
  hello: DesktopHello,
  pid: number,
  identity: string,
  spec: AxFlagSpec,
): Promise<AxTreeOpen> {
  if (!hello.features?.includes(spec.feature)) {
    return { warnings: [spec.missingFeatureWarning(identity)], restore: nothingToRestore };
  }
  const restore = restoreFor(driver, pid, identity, spec);
  let state: DesktopAxTreeState;
  try {
    state = await spec.enable(driver, pid);
  } catch (err) {
    await restore();
    throw err;
  }
  log.info(`session.desktop: ${spec.label}`, { app: identity, pid, state });
  if (state === "set") return { warnings: [], restore };
  if (state === "already-on") return AX_TREE_UNTOUCHED;
  if (state === "voiceover-skipped") {
    const warning = spec.voiceOverSkippedWarning?.(identity);
    return { warnings: warning ? [warning] : [], restore: nothingToRestore };
  }
  if (state === "unsupported") {
    return { warnings: [spec.unsupportedWarning(identity)], restore: nothingToRestore };
  }
  return AX_TREE_UNTOUCHED;
}

/**
 * Turn on the web accessibility tree (`AXManualAccessibility`) of `pid`.
 * Throws what the helper throws (a Stop, a missing grant, a protected process,
 * a timeout), after asking it to restore, so a call that timed out after the
 * flag was set is undone too.
 */
export function enableAxTree(
  driver: DesktopDriver,
  hello: DesktopHello,
  pid: number,
  identity: string,
): Promise<AxTreeOpen> {
  return enableAxFlag(driver, hello, pid, identity, AX_TREE_SPEC);
}

/**
 * Turn on screen-reader accessibility mode (`AXEnhancedUserInterface`) of
 * `pid`. Uses the same restore-on-failure contract as `enableAxTree`.
 */
export function enableAxEnhanced(
  driver: DesktopDriver,
  hello: DesktopHello,
  pid: number,
  identity: string,
): Promise<AxTreeOpen> {
  return enableAxFlag(driver, hello, pid, identity, AX_ENHANCED_SPEC);
}
