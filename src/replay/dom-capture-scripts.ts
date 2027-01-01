// Page-side rrweb script builders and replay envelope helpers for DOM capture
// (RFC 0007). Strictly vendor-free: zero `playwright-core` imports so this
// module stays outside the replay Playwright allowlist.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { redactUrlForLog } from "../util/url-sanitizer.js";
import type { ReplayEvent } from "./schema.js";

/** Page-side globals shared between init scripts, stop scripts, and Node binding registration. */
export const EMIT_BINDING = "__browx_rrweb_emit";

const INSTALL_FLAG = "__browx_rrweb_installed";
const STOP_FN = "__browx_rrweb_stop";
const CONFIG_KEY = "__browx_rrweb_cfg";
const START_FN = "__browx_rrweb_start";

export const DOM_EVENT_TYPE = "dom/rrweb";
export const DOM_PAYLOAD_VERSION = 1;

/** Password, OTP, and payment card fields are masked whatever the caller asks
 *  for. rrweb sets `data-rr-is-password` on a field whose type changed away from
 *  `password` (a "show password" toggle), so that field stays masked. The
 *  autocomplete hints cover fields that were already shown when recording started. */
const ALWAYS_MASKED_SELECTOR =
  'input[type=password],[data-rr-is-password],input[autocomplete*="-password" i],input[autocomplete="one-time-code" i],input[autocomplete^="cc-" i]';

/** Every rrweb input-type key except `select`: masking a `<select>` also drops
 *  `option.selected`, which costs replay fidelity for no privacy gain. */
const MASKABLE_INPUT_TYPES = [
  "color",
  "date",
  "datetime-local",
  "email",
  "month",
  "number",
  "range",
  "search",
  "tel",
  "text",
  "time",
  "url",
  "week",
  "textarea",
  "password",
] as const;

let bundleCache: string | undefined;

/** The rrweb UMD bundle source. Resolved through the package entry and then by
 *  sibling filename: `rrweb`'s `exports` map has no subpath for the UMD build,
 *  so resolving `rrweb/dist/...` directly throws ERR_PACKAGE_PATH_NOT_EXPORTED. */
export function rrwebBundleSource(): string {
  if (bundleCache !== undefined) return bundleCache;
  const require = createRequire(import.meta.url);
  const entry = require.resolve("rrweb");
  bundleCache = readFileSync(join(dirname(entry), "rrweb.umd.min.cjs"), "utf-8");
  return bundleCache;
}

/** Wrap the bundle so it always publishes `globalThis.rrweb`. The UMD header
 *  prefers CommonJS and AMD when it finds them, and a page that ships RequireJS
 *  would otherwise capture rrweb into an anonymous module and leave no global. */
function wrapBundle(bundle: string): string {
  return `(function () {\nvar define = void 0, exports = void 0, module = void 0;\n${bundle}\n}).call(globalThis);`;
}

const STOP_ACTIVE_SNIPPET = [
  "if (cfg) { cfg.gen = (cfg.gen || 0) + 1; cfg.runningExtra = null; }",
  `try { if (typeof w[${JSON.stringify(STOP_FN)}] === "function") w[${JSON.stringify(STOP_FN)}](); } catch (e) {}`,
  `w[${JSON.stringify(STOP_FN)}] = null; w[${JSON.stringify(INSTALL_FLAG)}] = false;`,
].join("\n  ");

function starterScript(maskSelectors: string[]): string {
  const config = JSON.stringify({
    binding: EMIT_BINDING,
    flag: INSTALL_FLAG,
    stop: STOP_FN,
    always: ALWAYS_MASKED_SELECTOR,
    extra: maskSelectors.join(","),
    inputTypes: MASKABLE_INPUT_TYPES,
    active: true,
    runningExtra: null,
    gen: 0,
  });
  return `(function () {
  var C = ${config};
  var w = globalThis;
  w[${JSON.stringify(CONFIG_KEY)}] = C;
  w[${JSON.stringify(START_FN)}] = function (cfg) {
    if (!cfg || !cfg.active || w[cfg.flag]) return;
    var rr = w.rrweb;
    if (!rr || typeof rr.record !== "function") return;
    w[cfg.flag] = true;
    cfg.runningExtra = cfg.extra;
    var gen = (cfg.gen = (cfg.gen || 0) + 1), pending = [], waiting = false;
    function flush() {
      if (cfg.gen !== gen || !cfg.active) { pending.length = 0; waiting = false; return; }
      var fn = w[cfg.binding];
      if (typeof fn !== "function") { setTimeout(flush, 20); return; }
      waiting = false;
      while (pending.length) {
        if (cfg.gen !== gen || !cfg.active) { pending.length = 0; return; }
        try { fn(pending.shift()); } catch (e) { return; }
      }
    }
    function send(line) {
      if (cfg.gen !== gen || !cfg.active) return;
      var fn = w[cfg.binding];
      if (typeof fn === "function" && !pending.length) { try { fn(line); } catch (e) {} return; }
      if (pending.length > 5000) pending.shift();
      pending.push(line);
      if (!waiting) { waiting = true; flush(); }
    }
    var maskSel = cfg.always + (cfg.extra ? "," + cfg.extra : "");
    function masked(el) {
      try { return !!(el && el.matches && (el.matches(maskSel) || (el.closest && el.closest(maskSel)))); }
      catch (e) { return true; }
    }
    var inputOptions = {};
    for (var i = 0; i < cfg.inputTypes.length; i++) inputOptions[cfg.inputTypes[i]] = true;
    w[cfg.stop] = rr.record({
      emit: function (e) { try { send(JSON.stringify(e)); } catch (err) {} },
      maskInputOptions: inputOptions,
      maskInputFn: function (text, el) {
        try { return masked(el) ? "*".repeat(String(text).length) : text; }
        catch (e) { return "*".repeat(String(text || "").length); }
      },
      maskTextSelector: cfg.extra || null,
      inlineStylesheet: true,
      recordCrossOriginIframes: true,
      collectFonts: false,
    });
  };
  w[${JSON.stringify(START_FN)}](C);
})();`;
}

/** Tiny init-script patch registered on re-attach or detach so future
 *  documents pick up the latest active flag and mask selectors. Runs
 *  synchronously before page scripts: immediately stops any recorder started
 *  by an earlier init script on detach, or stops and restarts with fresh
 *  maskSelectors on re-attach. */
export function configUpdateScript(active: boolean, maskSelectors: string[]): string {
  const extraLiteral = JSON.stringify(maskSelectors.join(","));
  return `(function () {
  var w = globalThis, cfg = w[${JSON.stringify(CONFIG_KEY)}];
  if (!cfg) return;
  var wasRunning = !!w[${JSON.stringify(INSTALL_FLAG)}], changed = cfg.runningExtra !== ${extraLiteral};
  cfg.active = ${JSON.stringify(active)}; cfg.extra = ${extraLiteral};
  if (!cfg.active) { ${STOP_ACTIVE_SNIPPET} return; }
  if (wasRunning) { if (!changed) return; ${STOP_ACTIVE_SNIPPET} }
  var fn = w[${JSON.stringify(START_FN)}];
  if (typeof fn === "function") fn(cfg);
})();`;
}

/** Evaluated on an already-open page when re-attaching with new mask selectors
 *  or after a prior stop. Returns true when restarted in place, false if the
 *  page does not hold the bundle yet. */
export function restartScript(maskSelectors: string[]): string {
  return `(function () {
  var w = globalThis, cfg = w[${JSON.stringify(CONFIG_KEY)}];
  ${STOP_ACTIVE_SNIPPET}
  var fn = w[${JSON.stringify(START_FN)}];
  if (!cfg || typeof fn !== "function") return false;
  cfg.active = true; cfg.extra = ${JSON.stringify(maskSelectors.join(","))};
  fn(cfg); return true;
})();`;
}

/** Shadow DOM and same-origin iframes need no flag: rrweb's serialiser walks
 *  `shadowRoot` and same-origin frame documents from the top-level recorder.
 *  `recordCrossOriginIframes` stops a same-origin subframe from starting a
 *  second recorder and emitting a duplicate full snapshot: in a subframe that
 *  path returns a no-op, and a cross-origin subframe forwards to the parent
 *  instead. Playwright's `addInitScript` runs in every frame, so without it
 *  every iframe would emit its own stream. */
export function initScript(maskSelectors: string[]): string {
  return `${wrapBundle(rrwebBundleSource())}\n${starterScript(maskSelectors)}`;
}

/** Evaluated on open pages during detach to deactivate and stop the recorder. */
export function stopScript(): string {
  return `(function () {
  var w = globalThis, cfg = w[${JSON.stringify(CONFIG_KEY)}];
  if (cfg) cfg.active = false;
  ${STOP_ACTIVE_SNIPPET}
})();`;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** rrweb's Meta event (type 4) names the page address. Record it the way the
 *  network and lifecycle events record a URL. */
export function stripMetaHref(payload: unknown): unknown {
  if (!isRecord(payload) || payload.type !== 4 || !isRecord(payload.data)) return payload;
  const { href } = payload.data;
  if (typeof href !== "string") return payload;
  return { ...payload, data: { ...payload.data, href: redactUrlForLog(href) } };
}

/** Wrap one rrweb event in the browxai envelope. `targetId` is written only on
 *  a multi-target session, and is ABSENT (not `undefined`) otherwise so the
 *  serialised line stays small on the common single-tab path. */
export function toReplayEvent(
  payload: unknown,
  ctx: { t: number; targetId?: string | undefined; multiTarget: boolean },
): ReplayEvent<unknown> {
  const event: ReplayEvent<unknown> = {
    t: Math.max(0, Math.round(ctx.t)),
    type: DOM_EVENT_TYPE,
    v: DOM_PAYLOAD_VERSION,
    payload,
  };
  if (ctx.multiTarget && ctx.targetId !== undefined) event.targetId = ctx.targetId;
  return event;
}

/** The rrweb event's own `timestamp` is when the page saw it; Node arrival time
 *  is later by the binding round-trip. Prefer the former so a DOM mutation and
 *  a CDP network event land in the right order on one timeline. */
export function eventTimestamp(payload: unknown, clockOrigin: number, fallback: number): number {
  const ts = (payload as { timestamp?: unknown } | null)?.timestamp;
  const at = typeof ts === "number" && Number.isFinite(ts) ? ts : fallback;
  return at - clockOrigin;
}
