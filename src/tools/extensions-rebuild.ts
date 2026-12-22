// RFC 0004 P3 / D3 (SRP) — the persistent-session extension context rebuild,
// extracted verbatim out of `extensions-batch-tools.ts` so each tool module stays
// under the size budget. Chromium cannot add/remove extensions on a live context,
// so install/reload/uninstall close the BrowserSession, relaunch with the updated
// `--load-extension` flags, and splice the new inner pieces onto the existing
// SessionEntry. The per-server boundary deps (caps / configStore / workspace /
// launch options) are threaded in EXPLICITLY — never a module-global — preserving
// the composition root's per-server isolation. Behaviour is byte-identical to the
// prior in-closure helper; only the dependency wiring is made explicit.

import type { SessionEntry } from "../session/registry.js";
import { openManagedSession } from "../session/managed.js";
import { installSessionEgressGuard } from "../session/playwright-post-wire.js";
import type { EgressPolicy } from "../policy/egress-policy.js";
import { resolveProfileDir } from "../session/profile-guard.js";
import { planChromiumChannel } from "../session/chromium-launch-posture.js";
import { resolveDevice } from "../session/device.js";
import { reapplyAll as reapplyEmulation } from "../session/emulation.js";
import { attachDialogPolicy } from "../session/dialog.js";
import {
  attachPermissionPolicy,
  applyCdpBaseline as applyPermissionCdpBaseline,
} from "../session/permission.js";
import { attachNotificationPolicy } from "../session/notification.js";
import { attachFsPickerPolicy, type FsPickerFile } from "../session/fs-picker.js";
import { attachDeviceEmulation } from "../session/device-emu.js";
import { RefRegistry } from "../page/refs.js";
import { closeForRelaunch } from "../page/har.js";
import { engineEntry } from "../engine/registry.js";
import { hostFreeSubstrateDeps } from "../session/substrate-deps.js";
import { WsInteractiveRegistry } from "../page/ws-interactive.js";
import { WorkersRegistry } from "../page/workers.js";
import { ConsoleBuffer } from "../page/console.js";
import { notificationPrompt, permissionPrompt } from "../helper/operator-prompts.js";
import { applyOverlayHide } from "../helper/overlay-hide.js";
import { applyStealth } from "../helper/stealth.js";
import { requireCdp, requirePage } from "../engine/index.js";
import { log } from "../util/logging.js";
import { orClose } from "../util/or-close.js";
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
  await e.bridge.detach().catch(() => undefined);
  // A running HAR recording is stopped and scrubbed before its context closes:
  // Playwright would otherwise write the raw file, cookies included.
  await closeForRelaunch(e.har, () => e.session.close());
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
    assertStillOpen(e, deps);
  });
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
  // Rebuild the per-session inner pieces. The secrets / dialog policy /
  // device-emulation state survive on the entry (intentional — they are
  // operator-supplied across rebuilds); buffers and refs are replaced
  // since they referenced the now-closed CDP session.
  const consoleBuf = new ConsoleBuffer();
  consoleBuf.attach(requirePage(sess));
  // Re-select the substrates on the rebuilt context through the ENGINE's own
  // bundle, the same factory the session registry uses at first wiring. Reaching
  // past it into the two standalone selectors worked, because extensions are
  // chromium-only and chromium's bundle delegates to exactly those — but it made
  // this module a second place that knows how an engine picks its adapters, and
  // an engine whose bundle did anything else would silently get the wrong
  // substrate after a rebuild. Selection is the engine's, once (RFC 0009).
  const substrates = engineEntry(sess.engine).makeSubstrates(
    hostFreeSubstrateDeps("extensions-rebuild"),
  );
  const substrateSeed = { session: sess } as SessionEntry;
  const networkSub = substrates.network(substrateSeed);
  await networkSub.attach();
  const networkBuf = networkSub.http;
  const wsBuf = networkSub.ws;
  consoleBuf.setSecrets(e.secrets);
  networkSub.setSecrets(e.secrets);
  const br = e.bridge.successor();
  await br.attach(requirePage(sess).context());
  attachDialogPolicy(requirePage(sess).context(), e.dialog, e.secrets);
  // Re-attach permission policy on the rebuilt context. The state's
  // wired-contexts WeakSet ensures the new context is treated as fresh
  // (the old one was torn down), so the binding + init-script install
  // afresh and the CDP baseline is re-applied.
  await attachPermissionPolicy(
    requirePage(sess).context(),
    e.permission,
    async (permission, origin) => {
      const ticket = br.newTicket();
      log.info(
        `permission ask-human: ${permission}${origin ? ` (${JSON.stringify(origin)})` : ""} → ${br.answerHint(`__browx.confirm(true|false, "${ticket}")`)}`,
      );
      try {
        const sig = await br.awaitSignal(
          "respond",
          300_000,
          ticket,
          permissionPrompt(permission, origin),
        );
        const data = sig.data as { kind?: string; value?: unknown } | null;
        if (data && data.kind === "confirm" && data.value === true) return "allow";
        return "deny";
      } catch {
        return "deny";
      }
    },
    e.secrets,
  );
  await applyPermissionCdpBaseline(requirePage(sess).context(), e.permission).catch(
    () => undefined,
  );
  // Re-attach notification-constructor policy on the rebuilt context. The
  // state's wired-contexts WeakSet ensures the new context is treated as
  // fresh (the old one was torn down), so the binding + init-script install
  // afresh and the sync-decision hint is re-seeded.
  await attachNotificationPolicy(
    requirePage(sess).context(),
    e.notification,
    async (n) => {
      const ticket = br.newTicket();
      log.info(
        `notification ask-human: ${JSON.stringify({ title: n.title, origin: n.origin })} → ${br.answerHint(`__browx.confirm(true|false, "${ticket}")`)}`,
      );
      try {
        const sig = await br.awaitSignal("respond", 300_000, ticket, notificationPrompt(n));
        const data = sig.data as { kind?: string; value?: unknown } | null;
        if (data && data.kind === "confirm" && data.value === true) return "allow";
        return "deny";
      } catch {
        return "deny";
      }
    },
    e.secrets,
  );
  // Re-attach fs-picker policy on the rebuilt context. WeakSet inside the
  // state treats the new context as fresh — binding + init script are
  // re-installed, write-target handles for the previous context are
  // garbage-collected with it.
  await attachFsPickerPolicy(
    requirePage(sess).context(),
    e.fsPicker,
    workspace.root,
    async (api, suggestedName) => {
      const ticket = br.newTicket();
      log.info(
        `fs-picker ask-human: ${api}${suggestedName ? ` (${JSON.stringify(suggestedName)})` : ""} → ${br.humanHint()}, call __browx.respond({kind:"fs_picker_respond", value:{files:[…]}}, "${ticket}")`,
      );
      try {
        const sig = await br.awaitSignal("respond", 300_000, ticket);
        const data = sig.data as { kind?: string; value?: unknown } | null;
        if (
          data &&
          data.kind === "fs_picker_respond" &&
          Array.isArray((data.value as { files?: unknown })?.files)
        ) {
          return (data.value as { files: FsPickerFile[] }).files;
        }
        return null;
      } catch {
        return null;
      }
    },
    undefined,
    e.secrets,
  ).catch(() => undefined);
  await applyOverlayHide(requirePage(sess).context(), configStore.resolve().hideOverlaySelectors);
  // Re-apply per-context stealth init-script (capability `stealth`) on the
  // rebuilt context. Stealth must engage on every navigation post-rebuild,
  // not just on the original launch.
  if (caps.enabled.has("stealth")) {
    await applyStealth(requirePage(sess).context()).catch((err) => {
      log.warn(
        `stealth: rebuild failed to apply init script: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }
  // Re-apply per-primitive device emulation state to the fresh context's
  // pages (locale/timezone/UA via CDP, geolocation/colour-scheme/reduced-
  // motion/permissions via Playwright). Best-effort — failures don't
  // abort the rebuild.
  try {
    await reapplyEmulation(
      requirePage(sess).context(),
      requirePage(sess),
      requireCdp(sess),
      e.deviceEmulation,
    );
  } catch {
    /* best-effort */
  }
  // Re-attach Web Bluetooth / WebUSB / WebHID device-emulation wrappers on
  // the rebuilt context. The state's wired-contexts WeakSet treats the new
  // context as fresh — binding + init script reinstall, current catalog is
  // re-served verbatim on the next page-side requestDevice.
  await attachDeviceEmulation(requirePage(sess).context(), e.webDeviceEmulation, e.secrets).catch(
    () => undefined,
  );
  requirePage(sess)
    .context()
    .on("page", (newPage) => {
      (async () => {
        try {
          const newCdp = await requirePage(sess).context().newCDPSession(newPage);
          await reapplyEmulation(requirePage(sess).context(), newPage, newCdp, e.deviceEmulation);
        } catch {
          /* best-effort */
        }
      })().catch(() => undefined);
    });
  // Splice the new pieces onto the existing entry — sessionId still maps
  // here so every caller holding `entry` keeps working.
  e.session = sess;
  e.console = consoleBuf;
  e.networkSubstrate = networkSub;
  e.network = networkBuf;
  e.ws = wsBuf;
  e.bridge = br;
  e.refs = new RefRegistry(e.secrets);
  // The rebuild minted a fresh CDP session on the new context; re-derive the
  // snapshot substrate through the same engine-owned bundle so it captures the
  // live handle.
  e.snapshotSubstrate = substrates.snapshot(substrateSeed);
  // Interactive-WS state is page-side; the rebuild destroyed the wrapper
  // and any active interceptors with it. Discard the server-side mirror
  // so it doesn't claim live interceptors that no longer exist, then
  // re-install the wrapper before any nav so the new context's first
  // page sees the wrapped WebSocket constructor.
  e.wsInteractive = new WsInteractiveRegistry();
  if (caps.enabled.has("action")) {
    await e.wsInteractive.install(requirePage(sess)).catch(() => undefined);
  }
  // workers visibility. Rebuild destroyed the page-side wrapper
  // and any SW attachments; discard the server-side mirror and re-install.
  e.workers.dispose();
  e.workers = new WorkersRegistry();
  if (caps.enabled.has("read")) {
    await e.workers.installPageWrapper(requirePage(sess)).catch(() => undefined);
  }
}
