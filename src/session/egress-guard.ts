// The egress guard in the browser. Layers, each written to the session's
// `EgressLog`:
//
// 1. Before a request leaves (Chromium-based engines). The guard holds its own
//    CDP sessions (`egress-cdp-node.ts`): on every page of the session,
//    attached from a browser-level session as the browser reports it; below
//    each page, through non-flat `Target.setAutoAttach` with
//    `waitForDebuggerOnStart`, on each out-of-process iframe and worker it
//    starts; and on each shared and service worker of the context as the
//    browser reports it. On each it pauses every request (`Fetch`, request
//    stage; a dedicated worker's requests pause on its parent), checks the host
//    and resolves the name, and fails a refused one with `BlockedByClient`, each
//    redirect hop included. An error in the check fails the request too. While
//    a shared or service worker the browser just reported is being attached,
//    every paused request waits for it, so a shared worker's script (and with
//    it the worker's first line) cannot load before the guard holds the worker.
// 2. After it connected: `egress-guard-posthoc.ts` on every Playwright engine,
//    and, on Chromium, each worker's own responses from the guard's session on
//    it. A refused one stops the worker and resets its page, and the host is
//    refused from then on without a lookup.
// 3. WebSockets: by name and DNS (no engine reports the address a WebSocket
//    connected to). A page's resets the page; a worker's stops the worker.
//
// Two init scripts (`egress-guard-page-script.ts`) refuse a shared worker from
// a blob: or data: URL, and, under deny-private, service worker registration:
// those two start without a fetch the guard can hold.
//
// What still gets through is in docs/threat-model.md, "Egress guard".

import { openCdp, targetInfoOf } from "../util/cdp-open.js";
import { teardownCall } from "../util/deadline.js";
import type { BrowserContext, CDPSession, Disposable, Page } from "playwright-core";
import type { EgressLog } from "../policy/egress-log.js";
import { connectionVerdict, type EgressVerdict } from "../policy/egress-policy.js";
import {
  childNode,
  EgressArmLimiter,
  rootNode,
  type ArmSend,
  type CdpNode,
  type EgressArmLimits,
} from "./egress-cdp-node.js";
import { checkResponse, checkSocket, pageOfResponse, resetPage } from "./egress-guard-posthoc.js";
import { SERVICE_WORKER_BLOCK_SCRIPT, SHARED_WORKER_SCRIPT } from "./egress-guard-page-script.js";

export {
  EGRESS_ARM_COMMAND_MS,
  EGRESS_MAX_COMMANDS_PER_ARM,
  EGRESS_MAX_CONCURRENT_ARMS,
  EGRESS_MAX_PENDING_ARMS,
  EGRESS_MAX_PENDING_CDP_COMMANDS,
  type EgressArmLimits,
} from "./egress-cdp-node.js";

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

/** What `installEgressGuard` returns: undo everything it installed. */
export interface EgressGuardHandle {
  dispose(): Promise<void>;
}

interface TargetInfo {
  targetId: string;
  type: string;
  url?: string;
  openerId?: string;
  openerFrameId?: string;
  browserContextId?: string;
}

const STOP_NOTE = "; the worker was closed and its page reset";
const FETCH_ALL = { patterns: [{ urlPattern: "*", requestStage: "Request" }] };
/** Target types the guard pauses requests on. A dedicated worker has no
 *  `Fetch` domain; its requests pause on the page or frame that started it. */
const FETCHING = new Set(["page", "background_page", "iframe", "service_worker", "shared_worker"]);
/** Target types the browser-level session attaches to as they appear. */
const DISCOVERED = new Set(["page", "background_page", "service_worker", "shared_worker"]);
const WORKERS = new Set(["worker", "service_worker", "shared_worker"]);
/** Target types that start children the guard must hold before they run. */
const PARENTS = new Set([...FETCHING, "worker"]);
/** Longest a paused request waits for a worker attach in flight. */
const WORKER_GATE_MS = 3000;
/** The decision on a paused request is never refused by the in-flight limit. */
const UNCAPPED = { uncapped: true } as const;
const GATE_REFUSED = "egress-guard: refused a request while a worker could not be watched";

/** Test seam: runs before the guard arms a target, so a keystone can widen
 *  the window between a target starting and the guard holding it. */
export const egressGuardTestHooks: { beforeArm?: (type: string) => Promise<void> } = {};

/** The page a target belongs to, looked up when needed: a popup's page may be
 *  learned only after its target is armed. */
type Owner = () => Page | undefined;

/** The guard's state for one session's browser. */
class Guard {
  private readonly pageOf = new Map<string, Page>();
  private readonly targetOf = new WeakMap<Page, string>();
  /** Targets armed, so none is armed twice. Cleared as targets go. */
  private readonly armed = new Set<string>();
  /** Page and frame targets of an attached session's tab tree. */
  private readonly owned = new Set<string>();
  /** Child sessions by session id, for teardown and cleanup. */
  private readonly children = new Map<string, { targetId: string; parent: CdpNode }>();
  private readonly serviceWorkers = new Map<string, CdpNode>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly attaching = new Map<string, Promise<void>>();
  private readonly sessions: CDPSession[] = [];
  readonly armLimiter: EgressArmLimiter;
  browserRoot: CdpNode | null = null;
  contextId: string | undefined;
  disposed = false;

  constructor(
    readonly egress: EgressLog,
    readonly target: EgressGuardTarget,
  ) {
    this.armLimiter = new EgressArmLimiter(target.limits);
  }

  nodeOpts(): { maxPending?: number } {
    const maxPending = this.target.limits?.maxPendingCommands;
    return maxPending !== undefined ? { maxPending } : {};
  }

  /** Learn a Playwright page's CDP target id, so refusals name their page. */
  async learn(page: Page): Promise<string | undefined> {
    const known = this.targetOf.get(page);
    if (known) return known;
    const info = await targetInfoOf(this.target.context, page);
    const id = info.targetId;
    this.targetOf.set(page, id);
    this.pageOf.set(id, page);
    this.contextId ??= info.browserContextId;
    page.once("close", () => this.forget(id));
    return id;
  }

  private forget(targetId: string): void {
    this.pageOf.delete(targetId);
    this.armed.delete(targetId);
    this.owned.delete(targetId);
    this.serviceWorkers.delete(targetId);
  }

  /** Whether a target the browser reported is this session's. */
  isOwned(info: TargetInfo): boolean {
    if (this.target.root) {
      // An attached session: its leased tab and the popups its pages or frames
      // opened. A worker of the user's browser cannot be told apart, so not.
      if (info.type !== "page") return false;
      return [info.openerId, info.openerFrameId].some((id) => !!id && this.owned.has(id));
    }
    return !this.contextId || info.browserContextId === this.contextId;
  }

  /** Whether a Playwright page is this session's. */
  async ownsPage(page: Page): Promise<boolean> {
    const root = this.target.root;
    if (!root || page === root) return true;
    const id = this.targetOf.get(page) ?? (await this.learn(page).catch(() => undefined));
    if (id && this.owned.has(id)) return true;
    for (let p: Page | null = page, depth = 0; p && depth < 16; depth++) {
      if (p === root) return true;
      p = await p.opener().catch(() => null);
    }
    return false;
  }

  /** The session's pages. */
  pages(): Page[] {
    return this.target.root
      ? [...new Set([this.target.root, ...this.pageOf.values()])].filter((p) => !p.isClosed())
      : this.target.context.pages();
  }

  /** Wait for worker attaches in flight. False when one did not finish in time. */
  private async gate(): Promise<boolean> {
    if (this.pending.size === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<false>((done) => {
      timer = setTimeout(() => done(false), WORKER_GATE_MS);
      timer.unref?.();
    });
    const settled = Promise.allSettled([...this.pending]).then(() => true as const);
    const ok = await Promise.race([settled, bound]);
    clearTimeout(timer);
    return ok;
  }

  /** Decide one paused request. Fails it on a refusal or on any error. */
  private async decide(node: CdpNode, ev: Record<string, unknown>, type: string, targetId: string) {
    const requestId = ev.requestId as string;
    const failRequest = () =>
      node
        .send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, UNCAPPED)
        .catch(() => undefined);
    let verdict: EgressVerdict | null;
    try {
      if (!(await this.gate())) {
        this.egress.note(GATE_REFUSED);
        await failRequest();
        return;
      }
      verdict = await this.egress.verdict((ev.request as { url: string }).url);
    } catch {
      await failRequest();
      return;
    }
    if (!verdict) {
      await node.send("Fetch.continueRequest", { requestId }, UNCAPPED).catch(() => undefined);
      return;
    }
    const navigation = type === "page" && ev.resourceType === "Document" && ev.frameId === targetId;
    this.egress.record(verdict, navigation, "", this.pageOf.get(targetId));
    await failRequest();
  }

  /** Close a worker that reached, or tried to reach, a refused address, and
   *  reset the page that started it. A service worker is unregistered too,
   *  and every page of the session reset, since it serves them all. */
  async stopWorker(node: CdpNode, type: string, targetId: string, owner?: Owner): Promise<void> {
    if (type === "service_worker") {
      await node
        .send("Runtime.evaluate", { expression: "self.registration.unregister()" })
        .catch(() => undefined);
    }
    await node.send("Runtime.evaluate", { expression: "self.close()" }).catch(() => undefined);
    await this.browserRoot?.send("Target.closeTarget", { targetId }).catch(() => undefined);
    const page = owner?.();
    const pages = type === "service_worker" ? this.pages() : page ? [page] : [];
    for (const p of pages) resetPage(this.egress, p);
  }

  /** Close every service worker of the session this guard holds a session on. */
  async stopServiceWorkers(): Promise<void> {
    for (const [targetId, node] of this.serviceWorkers) {
      await this.stopWorker(node, "service_worker", targetId);
    }
  }

  /** Layers 2 and 3 for a worker, from its own CDP session. */
  private watchWorker(node: CdpNode, type: string, targetId: string, owner?: Owner): void {
    node.on((method, p) => {
      if (method === "Network.responseReceived") {
        const r = p.response as { url: string; remoteIPAddress?: string };
        const v = connectionVerdict(r.url, r.remoteIPAddress ?? "", this.egress.policy);
        if (!v) return;
        this.egress.catchHost(r.url, v);
        this.egress.record(v, false, STOP_NOTE, owner?.());
        void this.stopWorker(node, type, targetId, owner);
      } else if (method === "Network.webSocketCreated") {
        void this.egress.verdict(String(p.url)).then((v) => {
          if (!v) return;
          this.egress.record(v, false, STOP_NOTE, owner?.());
          return this.stopWorker(node, type, targetId, owner);
        });
      }
    });
  }

  /** Put every layer the guard runs in a target on `node`, then let the
   *  target run. Arms a target once. Throws when the request pause could not
   *  be installed; a target that was waiting then stays paused. */
  async arm(node: CdpNode, info: TargetInfo, waiting: boolean, owner?: Owner): Promise<void> {
    if (this.armed.has(info.targetId)) {
      if (waiting) {
        await this.armLimiter
          .sendBounded(node, "Runtime.runIfWaitingForDebugger")
          .catch(() => undefined);
      }
      return;
    }
    await this.armLimiter.run((armSend) => this.armWithSender(node, info, waiting, armSend, owner));
  }

  private async armWithSender(
    node: CdpNode,
    info: TargetInfo,
    waiting: boolean,
    armSend: ArmSend,
    owner?: Owner,
  ): Promise<void> {
    const { type, targetId } = info;
    if (this.armed.has(targetId)) {
      if (waiting) await armSend(node, "Runtime.runIfWaitingForDebugger").catch(() => undefined);
      return;
    }
    await egressGuardTestHooks.beforeArm?.(type);
    node.on((method, p) => {
      if (method === "Fetch.requestPaused") void this.decide(node, p, type, targetId);
      if (method === "Target.attachedToTarget") void this.adopt(node, p, owner);
      if (method === "Target.detachedFromTarget") this.dropChild(String(p.sessionId));
    });
    if (FETCHING.has(type)) await armSend(node, "Fetch.enable", FETCH_ALL);
    const autoAttach = {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: false,
    };
    if (WORKERS.has(type)) {
      // A worker answers these only once its script runs, and the script fetch
      // may itself be waiting on this arm (the worker gate), so they are sent
      // without waiting. The request pause above is browser-side and in place.
      this.watchWorker(node, type, targetId, owner);
      void node.send("Network.enable").catch(() => undefined);
      void node.send("Target.setAutoAttach", autoAttach).catch(() => undefined);
    } else if (PARENTS.has(type)) {
      await armSend(node, "Target.setAutoAttach", autoAttach);
    }
    if (type === "service_worker") this.serviceWorkers.set(targetId, node);
    this.armed.add(targetId);
    if (type === "page" || type === "iframe") this.owned.add(targetId);
    if (waiting) await armSend(node, "Runtime.runIfWaitingForDebugger").catch(() => undefined);
  }

  /** Forget a child session whose target went away. */
  dropChild(sessionId: string): void {
    const child = this.children.get(sessionId);
    if (!child) return;
    this.children.delete(sessionId);
    this.forget(child.targetId);
  }

  /** A child a parent's auto-attach reported, paused until it is armed. */
  private async adopt(parent: CdpNode, p: Record<string, unknown>, owner?: Owner): Promise<void> {
    if (this.disposed) return;
    const info = p.targetInfo as TargetInfo;
    const sessionId = String(p.sessionId);
    this.children.set(sessionId, { targetId: info.targetId, parent });
    const child = childNode(parent, sessionId, this.nodeOpts());
    try {
      await this.arm(child, info, p.waitingForDebugger === true, owner);
    } catch (err) {
      // Fail closed: close the target. Once it is closed, the child node's
      // pending commands and listeners are cleaned up. A target that could not
      // be closed stays attached: a waiting child stays paused, and a running
      // one keeps any request pause it has. Detaching it, or dropping its
      // request listener, would let it run unwatched.
      this.egress.note(
        `egress-guard: could not watch a ${info.type} (${(err as Error).message}), so it was held or closed`,
      );
      if (await this.closeUnwatched(info.targetId)) {
        child.dispose?.();
        this.dropChild(sessionId);
      }
    }
  }

  /** Attach to a page or worker the browser reported. A worker attach is
   *  pending until armed, and paused requests wait for it. */
  async attach(info: TargetInfo): Promise<void> {
    if (this.armed.has(info.targetId) || !this.browserRoot || this.disposed) return;
    // One attach per target, however many times the browser reports it.
    const inFlight = this.attaching.get(info.targetId);
    if (inFlight) return inFlight;
    const root = this.browserRoot;
    const work = this.armLimiter.run(async (armSend) => {
      const r = await armSend(root, "Target.attachToTarget", {
        targetId: info.targetId,
        flatten: false,
      });
      const sessionId = String(r.sessionId);
      this.children.set(sessionId, { targetId: info.targetId, parent: root });
      const child = childNode(root, sessionId, this.nodeOpts());
      try {
        await this.armWithSender(child, info, false, armSend, () => this.pageOf.get(info.targetId));
      } catch (err) {
        child.dispose?.();
        throw err;
      }
    });
    this.attaching.set(info.targetId, work);
    void work.catch(() => undefined).finally(() => this.attaching.delete(info.targetId));
    if (WORKERS.has(info.type)) {
      this.pending.add(work);
      void work.catch(() => undefined).finally(() => this.pending.delete(work));
    }
    await work;
  }

  /** Close a target the guard could not arm: through its page when the
   *  session has one, else through the browser session. True once closed. */
  private async closeUnwatched(targetId: string): Promise<boolean> {
    const page = this.pageOf.get(targetId);
    const closing = page
      ? page.close()
      : this.browserRoot?.send("Target.closeTarget", { targetId });
    if (!closing) return false;
    return closing.then(
      () => true,
      () => false,
    );
  }

  /** A target the guard could not attach to: a page this session owns is
   *  closed, a worker is closed. Never a page that is not the session's. */
  async refuseUnwatched(info: TargetInfo, err: unknown): Promise<void> {
    this.egress.note(
      `egress-guard: could not watch a new ${info.type} (${(err as Error).message}), so it was closed`,
    );
    await this.closeUnwatched(info.targetId);
  }

  /** Undo every session and listener. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.armLimiter.dispose();
    for (const [sessionId, { parent }] of this.children) {
      await parent.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
    }
    this.children.clear();
    await Promise.all(this.sessions.map((s) => teardownCall(s.detach())));
    this.sessions.length = 0;
    this.armed.clear();
    this.owned.clear();
    this.serviceWorkers.clear();
  }

  /** Keep a Playwright CDP session for teardown. */
  keep(s: CDPSession): CDPSession {
    this.sessions.push(s);
    return s;
  }
}

/** Layer 1 with a browser-level session. Throws when the session's first page
 *  could not be armed. False when the engine has no browser-level session. */
async function preflightFromBrowser(guard: Guard, first: Page): Promise<boolean> {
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
async function preflightOnPage(guard: Guard, page: Page): Promise<void> {
  const targetId = await guard.learn(page);
  const node = rootNode(
    guard.keep(await openCdp(() => guard.target.context.newCDPSession(page))),
    guard.nodeOpts(),
  );
  await guard.arm(node, { targetId: targetId ?? "", type: "page" }, false, () => page);
}

/** The init scripts, on the context or on an attached session's tab. */
async function addScripts(target: EgressGuardTarget, denyPrivate: boolean): Promise<Disposable[]> {
  const add = (content: string) =>
    target.root
      ? target.root.addInitScript({ content })
      : target.context.addInitScript({ content });
  const out = [await add(SHARED_WORKER_SCRIPT)];
  if (denyPrivate) out.push(await add(SERVICE_WORKER_BLOCK_SCRIPT));
  return out;
}

/**
 * Install the guard on a session's browser. Resolves once every page open now
 * is guarded; later pages are guarded as they appear. Throws when layer 1
 * cannot be installed on the session's first page, so the session fails to
 * open; a later page the guard cannot watch is closed with a refusal line.
 * The handle undoes it all, for an attached session that gives its tab back.
 */
export async function installEgressGuard(
  egress: EgressLog,
  target: EgressGuardTarget,
): Promise<EgressGuardHandle> {
  const guard = new Guard(egress, target);
  const { context, root } = target;
  const first = root ?? context.pages()[0];
  const scripts = await addScripts(target, egress.policy.denyPrivate);
  const sockets = new WeakSet<Page>();
  const watchSockets = (p: Page): void => {
    if (sockets.has(p)) return;
    sockets.add(p);
    p.on("websocket", (ws) => {
      if (!guard.disposed) void checkSocket(egress, ws, p).catch(() => undefined);
    });
  };
  const posthoc = {
    egress,
    context,
    attached: !!root,
    owns: (p: Page) => guard.ownsPage(p),
    pages: () => guard.pages(),
    stopServiceWorkers: () => guard.stopServiceWorkers(),
  };
  const onResponse = (r: Parameters<typeof checkResponse>[1]): void => {
    if (guard.disposed) return;
    void checkResponse(posthoc, r, pageOfResponse(r, context)).catch(() => undefined);
  };
  let fromBrowser = false;
  const closeUnwatched = async (p: Page, err: unknown): Promise<void> => {
    egress.note(
      `egress-guard: could not watch a new page (${(err as Error).message}), so it was closed`,
    );
    await p.close().catch(() => undefined);
  };
  const onPage = (p: Page): void => {
    void (async () => {
      if (guard.disposed || !(await guard.ownsPage(p))) return;
      watchSockets(p);
      if (!target.cdp) return;
      if (fromBrowser) await guard.learn(p).catch(() => undefined);
      else await preflightOnPage(guard, p).catch((err) => closeUnwatched(p, err));
    })().catch(() => undefined);
  };
  context.on("response", onResponse);
  context.on("page", onPage);
  const dispose = async (): Promise<void> => {
    context.off("response", onResponse);
    context.off("page", onPage);
    await guard.dispose();
    await Promise.all(scripts.map((s) => teardownCall(s.dispose())));
  };
  try {
    if (target.cdp && first) fromBrowser = await preflightFromBrowser(guard, first);
    if (target.cdp && first && !fromBrowser) await preflightOnPage(guard, first);
    for (const p of root ? [root] : context.pages()) {
      watchSockets(p);
      if (target.cdp && !fromBrowser && p !== first) {
        await preflightOnPage(guard, p).catch((err) => closeUnwatched(p, err));
      }
    }
  } catch (err) {
    await dispose();
    throw err;
  }
  return { dispose };
}
