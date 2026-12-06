// A listed app's web accessibility tree for the length of one session (RFC 0021
// section 4). At open, after the lease claim, the daemon asks the helper to turn
// it on; at close, and on an open that fails after that call, it asks the
// helper to put back the value it found. The helper records the prior value in
// its journal before it sets anything and restores on its own when the
// connection ends, the operator presses Stop, or it is killed and restarts, so
// a daemon that dies mid-session still leaves the app as it was.
//
// Only a helper that lists the `ax-tree` feature in `hello` is asked. An older
// helper, or a Linux or Windows helper, opens the session with a warning.

import type { DesktopAxTreeState, DesktopDriver, DesktopHello } from "../../desktop-types.js";
import { log } from "../../../util/logging.js";
import { AX_TREE_APPS_ENV } from "./desktop-config.js";
import { DESKTOP_FEATURE_AX_TREE } from "./desktop-protocol.js";

/** What the open did, and how close undoes it. */
export interface AxTreeOpen {
  /** Repeated by every snapshot of the session. */
  warnings: string[];
  /** Puts back the prior value. Never throws. */
  restore: () => Promise<void>;
}

const nothingToRestore = (): Promise<void> => Promise.resolve();

/** The app is not on BROWX_DESKTOP_AX_TREE_APPS: nothing to turn on or off. */
export const AX_TREE_UNTOUCHED: AxTreeOpen = { warnings: [], restore: nothingToRestore };

function restoreFor(driver: DesktopDriver, pid: number, identity: string): () => Promise<void> {
  return () =>
    driver.axTreeRestore(pid).catch((err: unknown) => {
      // The helper restores this connection's flags when it closes, and its
      // journal covers a crash, so a failed call here is logged, not raised.
      log.warn("session.desktop: web accessibility tree restore failed", {
        app: identity,
        pid,
        error: err instanceof Error ? err.message : String(err),
      });
    });
}

/**
 * Turn on the web accessibility tree of `pid`. Throws what the helper throws
 * (a Stop, a missing grant, a protected process, a timeout), after asking it to
 * restore, so a call that timed out after the flag was set is undone too.
 */
export async function enableAxTree(
  driver: DesktopDriver,
  hello: DesktopHello,
  pid: number,
  identity: string,
): Promise<AxTreeOpen> {
  if (!hello.features?.includes(DESKTOP_FEATURE_AX_TREE)) {
    return {
      warnings: [
        `${AX_TREE_APPS_ENV} lists "${identity}", but this desktop helper cannot turn on an ` +
          "app's web accessibility tree, so web content inside the app may not show in a " +
          "snapshot. Update the Browxai app to get a helper that can.",
      ],
      restore: nothingToRestore,
    };
  }
  const restore = restoreFor(driver, pid, identity);
  let state: DesktopAxTreeState;
  try {
    state = await driver.axTreeEnable(pid);
  } catch (err) {
    await restore();
    throw err;
  }
  log.info("session.desktop: web accessibility tree", { app: identity, pid, state });
  if (state === "set") return { warnings: [], restore };
  if (state === "already-on") return AX_TREE_UNTOUCHED;
  return {
    warnings: [
      `${AX_TREE_APPS_ENV} lists "${identity}", but the app has no web accessibility tree ` +
        "switch (AXManualAccessibility), so web content inside the app may not show in a snapshot.",
    ],
    restore: nothingToRestore,
  };
}
