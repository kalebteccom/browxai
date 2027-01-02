// Web Workers transport — the page-side half of the Workers façade.
//
// No CDP primitive lets us call `postMessage` on a worker we didn't construct.
// So we install a page-side wrapper of `window.Worker` at document-start
// (`Page.addInitScript`) — same shape as `ws-interactive.ts`'s `__browxWs`.
// The wrapper:
//   • Assigns each worker a monotonic id (`ww-1`, `ww-2`, …).
//   • Mirrors every message FROM the worker into a page-side ring
//     (`window.__browxWorkers.drain(id?)` — server reads it via `evaluate`).
//   • Exposes `__browxWorkers.post(id, msg)` which calls the underlying
//     `Worker.prototype.postMessage` — the worker's `onmessage` sees a real
//     event, not a synthetic one.
// Service Workers talk back to the page through `navigator.serviceWorker`
// `message` events (`client.postMessage` in the SW). The same init script
// listens for those and keeps them in a second page-side ring
// (`__browxWorkers.drainSw()`), tagged with the SW's script URL. The page ring
// is the only buffer a flooding page can fill: no binding is involved, so there
// is no per-call CDP traffic for `binding-guard` to meter, and the ring is
// capped at 500 entries of about 8 KiB each.
//
// A message is cut to 4,000 characters, but the server does the cut: the page
// keeps `WORKER_PAGE_SLACK` characters past it, so the server masks a
// registered value that crosses the cut before cutting (`clipWorkerData`). The
// script is installed before any secret is registered, so that slack is fixed.
//
// This is the same trade-off `ws-interactive.ts` made: CDP attach-to-worker
// adds a separate session per worker for a feature (postMessage IPC) that's
// fundamentally page-side. The in-page proxy keeps the message ring naturally
// co-located with the IPC surface.
//
// `WorkersPageChannel` owns the install-once latch and the `page.evaluate`
// bridges. It is engine-blind beyond the `Page` handle: all state lives on the
// page, so there is nothing to dispose here.

import type { Page } from "playwright-core";
import { boundPageCall } from "../util/deadline.js";
import { clipPageText, pageReadLength, type TextCut } from "../util/frame-cap.js";
import { log } from "../util/logging.js";
import type { WorkerListing, WorkerMessage } from "./workers-types.js";

// ---------------------------------------------------------------------------
// Page-side wrapper script — wraps `window.Worker` exactly once. Mirrors the
// shape of `WS_PAGE_SCRIPT` in `ws-interactive.ts`. Browser-only JS, no
// TS-only syntax — this string is shipped verbatim into the page via
// `Page.addInitScript`.

/** Longest message data a reader gets, in characters, before the "…" marker. */
export const WORKER_DATA_MAX = 4000;
/** Characters the page keeps past `WORKER_DATA_MAX`. A registered value longer
 *  than this that crosses the cut leaves its head. */
export const WORKER_PAGE_SLACK = 4096;
const PAGE_READ = pageReadLength(WORKER_DATA_MAX, WORKER_PAGE_SLACK);

/** Mask a message's data with `cut.mask`, then cut it to `WORKER_DATA_MAX`
 *  characters plus "…". `data` came from the page ring, which kept at most
 *  `WORKER_DATA_MAX + WORKER_PAGE_SLACK + 1` characters; with no secret
 *  registered the result is the cut the page used to make. */
export function clipWorkerData(data: string, cut: TextCut): string {
  return clipPageText(
    data,
    WORKER_DATA_MAX,
    { mask: cut.mask, slack: WORKER_PAGE_SLACK },
    { marker: "…", keep: WORKER_DATA_MAX },
  );
}

/** Entries the page-side rings hold, and so the most a read takes from them. */
const PAGE_RING_MAX = 500;
/** Longest worker script URL a listing keeps; a longer one is dropped. */
const WORKER_URL_MAX = 2048;
/** A Web Worker id as the page-side wrapper mints it. */
const WW_ID = /^ww-\d{1,12}$/;

/** `__browxWorkers` lives in the page's main world, so the page can replace it
 *  and return anything from `list`, `post` and `drain`. These checks hold the
 *  results to the shape and size the page-side wrapper produces. */
function asEntries(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(-PAGE_RING_MAX)
    .filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null);
}

export const WORKERS_PAGE_SCRIPT = `(() => {
  if (window.__browxWorkers) return;
  var NativeWorker = window.Worker;
  if (!NativeWorker) return;
  var nativePost = NativeWorker.prototype.postMessage;
  var workers = new Map(); // wwId -> Worker
  var urls = new Map(); // wwId -> script URL given at construction
  var messages = []; // {workerId, data, at} ring (capped at 500)
  var swMessages = []; // {url, data, at} ring of service-worker -> page messages
  var MAX = 500;
  var nextId = 1;

  // Binary data is described, not copied: as JSON one typed array is an object
  // with a key per element, built on the page's main thread for every message.
  function binaryLabel(v) {
    if (typeof v !== "object" || v === null) return null;
    var tag = Object.prototype.toString.call(v).slice(8, -1);
    if (ArrayBuffer.isView(v) || tag === "ArrayBuffer" || tag === "SharedArrayBuffer") {
      return "[" + tag + " " + v.byteLength + " bytes]";
    }
    return null;
  }

  function serialise(payload) {
    var data;
    try {
      data = typeof payload === "string" ? payload : binaryLabel(payload);
      if (data === null) {
        data = JSON.stringify(payload, function (_key, v) {
          var label = binaryLabel(v);
          return label === null ? v : label;
        });
      }
    } catch (_) {
      data = "[unserialisable]";
    }
    if (typeof data !== "string") data = "[unserialisable]";
    if (data.length > ${PAGE_READ}) data = data.slice(0, ${PAGE_READ});
    return data;
  }

  function recordMessage(id, payload) {
    messages.push({ workerId: id, data: serialise(payload), at: Date.now() });
    if (messages.length > MAX) messages.splice(0, messages.length - MAX);
  }

  // Service workers are not constructed by the page, so there is no wrapper to
  // install: listen for what they post back to this window instead.
  try {
    if (navigator.serviceWorker && navigator.serviceWorker.addEventListener) {
      navigator.serviceWorker.addEventListener("message", function (ev) {
        var url = "";
        try { url = String(ev.source && ev.source.scriptURL ? ev.source.scriptURL : ""); } catch (_) {}
        swMessages.push({ url: url, data: serialise(ev.data), at: Date.now() });
        if (swMessages.length > MAX) swMessages.splice(0, swMessages.length - MAX);
      });
    }
  } catch (_) {}

  function Wrapped(scriptURL, opts) {
    // Like the native constructor: refuse a call without new, and give a
    // subclass instance the subclass prototype.
    if (!new.target) {
      throw new TypeError("Failed to construct 'Worker': Please use the 'new' operator, this DOM object constructor cannot be called as a function.");
    }
    var args = arguments.length > 1 ? [scriptURL, opts] : [scriptURL];
    var w = Reflect.construct(NativeWorker, args, new.target === Wrapped ? NativeWorker : new.target);
    var id = "ww-" + (nextId++);
    workers.set(id, w);
    // The script URL can't be read back from a Worker on most engines.
    try { urls.set(id, String(scriptURL && scriptURL.href ? scriptURL.href : scriptURL || "")); } catch (_) {}
    // Mirror every message-from-worker into the ring. We use addEventListener
    // (not onmessage) so we don't fight with app-side onmessage handlers.
    try {
      w.addEventListener("message", function (ev) { recordMessage(id, ev.data); });
    } catch (_) {}
    return w;
  }
  Wrapped.prototype = NativeWorker.prototype;
  try { Object.defineProperty(Wrapped, "name", { value: "Worker" }); } catch (_) {}
  window.Worker = Wrapped;

  window.__browxWorkers = {
    list: function () {
      var out = [];
      workers.forEach(function (w, id) {
        out.push({ workerId: id, url: urls.get(id) || "" });
      });
      return out;
    },
    post: function (id, msg) {
      var w = workers.get(id);
      if (!w) return { ok: false, error: "no worker with id " + id };
      try {
        nativePost.call(w, msg);
        return { ok: true };
      } catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) };
      }
    },
    drain: function (id) {
      var out;
      if (id) {
        out = [];
        var kept = [];
        for (var i = 0; i < messages.length; i++) {
          if (messages[i].workerId === id) out.push(messages[i]);
          else kept.push(messages[i]);
        }
        messages = kept;
      } else {
        out = messages.slice();
        messages.length = 0;
      }
      return out;
    },
    drainSw: function () {
      var out = swMessages.slice();
      swMessages.length = 0;
      return out;
    },
  };
})();`;

// ---------------------------------------------------------------------------
// Page-side API installed by `WORKERS_PAGE_SCRIPT` on the page's global.

interface BrowxWorkersApi {
  list(): Array<{ workerId: string; url: string }>;
  post(id: string, msg: string): { ok: boolean; error?: string };
  drain(id?: string): Array<{ workerId: string; data: string; at: number }>;
  drainSw(): Array<{ url: string; data: string; at: number }>;
}

// The page-side wrapper (`WORKERS_PAGE_SCRIPT`) installs `__browxWorkers` on
// the page's global. Declare it so the `page.evaluate` callbacks below — which
// run in that DOM context — read it with a precise type instead of `any`.
declare global {
  var __browxWorkers: BrowxWorkersApi | undefined;
}

// ---------------------------------------------------------------------------
// Per-session channel. Owns the page-side wrapper installation and the
// `page.evaluate` bridges for the `ww-*` worker family.

export class WorkersPageChannel {
  /** Where the page-side wrapper has been installed: a context, or one tab. */
  private installed = new WeakSet<object>();

  /** Install the page-side `Worker` wrapper. Idempotent. Called eagerly at
   *  session creation (under capability `read`) so workers opened by the
   *  initial document are seen — same posture as `WsInteractiveRegistry`. */
  async installPageWrapper(page: Page, tabOnly = false): Promise<void> {
    const target = tabOnly ? page : page.context();
    if (this.installed.has(target)) return;
    this.installed.add(target);
    await target.addInitScript({ content: WORKERS_PAGE_SCRIPT });
    // re-inject for the current document — addInitScript only fires on
    // future navigations.
    for (const p of tabOnly ? [page] : page.context().pages()) {
      await boundPageCall(p.evaluate(WORKERS_PAGE_SCRIPT), "workers-page-inject", () => {
        log.warn("workers: timed out injecting init script into existing page; skipping");
      });
    }
  }

  /** Enumerate the live Web Workers via the page-side `__browxWorkers.list()`. */
  async list(page: Page): Promise<WorkerListing[]> {
    const out: WorkerListing[] = [];
    try {
      const ws = await page.evaluate(() => {
        const w = globalThis.__browxWorkers;
        return w ? w.list() : [];
      });
      for (const e of asEntries(ws)) {
        if (typeof e.workerId !== "string" || !WW_ID.test(e.workerId)) continue;
        // Dropped whole, not cut: a cut could keep the head of a secret.
        const url = typeof e.url === "string" && e.url.length <= WORKER_URL_MAX ? e.url : "";
        out.push({ workerId: e.workerId, type: "web", url });
      }
    } catch {
      /* page navigation race — empty is fine */
    }
    return out;
  }

  /** `postMessage` to a `ww-*` worker via the page-side `__browxWorkers.post`. */
  async post(
    page: Page,
    workerId: string,
    message: string,
  ): Promise<{ ok: boolean; workerId: string; error?: string }> {
    const r = await page.evaluate(
      ({ id, msg }) => {
        const w = globalThis.__browxWorkers;
        if (!w) return { ok: false, error: "__browxWorkers not installed (init-script race?)" };
        return w.post(id, msg);
      },
      { id: workerId, msg: message },
    );
    const res = (typeof r === "object" && r !== null ? r : {}) as { ok?: unknown; error?: unknown };
    return {
      ok: res.ok === true,
      workerId,
      ...(typeof res.error === "string" && res.error.length <= WORKER_DATA_MAX
        ? { error: res.error }
        : {}),
    };
  }

  /** Drain the page-side ring of FROM-worker messages. */
  async drain(page: Page, workerId?: string): Promise<WorkerMessage[]> {
    const out: WorkerMessage[] = [];
    try {
      const drained = await page.evaluate(
        ({ id }) => {
          const w = globalThis.__browxWorkers;
          if (!w) return [];
          return w.drain(id ?? undefined);
        },
        { id: workerId ?? null },
      );
      for (const m of asEntries(drained)) {
        if (typeof m.workerId !== "string" || !WW_ID.test(m.workerId)) continue;
        // The honest wrapper never keeps more than PAGE_READ characters.
        const data = typeof m.data === "string" ? m.data.slice(0, PAGE_READ) : "";
        const at = typeof m.at === "number" && Number.isFinite(m.at) ? m.at : Date.now();
        out.push({ workerId: m.workerId, data, at });
      }
    } catch {
      /* race — empty is fine */
    }
    return out;
  }

  /** Drain the page-side ring of service-worker -> page messages. Returned as
   *  `unknown`: the page owns `__browxWorkers`, so the server validates and
   *  bounds the result before it keeps anything (see `WorkersSwChannel`). */
  async drainSw(page: Page): Promise<unknown> {
    try {
      return await page.evaluate(() => {
        const w = globalThis.__browxWorkers;
        return w ? w.drainSw() : [];
      });
    } catch {
      return []; // navigation race — empty is fine
    }
  }
}
