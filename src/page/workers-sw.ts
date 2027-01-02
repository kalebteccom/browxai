/// <reference lib="dom" />
// Service Workers transport — the Service-Worker half of the Workers façade.
//
// SWs are independent targets — `addInitScript` doesn't reach them, and the
// page-side wrapper of `Worker` is a no-op (SWs register via
// `navigator.serviceWorker.register`, not `new Worker`). So:
//   • Enumerate and message through Playwright's own handle on them:
//     `context.serviceWorkers()` returns a `Worker` per live SW (Chromium
//     only), and `Worker.evaluate` runs in the SW global. `context.newCDPSession`
//     reaches page targets only, and a CDP `sessionId` passed inside a
//     `Runtime.evaluate` params object is not routed to a child session by
//     `CDPSession.send`, so neither is used to reach a SW.
//   • postMessage to a SW: `Worker.evaluate` dispatches a `MessageEvent` into
//     the SW global, so `self.onmessage` and `message` listeners fire. FROM-SW
//     messages are the ones the SW posts to its clients; the page-side script
//     (`workers-page.ts`) records them from `navigator.serviceWorker`, and
//     `ingestPageMessages` moves them into the ring here.
//   • Fetch interception stays on CDP: `Target.setAutoAttach` +
//     `ServiceWorker.enable` on the top-level session, then `Fetch.enable` and
//     `Fetch.fulfillRequest` with the canned response. `Fetch.enable` is on the
//     page's session, so a match is answered when no SW answers it. A request
//     that a SW answers, and one the SW makes itself, are not paused there.
//
// `WorkersSwChannel` owns the stable `sw-*` id index (keyed by script URL, so a
// message and a listing of the same SW agree), the SW attachment map and active
// fetch-interceptor patterns, the server-side FROM-SW ring, and the CDP listener
// detachers. The CDP listeners install lazily on the first fetch-intercept call,
// so a session that only lists or messages SWs pays zero CDP overhead.

import type { BrowserContext, CDPSession, Worker } from "playwright-core";
import { isOriginAllowed, type OriginPolicy } from "../policy/origin.js";
import { docsUrl } from "../util/docs-links.js";
import { PLAIN_CUT, type TextCut } from "../util/frame-cap.js";
import { invariant } from "../util/invariant.js";
import { isDataResourceType, type FulfilScope } from "./fulfil-policy.js";
import { testBounded } from "../util/bounded-regex.js";
import { log } from "../util/logging.js";
import { sanitizeUrlsInText } from "../util/url-sanitizer.js";
import { globToRegex } from "./ws-interactive.js";
import type { SwFetchInterceptSpec, WorkerListing, WorkerMessage } from "./workers-types.js";
import { clipWorkerData } from "./workers-page.js";

export interface SwAttachment {
  /** CDP `targetId` from `Target.attachedToTarget`. */
  targetId: string;
  /** CDP `sessionId` for the attached SW. */
  sessionId: string;
  /** Last-known scriptURL of the SW (from `ServiceWorker.workerVersionUpdated`). */
  url: string;
  /** Last-known running status (`stopped` / `starting` / `running` / `stopping`). */
  status: string;
  /** Fetch.enable applied on this SW session yet? */
  fetchEnabled: boolean;
}

interface ActiveFetchIntercept {
  pattern: string;
  regex: RegExp;
  response: SwFetchInterceptSpec["response"];
  allowExecutable: boolean;
  /** Matches left to the network because their resource type is one the page
   *  runs and the spec did not carry `allowExecutable`. */
  skippedExecutable: number;
}

/** A paused request as `Fetch.requestPaused` reports it. `resourceType` is a
 *  CDP `Network.ResourceType` (`Document`, `Script`, `XHR`, `Fetch`, …). */
interface PausedRequest {
  requestId: string;
  request: { url: string; method: string };
  resourceType?: string;
  sessionId?: string;
}

const SW_RING_MAX = 500;
const SW_URL_MAX = 64;

/** Runs inside the service worker (`Worker.evaluate` serialises this function
 *  literal, so it must not close over anything). The event is synthetic: its
 *  `source` is null, so a worker that replies through `event.source` has nobody
 *  to answer and has to go through `clients` instead. */
function dispatchSwMessage(data: string): boolean {
  self.dispatchEvent(new MessageEvent("message", { data }));
  return true;
}

/** `scheme://host` of a URL, or null when it names no host (`about:blank`,
 *  `data:`, an unparseable string). Unlike `URL.origin` it also tells apart the
 *  app and extension schemes a service worker can run under. */
export function originKey(url: string): string | null {
  try {
    const u = new URL(url);
    return u.host ? `${u.protocol}//${u.host}` : null;
  } catch {
    return null;
  }
}

/** True when there is no tab scope, or `url` is on one of its origins. */
function inScope(url: string, origins?: ReadonlySet<string>): boolean {
  if (!origins) return true;
  const key = originKey(url);
  return key !== null && origins.has(key);
}

export class WorkersSwChannel {
  /** SW attachments keyed by CDP sessionId. */
  swAttached = new Map<string, SwAttachment>();
  /** Stable monotonic id for each SW script URL — `sw-1`, `sw-2`, …. A message
   *  the page received from a SW names only that URL, and a live SW of the same
   *  URL reuses the id, so `worker_messages_read` and `workers_list` agree on
   *  which SW is `sw-N`, and the id survives the SW stopping and restarting. */
  private swIdByUrl = new Map<string, string>();
  /** The ids `liveWorkers` has handed out, so a worker this session saw live.
   *  `list` shows a stopped row only for these: a URL the page's own message
   *  ring named has an id too, but no worker was ever seen behind it. */
  private seenLive = new Set<string>();
  private nextSwId = 1;
  /** Active fetch interceptors. Re-add of the same pattern replaces. */
  private fetchInterceptors = new Map<string, ActiveFetchIntercept>();
  /** Server-side ring of FROM-SW messages, filled from the page-side ring
   *  (`navigator.serviceWorker` `message` events) on each read. */
  swMessages: WorkerMessage[] = [];
  /** True once we've called `ServiceWorker.enable` + wired the auto-attach
   *  on the top-level CDP session. */
  private swEnabled = false;
  /** Detach functions for cleanup. */
  private detachers: Array<() => void> = [];

  /** Register a CDP event handler + push its detacher onto `this.detachers`.
   *  The event name is dynamic here, so the strongly-typed per-event `on`/`off`
   *  overloads are bridged through a single untyped seam. */
  private onCdp(cdp: CDPSession, event: string, handler: (e: unknown) => void): void {
    const c = cdp as unknown as {
      on: (event: string, handler: (e: unknown) => void) => void;
      off: (event: string, handler: (e: unknown) => void) => void;
    };
    c.on(event, handler);
    this.detachers.push(() => c.off(event, handler));
  }

  /** `ServiceWorker.workerVersionUpdated` — refresh url/status on the matching
   *  attachment(s). */
  private registerVersionUpdated(cdp: CDPSession): void {
    type WorkerVersionUpdated = {
      versions: Array<{
        versionId: string;
        scriptURL: string;
        runningStatus: string;
        targetId?: string;
      }>;
    };
    this.onCdp(cdp, "ServiceWorker.workerVersionUpdated", (raw) => {
      const e = raw as WorkerVersionUpdated;
      for (const v of e.versions ?? []) {
        if (!v.targetId) continue;
        for (const att of this.swAttached.values()) {
          if (att.targetId === v.targetId) {
            att.url = v.scriptURL || att.url;
            att.status = v.runningStatus || att.status;
          }
        }
      }
    });
  }

  /** `Target.attachedToTarget` / `detachedFromTarget` — track the SW attachment
   *  map, arming any already-armed fetch interceptors on a new SW. */
  private registerAttachDetach(cdp: CDPSession): void {
    type AttachedToTarget = {
      sessionId: string;
      targetInfo: { type: string; targetId: string; url: string };
    };
    this.onCdp(cdp, "Target.attachedToTarget", (raw) => {
      const e = raw as AttachedToTarget;
      if (e.targetInfo.type !== "service_worker") return;
      const att: SwAttachment = {
        targetId: e.targetInfo.targetId,
        sessionId: e.sessionId,
        url: e.targetInfo.url,
        status: "running",
        fetchEnabled: false,
      };
      this.swAttached.set(e.sessionId, att);
      if (this.fetchInterceptors.size > 0)
        void this.applyFetchEnable(cdp, att).catch(() => undefined);
    });
    this.onCdp(cdp, "Target.detachedFromTarget", (raw) => {
      const { sessionId } = raw as { sessionId: string };
      this.swAttached.delete(sessionId);
    });
  }

  /** `Fetch.requestPaused` (TOP session; flatten routes child events up by
   *  `sessionId`) — fulfill against a matching interceptor, else continue. */
  private registerRequestPaused(cdp: CDPSession): void {
    this.onCdp(cdp, "Fetch.requestPaused", (raw) => {
      void this.handleRequestPaused(cdp, raw as PausedRequest);
    });
  }

  /** The interceptor that answers this paused request, if one does. The first
   *  matching pattern decides: when it may not answer the request's resource
   *  type, the skip is counted on it and the request continues to the network. */
  private interceptorFor(e: PausedRequest): ActiveFetchIntercept | undefined {
    for (const ic of this.fetchInterceptors.values()) {
      if (!this.matchesOrDrop(ic, e.request.url)) continue;
      if (ic.allowExecutable || isDataResourceType(e.resourceType)) return ic;
      ic.skippedExecutable++;
      return undefined;
    }
    return undefined;
  }

  /** Whether `ic` matches `url`. The page picks the URL, so a pattern that runs out of
   *  time on one is removed: it would stall every session again on the next request. */
  private matchesOrDrop(ic: ActiveFetchIntercept, url: string): boolean {
    try {
      return testBounded(ic.regex, url);
    } catch {
      this.fetchInterceptors.delete(ic.pattern);
      log.warn(
        "sw_intercept_fetch: a pattern took too long on a request URL, so its interceptor was removed. Use a pattern with fewer wildcards.",
        { pattern: sanitizeUrlsInText(ic.pattern) },
      );
      return false;
    }
  }

  private async handleRequestPaused(cdp: CDPSession, e: PausedRequest): Promise<void> {
    const hit = this.interceptorFor(e);
    if (!hit) {
      await cdp
        .send("Fetch.continueRequest", {
          requestId: e.requestId,
          ...(e.sessionId ? { sessionId: e.sessionId } : {}),
        })
        .catch(() => undefined);
      // The last interceptor can have been removed just now (`matchesOrDrop`).
      if (this.fetchInterceptors.size === 0) await this.stopPausing(cdp);
      return;
    }
    const r = hit.response;
    const given = Object.entries(r.headers ?? {});
    const isType = ([name]: [string, string]) => name.toLowerCase() === "content-type";
    // One content type per response: `contentType`, else the one in `headers`.
    const contentType = r.contentType ?? given.find(isType)?.[1] ?? "application/json";
    const headers = [
      { name: "content-type", value: contentType },
      ...given.filter((h) => !isType(h)).map(([name, value]) => ({ name, value })),
    ];
    await cdp
      .send("Fetch.fulfillRequest", {
        requestId: e.requestId,
        responseCode: r.status ?? 200,
        responseHeaders: headers,
        body: Buffer.from(r.body ?? "", "utf-8").toString("base64"),
        ...(e.sessionId ? { sessionId: e.sessionId } : {}),
      })
      .catch(() => undefined);
  }

  /** Enable the CDP ServiceWorker domain on the session's top-level CDP and
   *  wire `Target.setAutoAttach` so newly-registered SWs auto-attach as child
   *  sessions. Idempotent. */
  async installSwListener(cdp: CDPSession): Promise<void> {
    if (this.swEnabled) return;
    this.swEnabled = true;
    // Enumerate + monitor running versions; auto-attach for a child session per SW.
    await cdp.send("ServiceWorker.enable").catch(() => undefined);
    await cdp
      .send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      })
      .catch(() => undefined);
    this.registerVersionUpdated(cdp);
    this.registerAttachDetach(cdp);
    this.registerRequestPaused(cdp);
  }

  private async applyFetchEnable(cdp: CDPSession, att: SwAttachment): Promise<void> {
    if (att.fetchEnabled) return;
    // CDP send routed to the child session: in flatten mode, the standard
    // CDPSession.send doesn't directly target a child session — but for our
    // workers use case Playwright doesn't expose per-child sessions through
    // the public surface. We rely on the parent CDP and the auto-attach
    // routing the Fetch events up with `sessionId` set.
    // We enable Fetch on the parent so all child Fetch events route up.
    await cdp
      .send("Fetch.enable", {
        patterns: [{ urlPattern: "*", requestStage: "Request" }],
      })
      .catch(() => undefined);
    att.fetchEnabled = true;
  }

  // -------------------------------------------------------------------------
  // Tool surface.

  /** Stable `sw-N` id for a SW script URL, or undefined once `SW_URL_MAX`
   *  distinct URLs hold an id and this one is not among them. Every path that
   *  mints an id goes through here, so the index stays bounded. A caller drops
   *  the SW or message that has no id. */
  private idForUrl(url: string): string | undefined {
    let id = this.swIdByUrl.get(url);
    if (id) return id;
    if (this.swIdByUrl.size >= SW_URL_MAX) return undefined;
    id = `sw-${this.nextSwId++}`;
    this.swIdByUrl.set(url, id);
    invariant(
      this.swIdByUrl.size <= SW_URL_MAX,
      `sw id index holds ${this.swIdByUrl.size} entries, cap is ${SW_URL_MAX}`,
    );
    return id;
  }

  /** The live SWs of a context as `{id, url, worker}`, one per `sw-N` id. Two
   *  live workers can share a script URL (two scopes, or a version swap); they
   *  share the id too, and the newest one stands for it. A worker whose URL
   *  cannot get an id (the index is full), or whose origin `policy` does not
   *  allow, is left out. */
  private liveWorkers(
    context: BrowserContext,
    policy?: OriginPolicy,
    origins?: ReadonlySet<string>,
  ): Array<{ id: string; url: string; worker: Worker }> {
    const byId = new Map<string, { id: string; url: string; worker: Worker }>();
    for (const worker of context.serviceWorkers()) {
      const url = worker.url();
      if (!inScope(url, origins) || (policy && !isOriginAllowed(url, policy))) continue;
      const id = this.idForUrl(url);
      if (!id) continue;
      this.seenLive.add(id);
      byId.delete(id);
      byId.set(id, { id, url, worker });
    }
    return [...byId.values()];
  }

  /** Listings for the `sw-*` family: the SWs Playwright currently holds for the
   *  context (`running`), then every other id this session saw live whose origin
   *  `policy` allows (`stopped`). Playwright drops a SW when its target goes
   *  away, so a stopped SW is no longer live, but a message it posted still
   *  carries its id. An id minted only from the page's message ring is not
   *  listed, because the page can name any URL it likes. */
  list(
    context: BrowserContext,
    policy?: OriginPolicy,
    origins?: ReadonlySet<string>,
  ): WorkerListing[] {
    const live = this.liveWorkers(context, policy, origins);
    const liveIds = new Set(live.map((w) => w.id));
    const out: WorkerListing[] = live.map(({ id, url }) => ({
      workerId: id,
      type: "service",
      url,
      state: "running",
    }));
    for (const [url, id] of this.swIdByUrl) {
      if (liveIds.has(id) || !this.seenLive.has(id)) continue;
      if (!inScope(url, origins) || (policy && !isOriginAllowed(url, policy))) continue;
      out.push({ workerId: id, type: "service", url, state: "stopped" });
    }
    return out;
  }

  /** Dispatch a `MessageEvent` into the matching SW global with `Worker.evaluate`. */
  async sendMessage(
    context: BrowserContext,
    args: { workerId: string; message: string },
    policy?: OriginPolicy,
    origins?: ReadonlySet<string>,
  ): Promise<{ ok: boolean; workerId: string; error?: string }> {
    const hit = this.liveWorkers(context, undefined, origins).find((w) => w.id === args.workerId);
    if (!hit)
      return {
        ok: false,
        workerId: args.workerId,
        error: `no service worker with id ${args.workerId}`,
      };
    if (policy && !isOriginAllowed(hit.url, policy))
      return {
        ok: false,
        workerId: args.workerId,
        error:
          `origin-blocked: service worker ${args.workerId} (${hit.url}) is on an origin the ` +
          "origin policy does not allow (BROWX_ALLOWED_ORIGINS / BROWX_BLOCKED_ORIGINS), so it is not messaged. " +
          `See ${docsUrl.troubleshootingOriginBlocked}`,
      };
    try {
      await hit.worker.evaluate(dispatchSwMessage, args.message);
      return { ok: true, workerId: args.workerId };
    } catch (err) {
      return {
        ok: false,
        workerId: args.workerId,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** Drain the server-side FROM-SW ring (optionally filtered to one `sw-*` id). */
  drainMessages(workerId?: string): WorkerMessage[] {
    const matching: WorkerMessage[] = [];
    const remaining: WorkerMessage[] = [];
    for (const m of this.swMessages) {
      if (!workerId || m.workerId === workerId) matching.push(m);
      else remaining.push(m);
    }
    this.swMessages = remaining;
    return matching;
  }

  async addFetchIntercept(
    cdp: CDPSession,
    spec: SwFetchInterceptSpec,
  ): Promise<{ key: string; fulfils: FulfilScope; skippedExecutable?: number; active: string[] }> {
    await this.installSwListener(cdp);
    const key = spec.pattern;
    const replacedSkipped = this.fetchInterceptors.get(key)?.skippedExecutable ?? 0;
    const allowExecutable = spec.allowExecutable === true;
    this.fetchInterceptors.set(key, {
      pattern: key,
      regex: globToRegex(key),
      response: spec.response,
      allowExecutable,
      skippedExecutable: 0,
    });
    // Enable Fetch on every currently-attached SW (and on the parent — we
    // need the parent Fetch.enable so child Fetch events route up).
    await cdp
      .send("Fetch.enable", {
        patterns: [{ urlPattern: "*", requestStage: "Request" }],
      })
      .catch(() => undefined);
    for (const att of this.swAttached.values()) {
      await this.applyFetchEnable(cdp, att).catch(() => undefined);
    }
    return {
      key,
      fulfils: allowExecutable ? "all" : "data",
      ...(replacedSkipped > 0 ? { skippedExecutable: replacedSkipped } : {}),
      active: this.listFetchIntercepts(),
    };
  }

  async removeFetchIntercept(
    cdp: CDPSession,
    sel: { pattern?: string },
  ): Promise<{ removed: string[]; skippedExecutable?: number; active: string[] }> {
    await this.installSwListener(cdp);
    const removed =
      sel.pattern === undefined
        ? [...this.fetchInterceptors.keys()]
        : this.fetchInterceptors.has(sel.pattern)
          ? [sel.pattern]
          : [];
    let skipped = 0;
    for (const key of removed) {
      skipped += this.fetchInterceptors.get(key)?.skippedExecutable ?? 0;
      this.fetchInterceptors.delete(key);
    }
    if (this.fetchInterceptors.size === 0) await this.stopPausing(cdp);
    return {
      removed,
      ...(skipped > 0 ? { skippedExecutable: skipped } : {}),
      active: this.listFetchIntercepts(),
    };
  }

  /** Disable Fetch so we don't pause every request for no reason. */
  private async stopPausing(cdp: CDPSession): Promise<void> {
    for (const att of this.swAttached.values()) att.fetchEnabled = false;
    await cdp.send("Fetch.disable").catch(() => undefined);
  }

  listFetchIntercepts(): string[] {
    return [...this.fetchInterceptors.keys()];
  }

  /** Append a FROM-SW message to the server-side ring, masked with `cut`
   *  before it is cut to `WORKER_DATA_MAX` characters. */
  recordSwMessage(
    workerId: string,
    data: string,
    at: number = Date.now(),
    cut: TextCut = PLAIN_CUT,
  ): void {
    this.swMessages.push({ workerId, data: clipWorkerData(data, cut), at });
    if (this.swMessages.length > SW_RING_MAX) {
      this.swMessages.splice(0, this.swMessages.length - SW_RING_MAX);
    }
  }

  /** Take the messages the page-side ring drained (`{url, data, at}` per
   *  message) into the server ring, under the `sw-N` id of the posting SW's
   *  script URL. The page owns that ring and can return anything, so the input
   *  is untyped: only the last `SW_RING_MAX` well-formed entries are kept, and
   *  every field is coerced and bounded. */
  ingestPageMessages(drained: unknown, policy?: OriginPolicy, cut: TextCut = PLAIN_CUT): void {
    if (!Array.isArray(drained)) return;
    for (const m of drained.slice(-SW_RING_MAX)) {
      if (typeof m !== "object" || m === null) continue;
      const { url, data, at } = m as { url?: unknown; data?: unknown; at?: unknown };
      const scriptUrl = typeof url === "string" ? url.slice(0, 2048) : "";
      // A SW on an origin the policy does not allow is not listed, so its
      // messages are not returned either.
      if (policy && !isOriginAllowed(scriptUrl, policy)) continue;
      // A page can name any URL it likes; past SW_URL_MAX distinct ones the
      // unknown URLs are dropped so the id index stays bounded.
      const id = this.idForUrl(scriptUrl);
      if (!id) continue;
      this.recordSwMessage(
        id,
        typeof data === "string" ? data : "",
        typeof at === "number" && Number.isFinite(at) ? at : Date.now(),
        cut,
      );
    }
  }

  /** Release all CDP listeners. Called from the session teardown. */
  dispose(): void {
    for (const off of this.detachers) {
      try {
        off();
      } catch {
        /* tolerate */
      }
    }
    this.detachers = [];
  }
}
