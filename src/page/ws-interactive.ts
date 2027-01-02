// Interactive WebSocket primitives — capability `action`. The read-only
// `WsBuffer` is the observation half (`ws_read` + `ActionResult.network.wsFrames`);
// this is the mutation half:
//
//   • `ws_send({wsId, message})`      — push a payload onto a live page-side
//                                        WebSocket the agent identified via
//                                        `ws_read` / `__browxWs.list()`.
//   • `ws_intercept({pattern, ...})`  — route-handler-style pattern matching
//                                        for INBOUND WS messages. Three response
//                                        modes:
//        - `drop`          — discard the message before the page handler runs;
//        - `echo`          — re-send the same payload back to the server;
//        - `{data:string}` — replace the inbound payload with `data`.
//   • `ws_unintercept({pattern})`     — remove one interceptor (or all).
//
// CDP has no native "send a WS frame on an existing socket" primitive — frames
// are observable but not injectable from outside the page. So both halves run
// page-side via a wrapper installed on `window.WebSocket` at document-start
// (`Page.addInitScript`). The wrapper:
//
//   • Assigns each `WebSocket` a monotonic `wsId` (`ws-1`, `ws-2`, …) and
//     surfaces them via `window.__browxWs.list()` — the registry the agent
//     queries before `ws_send`. The ws IDs are observable to the agent
//     directly through `__browxWs.list()`, but a server-side index lets the
//     server-side dispatch validate ID liveness before evaluate().
//   • Exposes `__browxWs.send(wsId, payload)`. This calls the real (pre-
//     wrap) `WebSocket.prototype.send` so app-level event listeners do NOT
//     see a fake event — only the server does.
//   • Exposes `__browxWs.intercept(pattern, mode, replacement)`. Pattern is a
//     glob (the `*` / `**` family — see `globToRegex` below; matches
//     against `socket.url` at match-time). When an inbound `message` event
//     fires on a matching socket, the wrapper consults its interceptor
//     queue BEFORE dispatching to app handlers:
//        drop    — stopImmediatePropagation; don't deliver.
//        echo    — call the real `send()` with the inbound `data`; also
//                  delivers to app handlers (the contract is "the page
//                  thinks it got the message AND a mirror went out").
//        replace — synthesise a fresh `MessageEvent` with the replacement
//                  payload, dispatch THAT, suppress the original.
//   • Tracks active interceptors so `unintercept({pattern})` removes one
//     and `unintercept({})` clears the whole set.
//
// Server-side this file mints the init script (one constant — same shape as
// `BROWX_PAGE_STUB`) and exposes a registry the MCP handlers can call.

import type { Frame, Page } from "playwright-core";
import { contextBindingBudget, type BindingHost } from "../session/context-binding-budget.js";
import { boundPageCall } from "../util/deadline.js";
import { WS_MAX_URL_CHARS } from "../util/endpoint-urls.js";
import { log } from "../util/logging.js";
import {
  WS_PAGE_SCRIPT,
  buildWsBootScript,
  type WsBootInterceptor,
} from "./ws-interactive-script.js";

export { WS_PAGE_SCRIPT, buildWsBootScript };

const WS_INIT_SCRIPT_KEY = "ws-interactive:wrapper";
const WS_BOOT_SCRIPT_KEY = "ws-interactive:boot";

export interface WsInstallOptions {
  /** When set (attached sessions), install only on this page instead of the
   *  shared BrowserContext and sibling tabs. */
  scopePage?: Page;
}

// ---------------------------------------------------------------------------
// Pattern matching — shared with the route family's semantic intent (glob,
// not regex). The route tools hand the glob straight to Playwright; here we
// need to evaluate it ourselves both in-page (against `socket.url` on every
// inbound frame) and server-side (interceptor key lookup), so we compile it
// to a regex once. `*` matches a single path segment; `**` matches any
// number of characters (including `/`); everything else is literal.
//
// Exported for unit tests + reuse by the page-side script (stringified into
// the init script so the wrapper has the same matcher as the registry).

/** Maximum pattern length and distinct wildcard runs accepted by `globToRegex`
 *  to prevent catastrophic regex backtracking on untrusted patterns. */
export const MAX_WS_GLOB_LENGTH = 2048;
export const MAX_WS_GLOB_WILDCARDS = 16;

export function globToRegex(pat: string): RegExp {
  if (pat.length > MAX_WS_GLOB_LENGTH) {
    throw new RangeError(`ws_intercept: pattern exceeds ${MAX_WS_GLOB_LENGTH} characters`);
  }
  let out = "^";
  let wildcards = 0;
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i]!;
    if (c === "*") {
      let runEnd = i + 1;
      // bound: runEnd advances at most pat.length (<= MAX_WS_GLOB_LENGTH).
      while (runEnd < pat.length && pat[runEnd] === "*") runEnd++;
      const isDouble = runEnd - i >= 2;
      i = runEnd - 1;
      wildcards++;
      if (wildcards > MAX_WS_GLOB_WILDCARDS) {
        throw new RangeError(
          `ws_intercept: pattern exceeds ${MAX_WS_GLOB_WILDCARDS} wildcard segments`,
        );
      }
      out += isDouble ? ".*" : "[^/]*";
    } else if ("\\^$.+?()[]{}|".includes(c)) {
      out += "\\" + c;
    } else {
      out += c;
    }
  }
  out += "$";
  return new RegExp(out);
}

// `__browxWs` lives in the page's main world, so the page can replace it and
// return anything. The checks below hold a result to the fields and sizes the
// wrapper produces. A string over its limit is left out whole: a cut could keep
// the head of a registered secret.

/** The most characters of an error the page side reports. */
const WS_MAX_ERROR_CHARS = 500;
/** The most sockets `listSockets` returns. */
const WS_MAX_LISTED_SOCKETS = 500;
const WS_ID = /^ws-\d{1,9}$/;

function asRecord(raw: unknown): Record<string, unknown> {
  return typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
}

function boundedString(raw: unknown, max: number): string | undefined {
  return typeof raw === "string" && raw.length <= max ? raw : undefined;
}

export interface WsSendResult {
  ok: boolean;
  wsId: string;
  url?: string;
  bytes?: number;
  error?: string;
}

function sendResult(raw: unknown, wsId: string): WsSendResult {
  const r = asRecord(raw);
  if (r.ok !== true) {
    const error = boundedString(r.error, WS_MAX_ERROR_CHARS);
    return { ok: false, wsId, error: error ?? "the page returned no usable result for the send" };
  }
  const url = boundedString(r.url, WS_MAX_URL_CHARS);
  const bytes = typeof r.bytes === "number" && Number.isFinite(r.bytes) ? r.bytes : undefined;
  return {
    ok: true,
    wsId,
    ...(url !== undefined ? { url } : {}),
    ...(bytes !== undefined ? { bytes } : {}),
  };
}

export type WsInterceptMode = "drop" | "echo" | "replace";

export interface WsInterceptSpec {
  /** Glob pattern matched against the WebSocket's `url` at frame time. */
  pattern: string;
  /** `"drop"`, `"echo"`, or `{ data: "<replacement payload>" }`. */
  response: "drop" | "echo" | { data: string };
}

type ActiveInterceptor = WsBootInterceptor;

/** Per-session interactive-WS registry. Tracks the active interceptors so
 *  `unintercept` / `list` can answer locally and seeds them across navigations
 *  via a keyed `ContextBindingBudget` init script. Installed at session
 *  creation when `action` is on, and again by `send` / `addInterceptor`, which
 *  is a no-op once it is in place. */
export class WsInteractiveRegistry {
  private interceptors = new Map<string, ActiveInterceptor>();
  /** Targets where the wrapper has been installed by this registry. */
  private installedTargets = new WeakSet<object>();

  private targetOf(page: Page, opts?: WsInstallOptions): BindingHost {
    return opts?.scopePage ?? page.context();
  }

  private pagesOf(page: Page, opts?: WsInstallOptions): Page[] {
    return opts?.scopePage ? [opts.scopePage] : page.context().pages();
  }

  /** Run `call` in each page and in the frames it already has. The boot script
   *  covers a document loaded later. A failure counts only in `page`. */
  private async inEveryFrame(
    page: Page,
    opts: WsInstallOptions | undefined,
    label: string,
    call: (target: Page | Frame) => Promise<unknown>,
  ): Promise<void> {
    await call(page);
    for (const p of this.pagesOf(page, opts)) {
      if (p !== page) await boundPageCall(call(p), label, () => undefined);
      const main = p.mainFrame();
      const children = p.frames().filter((f) => f !== main);
      await Promise.all(children.map((f) => boundPageCall(call(f), label, () => undefined)));
    }
  }

  private async syncBootInitScript(target: BindingHost): Promise<void> {
    await contextBindingBudget.installInitScript(
      target,
      WS_BOOT_SCRIPT_KEY,
      buildWsBootScript([...this.interceptors.values()]),
    );
  }

  /** Idempotent: installs the wrapper init script via `ContextBindingBudget`
   *  and best-effort re-injects into live document(s). Safe to call multiple
   *  times: the in-page guard `if (window.__browxWs) return;` short-circuits
   *  a re-run, and `ContextBindingBudget` deduplicates identical scripts per
   *  target. Called by the post-wire at session creation and by `send` /
   *  `addInterceptor`. */
  async install(page: Page, opts?: WsInstallOptions): Promise<void> {
    const target = this.targetOf(page, opts);
    await contextBindingBudget.installInitScript(target, WS_INIT_SCRIPT_KEY, WS_PAGE_SCRIPT);
    this.installedTargets.add(target);
    if (this.interceptors.size > 0) {
      await this.syncBootInitScript(target);
    }
    // Re-inject for the current document(s); addInitScript only fires on future navigations.
    for (const p of this.pagesOf(page, opts)) {
      await boundPageCall(p.evaluate(WS_PAGE_SCRIPT), "ws-interactive-page-inject", () => {
        log.warn("ws-interactive: timed out injecting init script into existing page; skipping");
      });
      const main = p.mainFrame();
      const children = p.frames().filter((f) => f !== main);
      await Promise.all(
        children.map((f) =>
          boundPageCall(f.evaluate(WS_PAGE_SCRIPT), "ws-interactive-frame-inject", () => undefined),
        ),
      );
    }
  }

  /** Send `message` on the page-side WS identified by `wsId`. Returns
   *  `{ ok:true, wsId, url, bytes }` on success; `{ ok:false, error }`
   *  if the wrapper didn't find the id or the socket isn't OPEN. */
  async send(
    page: Page,
    args: { wsId: string; message: string },
    opts?: WsInstallOptions,
  ): Promise<WsSendResult> {
    await this.install(page, opts);
    const { wsId, message } = args;
    const r: unknown = await page.evaluate(
      ({ id, msg }) => {
        const w = globalThis.__browxWs;
        if (!w) return { ok: false, error: "__browxWs not installed (init-script race?)" };
        return w.send(id, msg);
      },
      { id: wsId, msg: message },
    );
    return sendResult(r, wsId);
  }

  async addInterceptor(
    page: Page,
    spec: WsInterceptSpec,
    opts?: WsInstallOptions,
  ): Promise<{ key: string; active: string[] }> {
    // Validate the pattern up front so over-long or pathological globs fail closed
    // before mutating server state or injecting into the page.
    globToRegex(spec.pattern);
    await this.install(page, opts);
    const mode: WsInterceptMode =
      spec.response === "drop" ? "drop" : spec.response === "echo" ? "echo" : "replace";
    const replacement = typeof spec.response === "object" ? spec.response.data : undefined;
    const key = spec.pattern;
    this.interceptors.set(key, {
      pattern: key,
      mode,
      ...(replacement !== undefined ? { replacement } : {}),
    });
    const target = this.targetOf(page, opts);
    await this.syncBootInitScript(target);
    const payload = { pattern: key, mode, replacement: replacement ?? null };
    await this.inEveryFrame(page, opts, "ws-interactive-sync-intercept", (t) =>
      t.evaluate(({ pattern, mode: m, replacement: rep }) => {
        const w = globalThis.__browxWs;
        if (!w) return;
        w.intercept(pattern, m, rep);
      }, payload),
    );
    return { key, active: this.list() };
  }

  async removeInterceptor(
    page: Page,
    sel: { pattern?: string },
    opts?: WsInstallOptions,
  ): Promise<{ removed: string[]; active: string[] }> {
    const target = this.targetOf(page, opts);
    if (!this.installedTargets.has(target) && this.interceptors.size === 0) {
      return { removed: [], active: [] };
    }
    await this.install(page, opts);
    let removed: string[];
    if (sel.pattern === undefined) {
      removed = [...this.interceptors.keys()];
      this.interceptors.clear();
    } else if (this.interceptors.has(sel.pattern)) {
      removed = [sel.pattern];
      this.interceptors.delete(sel.pattern);
    } else {
      removed = [];
    }
    await this.syncBootInitScript(target);
    const payload = { pattern: sel.pattern ?? null };
    await this.inEveryFrame(page, opts, "ws-interactive-sync-unintercept", (t) =>
      t.evaluate(({ pattern }) => {
        const w = globalThis.__browxWs;
        if (!w) return;
        if (pattern === null) w.unintercept(undefined);
        else w.unintercept(pattern);
      }, payload),
    );
    return { removed, active: this.list() };
  }

  /** Server-side mirror of the active patterns — order = insertion. */
  list(): string[] {
    return [...this.interceptors.keys()];
  }

  /** Read the page-side `__browxWs.list()` registry to surface live WS
   *  endpoints + their `wsId`. Best-effort: returns `[]` if the wrapper
   *  isn't installed (`install` is the lazy installer; this method is
   *  for `ws_send` discoverability and shouldn't itself force install). */
  async listSockets(page: Page): Promise<Array<{ wsId: string; url: string; readyState: number }>> {
    const raw: unknown = await page.evaluate(() => {
      const w = globalThis.__browxWs;
      return w ? w.list() : [];
    });
    if (!Array.isArray(raw)) return [];
    return raw.slice(-WS_MAX_LISTED_SOCKETS).flatMap((entry: unknown) => {
      const { wsId, url, readyState } = asRecord(entry);
      if (typeof wsId !== "string" || !WS_ID.test(wsId)) return [];
      return [
        {
          wsId,
          url: boundedString(url, WS_MAX_URL_CHARS) ?? "",
          readyState: typeof readyState === "number" ? readyState : 3,
        },
      ];
    });
  }
}

// Page-side handle shape — declared here for the server-side `evaluate`
// callbacks; the page-side script below is the implementation.
interface BrowxWsApi {
  send(id: string, msg: string): { ok: boolean; url?: string; bytes?: number; error?: string };
  intercept(pattern: string, mode: WsInterceptMode, replacement?: string | null): void;
  unintercept(pattern?: string): void;
  sync(list: Array<{ pattern: string; mode: WsInterceptMode; replacement?: string | null }>): void;
  list(): Array<{ wsId: string; url: string; readyState: number }>;
}

// The wrapper script installs `__browxWs` on the page-side global. Typing it on
// `globalThis` gives the `evaluate` callbacks a precise handle (`BrowxWsApi |
// undefined`) instead of an `any` member access. `undefined` models the
// init-script race the callbacks already guard against.
declare global {
  var __browxWs: BrowxWsApi | undefined;
}
