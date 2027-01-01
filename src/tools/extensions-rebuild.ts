// RFC 0004 P3 / D3 (SRP) — the persistent-session extension context rebuild,
// extracted out of `extensions-batch-tools.ts` so each tool module stays under
// the size budget. Chromium cannot add/remove extensions on a live context, so
// install/reload/uninstall close the BrowserSession, relaunch with the updated
// `--load-extension` flags, and splice the new inner pieces onto the existing
// SessionEntry. Context wiring delegates to the shared `wireContext` in
// `playwright-post-wire.ts` so relaunched contexts register the exact same
// listeners (including download capture) as initial launches.

import { watchSessionDeath, type SessionEntry } from "../session/registry.js";
import { openManagedSession } from "../session/managed.js";
import { installSessionEgressGuard, wireContext } from "../session/playwright-post-wire.js";
import type { EgressPolicy } from "../policy/egress-policy.js";
import { resolveProfileDir } from "../session/profile-guard.js";
import { planChromiumChannel } from "../session/chromium-launch-posture.js";
import { resolveDevice } from "../session/device.js";
import { RefRegistry } from "../page/refs.js";
import { closeForRelaunch } from "../page/har.js";
import { engineEntry } from "../engine/registry.js";
import { hostFreeSubstrateDeps } from "../session/substrate-deps.js";
import { WsInteractiveRegistry } from "../page/ws-interactive.js";
import { WorkersRegistry } from "../page/workers.js";
import { ConsoleBuffer } from "../page/console.js";
import { orClose } from "../util/or-close.js";
import { requirePlaywright } from "../engine/index.js";
import type { BrowserSession } from "../session/types.js";
import type { CapabilityConfig } from "../util/capabilities.js";
import type { ConfigStore, ResolvedConfig } from "../util/config-store.js";
import type { Workspace } from "../util/workspace.js";
import type { StartOptions } from "./start-options.js";

/** The per-server boundary deps the rebuild threads in (was the closure the
 *  in-module helper held over `buildHost`'s scope). Passed explicitly so a second
 *  server in the same process can't cross-wire this server's sessions. */
export interface ExtensionRebuildDeps {
  caps: CapabilityConfig;
  configStore: ConfigStore;
  workspace: Workspace;
  opts: StartOptions;
  resolvedConfig: ResolvedConfig;
  /** The server's egress guard policy. Absent: the session keeps the policy
   *  its guard log already holds. */
  egressPolicy?: EgressPolicy;
  /** Whether the registry still holds this entry. A session closed while its browser
   *  restarts was torn down on its old browser, so nothing else closes the new one. */
  isOpen: (e: SessionEntry) => boolean;
}

/** The rebuild each session runs now. One at a time: a second one started in the middle
 *  would launch on a profile the first one's browser holds. */
const rebuilding = new WeakMap<SessionEntry, Promise<void>>();

/** Rebuild the persistent session's browser context with the entry's current
 *  extension list reflected as launch flags. Closes the existing BrowserSession +
 *  bridge, relaunches via `openManagedSession`, and replaces the entry's inner
 *  pieces in-place so the registry mapping (sessionId → entry) stays valid. Caller
 *  MUST have verified the entry is `persistent` and not headless (via the
 *  extension-refusal check). */
export function rebuildPersistentForExtensions(
  e: SessionEntry,
  deps: ExtensionRebuildDeps,
): Promise<void> {
  const run = (): Promise<void> => rebuild(e, deps);
  const last = rebuilding.get(e);
  const next = last ? last.then(run, run) : run();
  rebuilding.set(e, next);
  return next;
}

function assertStillOpen(e: SessionEntry, deps: ExtensionRebuildDeps): void {
  if (deps.isOpen(e)) return;
  throw new Error(`session "${e.id}" was closed while its browser restarted`);
}

async function rebuild(e: SessionEntry, deps: ExtensionRebuildDeps): Promise<void> {
  assertStillOpen(e, deps);
  const { configStore, workspace, opts, resolvedConfig } = deps;
  const headless = opts.headless ?? resolvedConfig.headless;
  const launchConfig = configStore.resolve();
  const disableWebSecurity = launchConfig.disableWebSecurity === true;
  // Relaunch on the directory the session actually launched on. `launchProfile`
  // is set only for an explicit name, so a session on the workspace default
  // profile (maybe BROWX_DEFAULT_PROFILE) still resolves to it.
  const profileDir = e.session.profileDir ?? resolveProfileDir(workspace, e.launchProfile);
  const extensionPaths = e.extensions.loaded.filter((x) => x.enabled).map((x) => x.path);
  // Relaunch on the channel the session opened with. A launch with extensions and
  // no channel is refused (`extensions-need-chromium`) here, before the live
  // session is torn down, so the refusal leaves the session working.
  const channel = e.launchChannel;
  planChromiumChannel({ channel, extensionPaths });
  // Preserve the engine across the rebuild (extensions are Chromium-only, so
  // this is chromium today; reading it before close keeps the rebuild engine-
  // faithful for when a second engine lands).
  const rebuildEngine = e.session.engine;
  // Tear down the current session BEFORE relaunching — Chromium will not
  // open a second persistent context on the same profile dir.
  e.unwatchDead?.();
  e.unwatchDead = undefined;
  try {
    e.unwire?.();
  } catch {
    // Keep tearing down even if a listener unsubscribe throws.
  }
  e.unwire = undefined;
  await e.persistentWatch?.dispose().catch(() => undefined);
  e.persistentWatch = undefined;
  await e.bridge.detach().catch(() => undefined);
  // A running HAR recording is stopped and scrubbed before its context closes:
  // Playwright would otherwise write the raw file, cookies included.
  await closeForRelaunch(e.har, () => e.session.close());
  try {
    // Resolve device fresh from the current resolved config (no spec stored
    // post-creation; the device-emulation state on `e.deviceEmulation` is
    // re-applied below).
    const device = resolveDevice({
      device: resolvedConfig.defaultDevice,
      viewport: resolvedConfig.defaultViewport,
    });
    const sess = await openManagedSession({
      headless,
      profileDir,
      device,
      disableWebSecurity,
      chromiumSandbox: launchConfig.chromiumSandbox,
      chromiumSandboxSource: configStore.chromiumSandboxSource(),
      browserType: rebuildEngine,
      ...(channel ? { channel } : {}),
      ...(extensionPaths.length ? { extensionPaths } : {}),
    });
    // When a step fails, or the session was closed meanwhile, the new browser closes too:
    // the session is left with no browser, and none runs that nothing would close.
    await orClose(sess, async () => {
      await wireRelaunched(e, sess, deps);
    });
  } catch (err) {
    // `orClose` already closed the relaunched browser if one started, and the
    // previous browser was closed above; dispose any guard installed for either
    // so it cannot linger on the dead entry.
    await e.egressGuard?.dispose().catch(() => undefined);
    e.egressGuard = undefined;
    // The previous browser was already closed above; mark the entry dead so
    // subsequent calls fail with a structured `session-dead` error and
    // `open_session` can replace it.
    if (!e.dead) {
      const detail = err instanceof Error ? err.message : String(err);
      e.dead = { reason: `extension relaunch failed: ${detail}`, at: Date.now() };
    }
    throw err;
  }
}

/** Wire the relaunched browser and make it the entry's session. */
async function wireRelaunched(
  e: SessionEntry,
  sess: BrowserSession,
  deps: ExtensionRebuildDeps,
): Promise<void> {
  const { caps, configStore, workspace, egressPolicy } = deps;
  // The relaunched browser has none of the egress guard's sessions. Guard it first,
  // before anything else is wired and before it becomes the entry's session.
  await installSessionEgressGuard(e, egressPolicy, sess);
  // Validate the Playwright handle before constructing substrates so a closed
  // target surfaces its real error immediately.
  requirePlaywright(sess);
  // Rebuild the per-session inner pieces. The secrets / dialog policy /
  // device-emulation state survive on the entry (intentional — they are
  // operator-supplied across rebuilds); buffers and refs are replaced
  // since they referenced the now-closed CDP session.
  const consoleBuf = new ConsoleBuffer();
  const substrates = engineEntry(sess.engine).makeSubstrates(
    hostFreeSubstrateDeps("extensions-rebuild"),
  );
  const substrateSeed = { session: sess, mode: e.mode } as SessionEntry;
  const networkSub = substrates.network(substrateSeed);
  await networkSub.attach();
  const networkBuf = networkSub.http;
  const wsBuf = networkSub.ws;
  const eventSub = substrates.events(substrateSeed);
  consoleBuf.setSecrets(e.secrets);
  networkSub.setSecrets(e.secrets);
  const br = e.bridge.successor();
  const wsInteractive = new WsInteractiveRegistry();
  const workers = new WorkersRegistry();
  const offs: Array<() => void> = [];
  try {
    await wireContext(e, sess, { caps, configStore, workspace, egressPolicy }, offs, {
      bridge: br,
      consoleBuf,
      eventSub,
      wsInteractive,
      workers,
      reapplyCurrentPage: true,
    });
    // Check before splicing onto `e` so a session closed mid-relaunch is never
    // mutated or re-armed with death watchers/listeners for the doomed browser.
    assertStillOpen(e, deps);
  } catch (err) {
    for (const off of offs.splice(0)) {
      try {
        off();
      } catch {
        // Best-effort cleanup of listeners wired for the doomed relaunch.
      }
    }
    await e.persistentWatch?.dispose().catch(() => undefined);
    e.persistentWatch = undefined;
    try {
      workers.dispose();
    } catch {
      // Best-effort cleanup of the never-spliced registry.
    }
    await br.detach().catch(() => undefined);
    throw err;
  }
  // Splice the new pieces onto the existing entry — sessionId still maps
  // here so every caller holding `entry` keeps working.
  e.session = sess;
  e.console = consoleBuf;
  e.networkSubstrate = networkSub;
  e.eventSubstrate = eventSub;
  e.network = networkBuf;
  e.ws = wsBuf;
  e.bridge = br;
  e.refs = new RefRegistry(e.secrets);
  e.snapshotSubstrate = substrates.snapshot(substrateSeed);
  e.wsInteractive = wsInteractive;
  e.workers.dispose();
  e.workers = workers;
  e.unwire = () => {
    for (const off of offs.splice(0)) off();
  };
  e.dead = undefined;
  watchSessionDeath(e);
}
