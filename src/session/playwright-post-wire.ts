// The Playwright post-creation wiring (RFC 0004 D1 + D5). The four Playwright
// engines (chromium / firefox / webkit / android) register `playwrightPostWire`
// as their `EngineEntry.postWire`; safari registers its own minimal BiDi-console
// post-wire (safari.engine.ts). This is where the 17 scattered
// `sess.engine !== "safari"` guards in session-registry.ts collapse into ONE call
// — the engine that needs the Playwright bookkeeping owns it, the engine that
// does not (safari, and the synthetic in-memory engine) simply omits it.
//
// Every attach below runs in source order (console -> bridge -> dialog ->
// permission -> notification -> fs-picker -> downloads -> overlay -> stealth ->
// device-emulation -> ws-interactive -> workers).
//
// Host deps (caps / configStore / workspace) are threaded in per server: the
// composition root (`buildSessionRegistry`) owns them and passes its OWN set as the
// `deps` argument to `playwrightPostWire(entry, deps)`. They are NOT a module-global
// — a module-global would let a second `createServer()` in the same process (the
// in-process SDK transport composes one server per transport) overwrite the first
// server's caps gate / workspace sandbox-root, so server A could start installing
// server B's action-gated wrappers + stealth scripts on A's OWN sessions. Threading
// explicitly keeps each server's post-wire bound to its own boundary. The
// per-session policy states + bridge are read off the SessionEntry.

import type { Page } from "playwright-core";
import { log } from "../util/logging.js";
import type { SessionEntry } from "./registry.js";
import type { BrowserSession } from "./types.js";
import type { PostWireDeps } from "../engine/registry.js";
import { attachDialogPolicy } from "./dialog.js";
import { isOwnedPopup } from "./dialog-attach.js";
import {
  attachPermissionPolicy,
  applyCdpBaseline as applyPermissionCdpBaseline,
} from "./permission.js";
import { attachNotificationPolicy } from "./notification.js";
import { attachFsPickerPolicy, type FsPickerFile } from "./fs-picker.js";
import { prepareFsPickerRespondFiles } from "./fs-picker-respond.js";
import { attachDeviceEmulation } from "./device-emu.js";
import { reapplyAll as reapplyEmulation } from "./emulation.js";
import { policyGrantsOf } from "./policy-grants.js";
import { SessionPopups } from "./session-popups.js";
import { bindingOwner } from "./shared-binding.js";
import { attachDownloadCapture } from "../page/downloads.js";
import { startUntilWatch } from "../page/until-watch.js";
import { PersistentWatchManager } from "./persistent-watch.js";
import { applyOverlayHide } from "../helper/overlay-hide.js";
import { applyStealth } from "../helper/stealth.js";
import { notificationPrompt, permissionPrompt } from "../helper/operator-prompts.js";
import { requireCdp, requirePlaywright, requirePlaywrightPage } from "../engine/index.js";
import type { BrowxBridge } from "../helper/bridge.js";
import type { ConsoleBuffer } from "../page/console.js";
import type { EventSubstrate } from "../page/event-substrate.js";
import type { WsInteractiveRegistry } from "../page/ws-interactive.js";
import type { WorkersRegistry } from "../page/workers.js";
import { EgressLog } from "../policy/egress-log.js";
import { BASE_EGRESS_POLICY, type EgressPolicy } from "../policy/egress-policy.js";
import { installEgressGuard } from "./egress-guard.js";

/** Extra overrides when wiring a freshly relaunched context (extension rebuild)
 *  before splicing its rebuilt handles onto the existing SessionEntry. */
export interface WireContextOverrides {
  bridge?: BrowxBridge;
  consoleBuf?: ConsoleBuffer;
  eventSub?: EventSubstrate;
  wsInteractive?: WsInteractiveRegistry;
  workers?: WorkersRegistry;
  /** Re-apply cached device-emulation overrides to the relaunched initial page. */
  reapplyCurrentPage?: boolean;
}

/** Install the egress guard on the session's current browser. The one place
 *  that does it: the post-wire below and the extensions rebuild, which
 *  relaunches the browser, both call it. An attached session shares its
 *  context with other tabs, so it guards only its own leased tab and that
 *  tab's popups. Throws when the guard cannot be installed on the session's
 *  page, so the session does not open unguarded. `sess` is the browser to
 *  guard, the entry's own unless a rebuild guards its new one before it is
 *  spliced in. */
export async function installSessionEgressGuard(
  entry: SessionEntry,
  policy: EgressPolicy | undefined,
  sess: BrowserSession = entry.session,
): Promise<void> {
  entry.egress ??= new EgressLog(policy ?? BASE_EGRESS_POLICY);
  // A guard on a browser this entry no longer drives goes first, so a
  // re-install never stacks two.
  await entry.egressGuard?.dispose().catch(() => undefined);
  entry.egressGuard = undefined;
  const { page, context } = requirePlaywright(sess);
  entry.egressGuard = await installEgressGuard(entry.egress, {
    context,
    ...(entry.mode === "attached" ? { root: page } : {}),
    cdp: !!sess.cdp,
  });
}

/** Attach the full Playwright post-creation bookkeeping to a freshly-built
 *  SessionEntry, using the per-server `deps` (caps / configStore / workspace) the
 *  composition root threads in. Returns the promise the session factory awaits, so
 *  every context attach completes before the session is handed to a tool call —
 *  byte-identical to the pre-relocation inline awaits. */
export async function playwrightPostWire(entry: SessionEntry, deps: PostWireDeps): Promise<void> {
  const offs: Array<() => void> = [];
  if (entry.unwire) offs.push(entry.unwire);
  entry.unwire = () => {
    for (const off of offs.splice(0)) off();
  };
  try {
    // egress guard, first, so no page this session opens reaches a refused
    // address before it is on.
    await installSessionEgressGuard(entry, deps.egressPolicy);
    await wireContext(entry, entry.session, deps, offs);
  } catch (err) {
    // The session does not open. An attached browser goes on without it, so what was
    // wired comes off here. A launched one is closed by the caller, and its guard stays
    // on until then, as in `closeGuarded`: its page can still send requests.
    if (entry.mode === "attached") {
      entry.unwire();
      await entry.persistentWatch?.dispose().catch(() => undefined);
      await entry.bridge.detach().catch(() => undefined);
      await entry.egressGuard?.dispose().catch(() => undefined);
      entry.egressGuard = undefined;
    }
    throw err;
  }
}

/** Shared context wiring used by both initial `playwrightPostWire` and
 *  extension-relaunch `wireRelaunched`. Installing every listener (console,
 *  bridge, policies, downloads, overlay-hide, stealth, device emulation,
 *  ws-interactive, workers) through one function guarantees relaunched sessions
 *  keep identical capabilities (such as download capture). */
export async function wireContext(
  entry: SessionEntry,
  sess: BrowserSession,
  deps: PostWireDeps,
  offs: Array<() => void>,
  overrides: WireContextOverrides = {},
): Promise<void> {
  const { caps, configStore, workspace } = deps;
  const { page, context: ctx } = requirePlaywright(sess);
  const br = overrides.bridge ?? entry.bridge;
  const consoleBuf = overrides.consoleBuf ?? entry.console;
  const eventSub = overrides.eventSub ?? entry.eventSubstrate;
  const wsInteractive = overrides.wsInteractive ?? entry.wsInteractive;
  const workers = overrides.workers ?? entry.workers;

  // console: session-registry already subscribes `entry.console` via
  // `entry.eventSubstrate` at session creation. Attach here only on extension
  // relaunch (`overrides.consoleBuf`) or when a direct unit test calls
  // `wireContext` without an `eventSubstrate`.
  if (overrides.consoleBuf || !entry.eventSubstrate) {
    offs.push(eventSub ? consoleBuf.attachEvents(eventSub) : consoleBuf.attach(page));
  }

  // An attached session shares its context, so each page's calls go to the session
  // that owns the page, and stop reaching this one once it closes.
  const owner = entry.mode === "attached" ? bindingOwner(ctx, page) : undefined;
  if (owner) offs.push(() => owner.release());

  // human channel — `__browx` in a CDP isolated world the page cannot reach.
  // An attached session shares its browser context with other sessions, so it
  // wires only its own leased tab.
  await br.attach(ctx, entry.mode === "attached" ? { root: page } : {});
  // `await_human` detection (`until`) runs on the session's current page.
  entry.humanWatch = (until) => startUntilWatch(requirePlaywrightPage(entry.session), until);
  // Persistent background DOM event watcher (`watch_start` / `watch_read` /
  // `watch_stop`). Zero-overhead until the first `watch_start` call; scoped to
  // the session's own tab so attached sessions never touch other tabs.
  if (typeof sess.cdp === "function") {
    entry.persistentWatch = new PersistentWatchManager({
      getPage: () => page,
      secrets: caps.enabled.has("secrets") ? entry.secrets : null,
      getCloseSignal: () => entry.closeSignal,
    });
  } else {
    entry.persistentWatch = undefined;
  }

  // dialog policy - install per-page on current + future pages. An attached
  // session shares its browser context with other tabs, so scope it to its
  // leased tab and popups opened from it.
  offs.push(
    attachDialogPolicy(
      ctx,
      entry.dialog,
      entry.secrets,
      entry.mode === "attached" ? { root: page } : undefined,
    ),
  );

  // permission policy — install per-context binding + init-script wrappers, plus
  // the CDP baseline (Browser.setPermission per supported name). The ask-human
  // handler routes through the bridge — `__browx.confirm(true|false)` from the
  // DevTools console context named in the prompt (`browxai-<random>`), with the
  // prompt's ticket, releases the wait. Best-effort: attach failures still leave
  // the CDP baseline below in place.
  await attachPermissionPolicy(
    ctx,
    entry.permission,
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
    entry.secrets,
    owner,
  );
  // An attached context's grants are not this session's to replace.
  if (entry.mode !== "attached") {
    await applyPermissionCdpBaseline(ctx, entry.permission).catch(() => undefined);
  }

  // notification-construction policy — per-context wrapper + binding around
  // `new Notification(...)`. Default `allow` preserves browser default.
  await attachNotificationPolicy(
    ctx,
    entry.notification,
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
    entry.secrets,
    owner,
  );

  // File System Access picker policy — per-context binding + init-script stubs.
  // The server-side write target for `createWritable()` is workspace-rooted and
  // validated against `workspace.root` at `fs_picker_respond` time.
  await attachFsPickerPolicy(
    ctx,
    entry.fsPicker,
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
          const { files } = data.value as { files: FsPickerFile[] };
          return prepareFsPickerRespondFiles(workspace.root, api, files);
        }
        return null;
      } catch (err) {
        log.warn("session.fs-picker: ask-human ended without a usable answer", {
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      }
    },
    undefined,
    entry.secrets,
    owner,
  ).catch(() => undefined);

  // Per-session download capture — always attach the context listener; when
  // capture is off it just discards Playwright's temp file. An attached session
  // handles only the downloads of its own tab and that tab's popups.
  offs.push(
    attachDownloadCapture(ctx, entry.downloads, entry.mode === "attached" ? { root: page } : {}),
  );

  // resolve overlay selectors fresh per session so a
  // `set_config({hideOverlaySelectors})` applies without a server restart.
  await applyOverlayHide(ctx, configStore.resolve().hideOverlaySelectors);

  // Per-context stealth init-script patches (capability `stealth`). Off by
  // default; when on, overrides navigator.webdriver / plugins / languages /
  // window.chrome on every page before page scripts run.
  if (caps.enabled.has("stealth")) {
    await applyStealth(ctx).catch((err) => {
      log.warn(
        `stealth: failed to apply init script: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  // On relaunch, re-apply cached device-emulation overrides to the fresh page.
  if (overrides.reapplyCurrentPage) {
    try {
      await reapplyEmulation(ctx, page, requireCdp(sess), entry.deviceEmulation, {
        attached: entry.mode === "attached",
        policyGrants: policyGrantsOf(entry),
      });
    } catch {
      /* best-effort */
    }
  }

  // Per-session device-emulation: attach the synthetic Web Bluetooth/USB/HID
  // catalogs + the per-page reapply of locale/timezone/UA overrides.
  await attachDeviceEmulation(ctx, entry.webDeviceEmulation, entry.secrets, owner).catch(
    () => undefined,
  );
  const popups = entry.mode === "attached" ? new SessionPopups() : undefined;
  entry.popups = popups;
  if (popups) offs.push(() => popups.clear());
  const onPage = (newPage: Page): void => {
    // Best-effort: a new tab fires here. Create its own CDP session to route
    // locale/timezone/UA overrides. Errors swallowed — re-apply never breaks a
    // navigation.
    (async () => {
      try {
        if (entry.mode === "attached" && !(await isOwnedPopup(newPage, new Set([page])))) return;
        const opening = ctx.newCDPSession(newPage);
        popups?.track(newPage, opening);
        const newCdp = await opening;
        await reapplyEmulation(ctx, newPage, newCdp, entry.deviceEmulation, {
          attached: entry.mode === "attached",
          policyGrants: policyGrantsOf(entry),
        });
        if (entry.mode === "attached") await entry.seededRandom.applyToPopup(newPage);
      } catch {
        /* best-effort */
      }
    })().catch(() => undefined);
  };
  ctx.on("page", onPage);
  offs.push(() => void ctx.off("page", onPage));

  // ws-interactive — install the page-side WS wrapper EAGERLY (capability-gated
  // on `action`) so a socket the page opens during its first parse gets a wsId
  // that `ws_send` can name. An attached session wraps only its own tab.
  if (caps.enabled.has("action")) {
    await wsInteractive
      .install(page, entry.mode === "attached" ? { scopePage: page } : undefined)
      .catch(() => undefined);
  }

  // workers — same eager-install posture (capability-gated on `read`): the
  // page-side Worker-constructor wrapper must be live before any document parse.
  if (entry.mode === "attached") workers.scopeToTab();
  if (caps.enabled.has("read")) {
    await workers.installPageWrapper(page).catch(() => undefined);
  }
}
