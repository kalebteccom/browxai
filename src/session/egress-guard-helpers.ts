// Helper functions and shared CDP preflight/worker logic for `egress-guard.ts`.

import { openCdp } from "../util/cdp-open.js";
import type { BrowserContext, CDPSession, Disposable, Page } from "playwright-core";
import type { EgressLog } from "../policy/egress-log.js";
import { connectionVerdict, type EgressVerdict } from "../policy/egress-policy.js";
import {
  rootNode,
  type CdpNode,
  type EgressArmLimiter,
  type EgressArmLimits,
} from "./egress-cdp-node.js";
import { resetPage } from "./egress-guard-posthoc.js";
import { SERVICE_WORKER_BLOCK_SCRIPT, SHARED_WORKER_SCRIPT } from "./egress-guard-page-script.js";

export interface EgressGuardTarget {
  context: BrowserContext;
  /** The one page an attached session owns. Absent: every page in the
   *  context is the session's. */
  root?: Page;
  /** True on an engine with CDP (the Chromium family): layer 1 is installed. */
  cdp: boolean;
  /** Optional CDP arming limits (defaults are generous; tests override for speed). */
  limits?: EgressArmLimits;
}

export interface TargetInfo {
  targetId: string;
  type: string;
  url?: string;
  openerId?: string;
  openerFrameId?: string;
  browserContextId?: string;
}

/** The page a target belongs to, looked up when needed: a popup's page may be
 *  learned only after its target is armed. */
export type Owner = () => Page | undefined;

export const STOP_NOTE = "; the worker was closed and its page reset";
export const FETCH_ALL = { patterns: [{ urlPattern: "*", requestStage: "Request" }] };
/** Target types the guard pauses requests on. A dedicated worker has no
 *  `Fetch` domain; its requests pause on the page or frame that started it. */
export const FETCHING = new Set([
  "page",
  "background_page",
  "iframe",
  "service_worker",
  "shared_worker",
]);
/** Target types the browser-level session attaches to as they appear. */
export const DISCOVERED = new Set(["page", "background_page", "service_worker", "shared_worker"]);
export const WORKERS = new Set(["worker", "service_worker", "shared_worker"]);
/** Target types that start children the guard must hold before they run. */
export const PARENTS = new Set([...FETCHING, "worker"]);
/** Longest a paused request waits for a worker attach in flight. */
export const WORKER_GATE_MS = 3000;
/** The decision on a paused request is never refused by the in-flight limit. */
export const UNCAPPED = { uncapped: true } as const;
export const GATE_REFUSED = "egress-guard: refused a request while a worker could not be watched";

export interface DecideRequestDeps {
  egress: EgressLog;
  pending: ReadonlySet<Promise<unknown>>;
  pageOf: ReadonlyMap<string, Page>;
}

export interface WorkerStopDeps {
  egress: EgressLog;
  browserRoot: CdpNode | null;
  pages: () => Page[];
}

export interface PreflightGuard {
  readonly target: EgressGuardTarget;
  readonly armLimiter: EgressArmLimiter;
  browserRoot: CdpNode | null;
  nodeOpts(): { maxPending?: number };
  learn(page: Page): Promise<string | undefined>;
  isOwned(info: TargetInfo): boolean;
  arm(node: CdpNode, info: TargetInfo, waiting: boolean, owner?: Owner): Promise<void>;
  dropChild(sessionId: string): void;
  attach(info: TargetInfo): Promise<void>;
  refuseUnwatched(info: TargetInfo, err: unknown): Promise<void>;
  keep(s: CDPSession): CDPSession;
}

/** Whether a target the browser reported is this session's. */
export function isOwnedTarget(
  target: EgressGuardTarget,
  owned: ReadonlySet<string>,
  contextId: string | undefined,
  info: TargetInfo,
): boolean {
  if (target.root) {
    // An attached session: its leased tab and the popups its pages or frames
    // opened. A worker of the user's browser cannot be told apart, so not.
    if (info.type !== "page") return false;
    return [info.openerId, info.openerFrameId].some((id) => !!id && owned.has(id));
  }
  return !contextId || info.browserContextId === contextId;
}

/** Whether a Playwright page is this session's. */
export async function ownsContextPage(
  target: EgressGuardTarget,
  targetOf: WeakMap<Page, string>,
  owned: ReadonlySet<string>,
  learn: (page: Page) => Promise<string | undefined>,
  page: Page,
): Promise<boolean> {
  const root = target.root;
  if (!root || page === root) return true;
  const id = targetOf.get(page) ?? (await learn(page).catch(() => undefined));
  if (id && owned.has(id)) return true;
  for (let p: Page | null = page, depth = 0; p && depth < 16; depth++) {
    if (p === root) return true;
    p = await p.opener().catch(() => null);
  }
  return false;
}

/** Wait for worker attaches in flight. False when one did not finish in time. */
export async function waitWorkerGate(pending: ReadonlySet<Promise<unknown>>): Promise<boolean> {
  if (pending.size === 0) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<false>((done) => {
    timer = setTimeout(() => done(false), WORKER_GATE_MS);
    timer.unref?.();
  });
  const settled = Promise.allSettled([...pending]).then(() => true as const);
  const ok = await Promise.race([settled, bound]);
  clearTimeout(timer);
  return ok;
}

/** Decide one paused request. Fails it on a refusal or on any error. */
export async function decidePausedRequest(
  deps: DecideRequestDeps,
  node: CdpNode,
  ev: Record<string, unknown>,
  type: string,
  targetId: string,
): Promise<void> {
  const requestId = ev.requestId as string;
  const failRequest = () =>
    node
      .send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, UNCAPPED)
      .catch(() => undefined);
  let verdict: EgressVerdict | null;
  try {
    if (!(await waitWorkerGate(deps.pending))) {
      deps.egress.note(GATE_REFUSED);
      await failRequest();
      return;
    }
    verdict = await deps.egress.verdict((ev.request as { url: string }).url);
  } catch {
    await failRequest();
    return;
  }
  if (!verdict) {
    await node.send("Fetch.continueRequest", { requestId }, UNCAPPED).catch(() => undefined);
    return;
  }
  const navigation = type === "page" && ev.resourceType === "Document" && ev.frameId === targetId;
  deps.egress.record(verdict, navigation, "", deps.pageOf.get(targetId));
  await failRequest();
}

/** Close a worker that reached, or tried to reach, a refused address, and
 *  reset the page that started it. A service worker is unregistered too,
 *  and every page of the session reset, since it serves them all. */
export async function stopWorkerTarget(
  deps: WorkerStopDeps,
  node: CdpNode,
  type: string,
  targetId: string,
  owner?: Owner,
): Promise<void> {
  if (type === "service_worker") {
    await node
      .send("Runtime.evaluate", { expression: "self.registration.unregister()" })
      .catch(() => undefined);
  }
  await node.send("Runtime.evaluate", { expression: "self.close()" }).catch(() => undefined);
  await deps.browserRoot?.send("Target.closeTarget", { targetId }).catch(() => undefined);
  const page = owner?.();
  const pages = type === "service_worker" ? deps.pages() : page ? [page] : [];
  for (const p of pages) resetPage(deps.egress, p);
}

/** Layers 2 and 3 for a worker, from its own CDP session. */
export function watchWorkerNode(
  egress: EgressLog,
  stopWorker: (node: CdpNode, type: string, targetId: string, owner?: Owner) => Promise<void>,
  node: CdpNode,
  type: string,
  targetId: string,
  owner?: Owner,
): void {
  node.on((method, p) => {
    if (method === "Network.responseReceived") {
      const r = p.response as { url: string; remoteIPAddress?: string };
      const v = connectionVerdict(r.url, r.remoteIPAddress ?? "", egress.policy);
      if (!v) return;
      egress.catchHost(r.url, v);
      egress.record(v, false, STOP_NOTE, owner?.());
      void stopWorker(node, type, targetId, owner);
    } else if (method === "Network.webSocketCreated") {
      void egress.verdict(String(p.url)).then((v) => {
        if (!v) return;
        egress.record(v, false, STOP_NOTE, owner?.());
        return stopWorker(node, type, targetId, owner);
      });
    }
  });
}

/** Close a target the guard could not arm: through its page when the
 *  session has one, else through the browser session. True once closed. */
export async function closeUnwatchedTarget(
  pageOf: ReadonlyMap<string, Page>,
  browserRoot: CdpNode | null,
  targetId: string,
): Promise<boolean> {
  const page = pageOf.get(targetId);
  const closing = page ? page.close() : browserRoot?.send("Target.closeTarget", { targetId });
  if (!closing) return false;
  try {
    await closing;
    return true;
  } catch {
    return false;
  }
}

/** Layer 1 with a browser-level session. Throws when the session's first page
 *  could not be armed. False when the engine has no browser-level session. */
export async function preflightFromBrowser(guard: PreflightGuard, first: Page): Promise<boolean> {
  const browser = guard.target.context.browser();
  if (!browser) return false;
  const firstId = await guard.learn(first);
  if (!firstId) return false;
  guard.browserRoot = rootNode(
    guard.keep(await openCdp(() => browser.newBrowserCDPSession())),
    guard.nodeOpts(),
  );
  const root = guard.browserRoot;
  root.on((method, p) => {
    // A page or worker that closed. Kept, each would add a session and a target id for
    // the life of the session.
    if (method === "Target.detachedFromTarget") return guard.dropChild(String(p.sessionId));
    if (method !== "Target.targetCreated") return;
    const info = p.targetInfo as TargetInfo;
    if (!DISCOVERED.has(info.type) || !guard.isOwned(info)) return;
    void guard.attach(info).catch((err) => guard.refuseUnwatched(info, err));
  });
  await guard.armLimiter.sendBounded(root, "Target.setDiscoverTargets", { discover: true });
  try {
    await guard.attach({ targetId: firstId, type: "page" });
  } catch (err) {
    throw new Error(
      `egress-guard: could not watch the session's page (${(err as Error).message}); the session was not opened`,
    );
  }
  if (!guard.target.root) {
    const { targetInfos } = (await guard.armLimiter.sendBounded(root, "Target.getTargets")) as {
      targetInfos: TargetInfo[];
    };
    for (const info of targetInfos) {
      if (DISCOVERED.has(info.type) && guard.isOwned(info)) {
        await guard.attach(info).catch((err) => guard.refuseUnwatched(info, err));
      }
    }
  }
  return true;
}

/** Layer 1 without a browser-level session: one session per page. */
export async function preflightOnPage(guard: PreflightGuard, page: Page): Promise<void> {
  const targetId = await guard.learn(page);
  const node = rootNode(
    guard.keep(await openCdp(() => guard.target.context.newCDPSession(page))),
    guard.nodeOpts(),
  );
  await guard.arm(node, { targetId: targetId ?? "", type: "page" }, false, () => page);
}

/** Install the egress init scripts on a single page and inject them into its
 *  current document so already-open attached pages and popups are covered
 *  immediately. */
export async function addEgressPageScripts(
  page: Page,
  denyPrivate: boolean,
): Promise<Disposable[]> {
  const contents = denyPrivate
    ? [SHARED_WORKER_SCRIPT, SERVICE_WORKER_BLOCK_SCRIPT]
    : [SHARED_WORKER_SCRIPT];
  const out: Disposable[] = [];
  if (typeof page.addInitScript === "function") {
    for (const content of contents) {
      const handle = await page.addInitScript({ content });
      if (handle) out.push(handle);
    }
  }
  if (typeof page.evaluate === "function") {
    for (const content of contents) {
      await page.evaluate(content).catch(() => undefined);
    }
  }
  return out;
}

/** The init scripts, on the context (plus already-open pages) or on an
 *  attached session's tab (plus immediate evaluate on its live document). */
export async function addEgressInitScripts(
  target: EgressGuardTarget,
  denyPrivate: boolean,
): Promise<Disposable[]> {
  if (target.root) {
    return addEgressPageScripts(target.root, denyPrivate);
  }
  const contents = denyPrivate
    ? [SHARED_WORKER_SCRIPT, SERVICE_WORKER_BLOCK_SCRIPT]
    : [SHARED_WORKER_SCRIPT];
  const out: Disposable[] = [];
  for (const content of contents) {
    const handle = await target.context.addInitScript({ content });
    if (handle) out.push(handle);
  }
  for (const page of target.context.pages()) {
    if (typeof page.evaluate === "function") {
      for (const content of contents) {
        await page.evaluate(content).catch(() => undefined);
      }
    }
  }
  return out;
}

/** Deduplicated per-page egress script installer for attached popups. */
export function makePageScriptInstaller(
  root: Page | undefined,
  denyPrivate: boolean,
  scripts: Disposable[],
  isDisposed: () => boolean,
  disposeScript: (d: Disposable) => Promise<void>,
): (page: Page) => Promise<void> {
  const scripted = new WeakSet<Page>();
  if (root) scripted.add(root);
  return async (page: Page): Promise<void> => {
    if (scripted.has(page)) return;
    scripted.add(page);
    const added = await addEgressPageScripts(page, denyPrivate).catch(() => []);
    if (isDisposed()) {
      await Promise.all(added.map((s) => disposeScript(s)));
      return;
    }
    scripts.push(...added);
  };
}

/** Close a page the guard could not watch and record the refusal note. */
export async function closeUnwatchedPage(
  egress: EgressLog,
  page: Page,
  err: unknown,
): Promise<void> {
  egress.note(
    `egress-guard: could not watch a new page (${(err as Error).message}), so it was closed`,
  );
  await page.close().catch(() => undefined);
}
