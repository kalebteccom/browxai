// The egress guard in the browser. Layers, each written to the session's
// `EgressLog`:
//
// 1. Before a request leaves (Chromium-based engines). The guard holds its own
//    CDP sessions (`egress-cdp-node.ts`) on every page of the session, and,
//    through `Target.setAutoAttach` with `waitForDebuggerOnStart`, on each
//    out-of-process iframe, dedicated worker and service worker those pages
//    start, before the target runs. Shared workers and popups are attached as
//    the browser reports them. On each of these it pauses every request
//    (`Fetch`, request stage; a dedicated worker's requests pause on its
//    parent), checks the host and resolves the name, and fails a refused one
//    with `BlockedByClient`, each redirect hop included. An error in the check
//    fails the request too. Playwright's `route` and the HTTP cache are not
//    touched.
// 2. After it connected (every Playwright engine): each response's server
//    address is checked. A response from a refused address resets its page to
//    `about:blank`, a service worker's also unregisters the worker, and the host
//    is refused from then on without a lookup. On Chromium a worker's own
//    responses are read from its CDP session (`remoteIPAddress`) and a refused
//    one stops the worker.
// 3. WebSockets: a socket to a refused host resets its page; a worker's socket
//    stops the worker. By name and DNS only: CDP reports no address for a
//    WebSocket.
//
// What still gets through is in docs/threat-model.md, "Egress guard".

import type { BrowserContext, Page, Response, WebSocket } from "playwright-core";
import type { EgressLog } from "../policy/egress-log.js";
import { connectionVerdict, type EgressVerdict } from "../policy/egress-policy.js";
import { childNode, rootNode, type CdpNode } from "./egress-cdp-node.js";

export interface EgressGuardTarget {
  context: BrowserContext;
  /** The one page an attached session owns. Absent: every page in the
   *  context is the session's. */
  root?: Page;
  /** True on an engine with CDP (the Chromium family): layer 1 is installed. */
  cdp: boolean;
}

interface TargetInfo {
  targetId: string;
  type: string;
  url?: string;
  openerId?: string;
  browserContextId?: string;
}

const RESET_NOTE = "; the page was reset to about:blank";
const STOP_NOTE = "; the worker was stopped";
const FETCH_ALL = { patterns: [{ urlPattern: "*", requestStage: "Request" }] };
/** Target types the guard pauses requests on. A dedicated worker has no
 *  `Fetch` domain; its requests pause on the page or frame that started it. */
const FETCHING = new Set(["page", "background_page", "iframe", "service_worker", "shared_worker"]);
/** Target types the browser-level session attaches to as they appear. */
const DISCOVERED = new Set(["page", "background_page", "service_worker", "shared_worker"]);
const WORKERS = new Set(["worker", "service_worker", "shared_worker"]);
/** Target types that start children the guard must hold before they run. */
const PARENTS = new Set([
  "page",
  "background_page",
  "iframe",
  "worker",
  "service_worker",
  "shared_worker",
]);

/** The guard's state for one session's browser. */
class Guard {
  private readonly pageOf = new Map<string, Page>();
  private readonly targetOf = new WeakMap<Page, string>();
  private readonly armed = new Set<string>();
  private readonly owned = new Set<string>();
  browserRoot: CdpNode | null = null;
  contextId: string | undefined;

  constructor(
    readonly egress: EgressLog,
    readonly target: EgressGuardTarget,
  ) {}

  /** Learn a Playwright page's CDP target id, so refusals name their page. */
  async learn(page: Page): Promise<string | undefined> {
    const known = this.targetOf.get(page);
    if (known) return known;
    const s = await this.target.context.newCDPSession(page);
    try {
      const r = (await s.send("Target.getTargetInfo")) as { targetInfo: TargetInfo };
      this.targetOf.set(page, r.targetInfo.targetId);
      this.pageOf.set(r.targetInfo.targetId, page);
      this.contextId ??= r.targetInfo.browserContextId;
      page.once("close", () => this.pageOf.delete(r.targetInfo.targetId));
      return r.targetInfo.targetId;
    } finally {
      await s.detach().catch(() => undefined);
    }
  }

  /** Whether a target the browser reported is this session's. */
  isOwned(info: TargetInfo): boolean {
    if (this.target.root) {
      // An attached session: its leased tab and the popups it opened. A worker
      // of the user's browser cannot be told apart, so it is not.
      return info.type === "page" && !!info.openerId && this.owned.has(info.openerId);
    }
    return !this.contextId || info.browserContextId === this.contextId;
  }

  /** Decide one paused request. Fails it on a refusal or on any error. */
  private async decide(node: CdpNode, ev: Record<string, unknown>, type: string, targetId: string) {
    const requestId = ev.requestId as string;
    let verdict: EgressVerdict | null;
    try {
      verdict = await this.egress.verdict((ev.request as { url: string }).url);
    } catch {
      await node
        .send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })
        .catch(() => undefined);
      return;
    }
    if (!verdict) {
      await node.send("Fetch.continueRequest", { requestId }).catch(() => undefined);
      return;
    }
    const navigation = type === "page" && ev.resourceType === "Document" && ev.frameId === targetId;
    this.egress.record(verdict, navigation, "", this.pageOf.get(targetId));
    await node
      .send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })
      .catch(() => undefined);
  }

  /** Stop a worker that reached a refused address. */
  private async stopWorker(node: CdpNode, type: string, targetId: string): Promise<void> {
    const expression =
      type === "service_worker" ? "self.registration.unregister()" : "self.close()";
    await node.send("Runtime.evaluate", { expression }).catch(() => undefined);
    if (type === "shared_worker") {
      await this.browserRoot?.send("Target.closeTarget", { targetId }).catch(() => undefined);
    }
  }

  /** Layer 2 and 3 for a worker, from its own CDP session. */
  private watchWorker(node: CdpNode, type: string, targetId: string): void {
    node.on((method, p) => {
      if (method === "Network.responseReceived") {
        const r = p.response as { url: string; remoteIPAddress?: string };
        const v = connectionVerdict(r.url, r.remoteIPAddress ?? "", this.egress.policy);
        if (!v) return;
        this.egress.catchHost(r.url, v);
        this.egress.record(v, false, STOP_NOTE);
        void this.stopWorker(node, type, targetId);
      } else if (method === "Network.webSocketCreated") {
        const url = String(p.url);
        void this.egress.verdict(url).then((v) => {
          if (!v) return;
          this.egress.record(v, false, STOP_NOTE);
          return this.stopWorker(node, type, targetId);
        });
      }
    });
  }

  /** Put every layer the guard runs in a target on `node`, then let the
   *  target run. Throws when the request pause could not be installed; the
   *  target then stays paused if it was waiting. */
  async arm(node: CdpNode, info: TargetInfo, waiting: boolean): Promise<void> {
    const { type, targetId } = info;
    node.on((method, p) => {
      if (method === "Fetch.requestPaused") void this.decide(node, p, type, targetId);
      if (method === "Target.attachedToTarget") void this.adopt(node, p);
    });
    if (FETCHING.has(type)) await node.send("Fetch.enable", FETCH_ALL);
    if (WORKERS.has(type)) {
      this.watchWorker(node, type, targetId);
      await node.send("Network.enable").catch(() => undefined);
    }
    if (PARENTS.has(type)) {
      await node.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: false,
      });
    }
    this.armed.add(targetId);
    if (waiting) await node.send("Runtime.runIfWaitingForDebugger").catch(() => undefined);
  }

  /** A child a parent's auto-attach reported, paused until it is armed. */
  private async adopt(parent: CdpNode, p: Record<string, unknown>): Promise<void> {
    const info = p.targetInfo as TargetInfo;
    const child = childNode(parent, String(p.sessionId));
    try {
      await this.arm(child, info, p.waitingForDebugger === true);
    } catch (err) {
      // Fail closed: the child stays paused and never makes a request.
      this.egress.note(
        `egress-guard: could not watch a ${info.type} (${(err as Error).message}), so it was held before it ran`,
      );
    }
  }

  /** Attach to a page or shared worker the browser reported. */
  async attach(info: TargetInfo): Promise<void> {
    if (this.armed.has(info.targetId) || !this.browserRoot) return;
    if (info.type === "page") this.owned.add(info.targetId);
    const r = await this.browserRoot.send("Target.attachToTarget", {
      targetId: info.targetId,
      flatten: false,
    });
    await this.arm(childNode(this.browserRoot, String(r.sessionId)), info, false);
  }
}

/** Close a page the guard could not watch, and say so. */
async function closeUnwatched(guard: Guard, page: Page, err: unknown): Promise<void> {
  guard.egress.note(
    `egress-guard: could not watch a new page (${(err as Error).message}), so it was closed`,
  );
  await page.close().catch(() => undefined);
}

/** Layer 1 with a browser-level session: every page and shared worker of the
 *  session as the browser reports it. Throws when the session's first page
 *  could not be armed. */
async function preflightFromBrowser(guard: Guard, first: Page): Promise<boolean> {
  const browser = guard.target.context.browser();
  if (!browser) return false;
  const firstId = await guard.learn(first);
  if (!firstId) return false;
  guard.browserRoot = rootNode(await browser.newBrowserCDPSession());
  const root = guard.browserRoot;
  root.on((method, p) => {
    if (method !== "Target.targetCreated") return;
    const info = p.targetInfo as TargetInfo;
    if (!DISCOVERED.has(info.type) || !guard.isOwned(info)) return;
    void guard.attach(info).catch(async (err) => {
      const page = [...guard.target.context.pages()].find((pg) => pg.url() === info.url);
      if (page) await closeUnwatched(guard, page, err);
    });
  });
  await root.send("Target.setDiscoverTargets", { discover: true });
  await guard.attach({ targetId: firstId, type: "page" });
  if (!guard.target.root) {
    const { targetInfos } = (await root.send("Target.getTargets")) as { targetInfos: TargetInfo[] };
    for (const info of targetInfos) {
      if (DISCOVERED.has(info.type) && guard.isOwned(info)) {
        await guard.attach(info).catch(() => undefined);
      }
    }
  }
  return true;
}

/** Layer 1 without a browser-level session: one session per page. */
async function preflightOnPage(guard: Guard, page: Page): Promise<void> {
  const targetId = await guard.learn(page);
  const node = rootNode(await guard.target.context.newCDPSession(page));
  await guard.arm(node, { targetId: targetId ?? "", type: "page" }, false);
}

/** A page's main-frame refusal record key: the page. */
function navigationOf(response: Response, page: Page | null): boolean {
  const request = response.request();
  try {
    return request.isNavigationRequest() && (!page || request.frame() === page.mainFrame());
  } catch {
    return request.isNavigationRequest();
  }
}

/** The page a response belongs to, by its frame. Null for a service worker's
 *  response, and for a popup's first document, which Playwright reports
 *  before its frame exists. */
function pageOfResponse(response: Response, context: BrowserContext): Page | null {
  let frame: ReturnType<Response["frame"]>;
  try {
    frame = response.frame();
  } catch {
    return null;
  }
  return context.pages().find((p) => p.frames().includes(frame)) ?? null;
}

/** The page a popup's first document went to, found by its URL. */
async function popupAt(context: BrowserContext, url: string): Promise<Page | null> {
  for (let i = 0; i < 40; i++) {
    const hit = context.pages().find((p) => p.url() === url);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

/** Whether `page` is the session's: the leased tab of an attached session or a
 *  popup it opened, at any depth; otherwise any page in the context. */
async function ownsPage(page: Page, root: Page | undefined): Promise<boolean> {
  if (!root) return true;
  for (let p: Page | null = page, depth = 0; p && depth < 16; depth++) {
    if (p === root) return true;
    p = await p.opener().catch(() => null);
  }
  return false;
}

function resetPage(egress: EgressLog, page: Page): void {
  if (page.isClosed()) return;
  egress.track(page.goto("about:blank", { timeout: 10_000 }));
}

/** Layer 2 on one response. */
async function checkResponse(guard: Guard, response: Response, page: Page | null): Promise<void> {
  const { egress, target } = guard;
  const addr = await response.serverAddr().catch(() => null);
  if (!addr) return;
  const verdict = connectionVerdict(response.url(), addr.ipAddress, egress.policy);
  if (!verdict) return;
  egress.catchHost(response.url(), verdict);
  const navigation = navigationOf(response, page);
  if (page) {
    egress.record(verdict, navigation, RESET_NOTE, page);
    resetPage(egress, page);
    return;
  }
  const worker = response.request().serviceWorker();
  if (worker) {
    // A service worker can hand what it read to every page it controls, so
    // the worker goes and so do the session's pages.
    egress.record(verdict, false, "; the service worker was unregistered and the pages reset");
    await worker
      .evaluate(() =>
        (
          self as unknown as { registration: { unregister(): Promise<boolean> } }
        ).registration.unregister(),
      )
      .catch(() => undefined);
    for (const p of target.root ? [target.root] : target.context.pages()) resetPage(egress, p);
    return;
  }
  const found = navigation ? await popupAt(target.context, response.url()) : null;
  if (found && (await ownsPage(found, target.root))) {
    egress.record(verdict, true, RESET_NOTE, found);
    resetPage(egress, found);
  } else if (!target.root) {
    egress.record(verdict, false);
  }
}

/** Layer 3 on one page's WebSocket. */
async function checkSocket(egress: EgressLog, ws: WebSocket, page: Page): Promise<void> {
  const verdict = await egress.verdict(ws.url()).catch(() => null);
  if (!verdict) return;
  egress.record(verdict, false, RESET_NOTE, page);
  resetPage(egress, page);
}

/**
 * Install the guard on a session's browser. Resolves once every page open now
 * is guarded; later pages are guarded as they appear. Throws when layer 1
 * cannot be installed on the session's first page, so the session fails to
 * open; a later page the guard cannot watch is closed with a refusal line.
 */
export async function installEgressGuard(
  egress: EgressLog,
  target: EgressGuardTarget,
): Promise<void> {
  const guard = new Guard(egress, target);
  const { context, root } = target;
  const first = root ?? context.pages()[0];
  const sockets = new WeakSet<Page>();
  const watchSockets = (p: Page): void => {
    if (sockets.has(p)) return;
    sockets.add(p);
    p.on("websocket", (ws) => void checkSocket(egress, ws, p).catch(() => undefined));
  };
  context.on("response", (r) => {
    const page = pageOfResponse(r, context);
    void (async () => {
      if (!page || (await ownsPage(page, root))) await checkResponse(guard, r, page);
    })().catch(() => undefined);
  });
  let fromBrowser = false;
  if (target.cdp && first) fromBrowser = await preflightFromBrowser(guard, first);
  if (target.cdp && first && !fromBrowser) await preflightOnPage(guard, first);
  context.on("page", (p) => {
    void (async () => {
      if (!(await ownsPage(p, root))) return;
      watchSockets(p);
      if (!target.cdp) return;
      try {
        if (fromBrowser) await guard.learn(p);
        else await preflightOnPage(guard, p);
      } catch (err) {
        if (!fromBrowser) await closeUnwatched(guard, p, err);
      }
    })().catch(() => undefined);
  });
  for (const p of root ? [root] : context.pages()) {
    watchSockets(p);
    if (target.cdp && !fromBrowser && p !== first) {
      await preflightOnPage(guard, p).catch((err) => closeUnwatched(guard, p, err));
    }
  }
}
