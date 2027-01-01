// CDP isolated-world channel lifecycle for PersistentWatchManager.
//
// Owns attaching the dedicated CDP session, enforcing top-level main-frame
// isolated-world context identity (Page.enable + Page.getFrameTree strictly
// BEFORE Runtime.enable so `mainFrameId` is known before any context event),
// validating CSS selector syntax in an empty DocumentFragment, syncing the
// idempotent init/live scripts, and tearing down every listener/script/binding.

import type { CDPSession, Page } from "playwright-core";
import { teardownCall, withDeadline } from "../util/deadline.js";
import { log } from "../util/logging.js";
import {
  buildPersistentWatchScript,
  PERSISTENT_WATCH_TEARDOWN_SCRIPT,
  type WatchScriptConfig,
} from "./persistent-watch-script.js";

const EXTENSION_ORIGIN = /^(?:chrome-extension|moz-extension|extension):/i;
const CDP_STEP_TIMEOUT_MS = 5_000;

export interface WatchChannelCallbacks {
  binding: string;
  world: string;
  onBindingCalled: (
    ch: AttachedWatchChannel,
    ev: { name: string; payload: unknown; executionContextId: number },
  ) => void;
  onNavigation: (url: string) => void;
  onPageClose: () => void;
}

export interface AttachedWatchChannel {
  cdp: CDPSession;
  page: Page;
  mainFrameId: string;
  worlds: Set<number>;
  currentWorldContextId: number | null;
  newDocScriptId: string | null;
  warnedForeign: boolean;
  onExecutionContextCreated: (ev: {
    context: {
      id: number;
      name?: string;
      origin?: string;
      auxData?: { type?: string; frameId?: string };
    };
  }) => void;
  onExecutionContextDestroyed: (ev: { executionContextId: number }) => void;
  onExecutionContextsCleared: () => void;
  onBindingCalled: (ev: { name: string; payload: unknown; executionContextId: number }) => void;
  onFrameNavigated: (ev: { frame: { id: string; parentId?: string; url: string } }) => void;
  onNavigatedWithinDocument: (ev: { frameId: string; url: string }) => void;
  onPageClose: () => void;
}

export function detachWatchListeners(ch: AttachedWatchChannel): void {
  ch.cdp.off?.("Runtime.executionContextCreated", ch.onExecutionContextCreated);
  ch.cdp.off?.("Runtime.executionContextDestroyed", ch.onExecutionContextDestroyed);
  ch.cdp.off?.("Runtime.executionContextsCleared", ch.onExecutionContextsCleared);
  ch.cdp.off?.("Runtime.bindingCalled", ch.onBindingCalled);
  ch.cdp.off?.("Page.frameNavigated", ch.onFrameNavigated);
  ch.cdp.off?.("Page.navigatedWithinDocument", ch.onNavigatedWithinDocument);
  ch.page.off?.("close", ch.onPageClose);
}

/** Attach a dedicated CDP session and isolated world to `page`. Fails closed:
 *  `Page.enable` + `Page.getFrameTree` complete before `Runtime.enable`, and
 *  only isolated contexts matching both `world` and `mainFrameId` (and not an
 *  extension origin) are admitted. */
export async function openWatchChannel(
  cdp: CDPSession,
  page: Page,
  cb: WatchChannelCallbacks,
): Promise<AttachedWatchChannel> {
  const channel: AttachedWatchChannel = {
    cdp,
    page,
    mainFrameId: "",
    worlds: new Set<number>(),
    currentWorldContextId: null,
    newDocScriptId: null,
    warnedForeign: false,
    onExecutionContextCreated: (ev) => {
      const c = ev.context;
      if (c.name !== cb.world || c.auxData?.type !== "isolated") return;
      if (EXTENSION_ORIGIN.test(c.origin ?? "")) {
        log.warn("persistent-watch: refused extension context carrying watch world name");
        return;
      }
      // Fail closed: require known mainFrameId and exact frameId match.
      if (!channel.mainFrameId || c.auxData?.frameId !== channel.mainFrameId) return;
      channel.worlds.add(c.id);
      channel.currentWorldContextId = c.id;
    },
    onExecutionContextDestroyed: (ev) => {
      channel.worlds.delete(ev.executionContextId);
      if (channel.currentWorldContextId === ev.executionContextId) {
        channel.currentWorldContextId = null;
      }
    },
    onExecutionContextsCleared: () => {
      channel.worlds.clear();
      channel.currentWorldContextId = null;
    },
    onBindingCalled: (ev) => cb.onBindingCalled(channel, ev),
    onFrameNavigated: (ev) => {
      if (ev.frame.parentId) return;
      channel.mainFrameId = ev.frame.id;
      cb.onNavigation(ev.frame.url);
    },
    onNavigatedWithinDocument: (ev) => {
      if (!channel.mainFrameId || ev.frameId !== channel.mainFrameId) return;
      cb.onNavigation(ev.url);
    },
    onPageClose: () => cb.onPageClose(),
  };

  cdp.on("Runtime.executionContextCreated", channel.onExecutionContextCreated);
  cdp.on("Runtime.executionContextDestroyed", channel.onExecutionContextDestroyed);
  cdp.on("Runtime.executionContextsCleared", channel.onExecutionContextsCleared);
  cdp.on("Runtime.bindingCalled", channel.onBindingCalled);
  cdp.on("Page.frameNavigated", channel.onFrameNavigated);
  cdp.on("Page.navigatedWithinDocument", channel.onNavigatedWithinDocument);
  page.on("close", channel.onPageClose);

  const deadline = Date.now() + CDP_STEP_TIMEOUT_MS;
  const step = <T>(p: Promise<T>): Promise<T> =>
    withDeadline(p, Math.max(1, deadline - Date.now()), "persistent-watch-attach");

  try {
    await step(cdp.send("Page.enable"));
    const { frameTree } = await step(cdp.send("Page.getFrameTree"));
    channel.mainFrameId = frameTree.frame.id;
    await step(cdp.send("Runtime.enable"));
    await step(
      cdp.send("Runtime.addBinding", { name: cb.binding, executionContextName: cb.world }),
    );
    const { executionContextId } = await step(
      cdp.send("Page.createIsolatedWorld", {
        frameId: channel.mainFrameId,
        worldName: cb.world,
      }),
    );
    channel.worlds.add(executionContextId);
    channel.currentWorldContextId = executionContextId;
    return channel;
  } catch (err) {
    detachWatchListeners(channel);
    await teardownCall(cdp.send("Runtime.removeBinding", { name: cb.binding }));
    await teardownCall(cdp.detach());
    throw err;
  }
}

export async function ensureWatchWorldContext(
  ch: AttachedWatchChannel,
  world: string,
): Promise<number> {
  if (ch.currentWorldContextId !== null && ch.worlds.has(ch.currentWorldContextId)) {
    return ch.currentWorldContextId;
  }
  const { frameTree } = await withDeadline(
    ch.cdp.send("Page.getFrameTree"),
    CDP_STEP_TIMEOUT_MS,
    "persistent-watch-frame-tree",
  );
  ch.mainFrameId = frameTree.frame.id;
  const { executionContextId } = await withDeadline(
    ch.cdp.send("Page.createIsolatedWorld", {
      frameId: ch.mainFrameId,
      worldName: world,
    }),
    CDP_STEP_TIMEOUT_MS,
    "persistent-watch-create-world",
  );
  ch.worlds.add(executionContextId);
  ch.currentWorldContextId = executionContextId;
  return executionContextId;
}

/** Validate CSS selector syntax in an isolated-world empty DocumentFragment so
 *  no page DOM node is queried or mutated. */
export async function validateWatchSelector(
  ch: AttachedWatchChannel,
  world: string,
  selector: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const contextId = await ensureWatchWorldContext(ch, world);
  const expr = `(() => { try { document.createDocumentFragment().querySelector(${JSON.stringify(selector)}); return { ok: true }; } catch (e) { return { ok: false, error: e && e.message ? String(e.message) : "invalid selector" }; } })()`;
  const res = await withDeadline(
    ch.cdp.send("Runtime.evaluate", {
      expression: expr,
      contextId,
      returnByValue: true,
    }),
    CDP_STEP_TIMEOUT_MS,
    "persistent-watch-validate-selector",
  );
  const val = res?.result?.value as { ok?: boolean; error?: string } | undefined;
  if (val?.ok === true) return { ok: true };
  return { ok: false, error: val?.error ?? "failed to parse selector" };
}

/** Reconcile the navigation init script and the live isolated world with the
 *  current active watch set. */
export async function syncWatchScripts(
  ch: AttachedWatchChannel,
  binding: string,
  world: string,
  configs: readonly WatchScriptConfig[],
): Promise<void> {
  const script = buildPersistentWatchScript(binding, configs);

  if (ch.newDocScriptId !== null) {
    await teardownCall(
      ch.cdp.send("Page.removeScriptToEvaluateOnNewDocument", {
        identifier: ch.newDocScriptId,
      }),
    );
    ch.newDocScriptId = null;
  }

  const added = await withDeadline(
    ch.cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: script,
      worldName: world,
      runImmediately: true,
    }),
    CDP_STEP_TIMEOUT_MS,
    "persistent-watch-add-init-script",
  );
  ch.newDocScriptId = added?.identifier ?? null;

  const contextId = await ensureWatchWorldContext(ch, world);
  await withDeadline(
    ch.cdp.send("Runtime.evaluate", {
      expression: script,
      contextId,
    }),
    CDP_STEP_TIMEOUT_MS,
    "persistent-watch-eval-script",
  );
}

/** Disconnect all in-page observers, remove the init script and binding, drop
 *  all listeners, and detach the CDP session. */
export async function teardownWatchChannel(
  ch: AttachedWatchChannel,
  binding: string,
): Promise<void> {
  detachWatchListeners(ch);
  if (ch.currentWorldContextId !== null) {
    await teardownCall(
      ch.cdp.send("Runtime.evaluate", {
        expression: PERSISTENT_WATCH_TEARDOWN_SCRIPT,
        contextId: ch.currentWorldContextId,
      }),
    );
  }
  if (ch.newDocScriptId !== null) {
    await teardownCall(
      ch.cdp.send("Page.removeScriptToEvaluateOnNewDocument", {
        identifier: ch.newDocScriptId,
      }),
    );
    ch.newDocScriptId = null;
  }
  await teardownCall(ch.cdp.send("Runtime.removeBinding", { name: binding }));
  await teardownCall(ch.cdp.detach());
}
