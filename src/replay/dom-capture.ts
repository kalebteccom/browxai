// DOM stream capture (RFC 0007). rrweb records the page; every rrweb event is
// carried verbatim as the payload of one `dom/rrweb` envelope from
// `./schema.js`. The envelope, the clock and the schema version stay ours, so
// the recorder is swappable without changing the artifact format.
//
// rrweb arrives as a UMD BUNDLE injected via `addInitScript`, not as a browxai
// page-side function literal, so the stringified-arrow trap
// (docs/ai-context/page-side-functions/dom-export-trap.md) does not apply to
// the bundle. It DOES apply to the way events come back: they cross to Node
// through an `exposeBinding` whose page-side call passes a JSON STRING, the
// same shape every `src/session/*-attach.ts` binding uses, because a function
// or an exotic object cannot be serialised across CDP.

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { log } from "../util/logging.js";
import { teardownCall } from "../util/deadline.js";
import { bindingGuard } from "../session/binding-guard.js";
import { contextBindingBudget } from "../session/context-binding-budget.js";
import { dropControlFromRrweb } from "../helper/human-control-filter.js";
import type { ReplayEvent } from "./schema.js";

/** Page-side globals. Kept in one place because the init script, the stop
 *  script and the Node-side binding registration all have to agree. */
const EMIT_BINDING = "__browx_rrweb_emit";

const INSTALL_FLAG = "__browx_rrweb_installed";
const STOP_FN = "__browx_rrweb_stop";
const CONFIG_KEY = "__browx_rrweb_cfg";
const START_FN = "__browx_rrweb_start";

/** A page that has not navigated yet. `page.url()` is synchronous and reads the
 *  last committed URL, so this never races the emit path. */
function isBlankDocument(page: Page): boolean {
  const url = page.url();
  return url === "" || url === "about:blank";
}

export const DOM_EVENT_TYPE = "dom/rrweb";
export const DOM_PAYLOAD_VERSION = 1;

/** `input[type=password]` is masked whatever the caller asks for. */
const ALWAYS_MASKED_SELECTOR = "input[type=password]";

/** Every rrweb input-type key except `select` — masking a `<select>` also drops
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

export interface DomCaptureOptions {
  /** Unix ms. Every emitted `t` is relative to it (`ReplayManifest.clockOrigin`). */
  clockOrigin: number;
  /** Every rrweb event, wrapped in the browxai envelope. The registered-secret
   *  mask does NOT run here — the ONE chokepoint is `Redactor.mask` in
   *  `src/replay/redact.ts`, and `session.ts` routes this callback's output
   *  through `redactEvent` before appending to the log. Keeping the mask off
   *  this file was the fix for a drift that had this module calling
   *  `applyMaskDeep` directly instead of through the shared redactor. */
  onEvent: (event: ReplayEvent<unknown>) => void;
  /** Extra CSS selectors masked on top of `input[type=password]`. */
  maskSelectors?: string[];
  /** When set (attached / BYOB sessions), scope capture strictly to this page
   *  and popups it opens, never installing bindings or init scripts on the
   *  shared `BrowserContext`, and drop events from any other tab. */
  scopePage?: Page;
  /** RFC 0005 target identity for a page. Defaults to a stable synthetic id;
   *  the session layer passes the pool's real CDP target id. */
  targetIdFor?: (page: Page) => string | undefined;
  /** How many targets the session currently holds. `targetId` is written only
   *  when this is > 1. Defaults to the context's page count (or the scoped
   *  page set's size when `scopePage` is set). */
  targetCount?: () => number;
  now?: () => number;
}

export interface DomCaptureHandle {
  detach(): Promise<void>;
  /** Envelopes handed to `onEvent` since attach. */
  readonly eventCount: number;
}

interface Attachment {
  sink: (json: string, page: Page | undefined) => void;
  active: boolean;
  maskExtra: string;
}

/** One binding per owned context (or per page in page-scoped attached mode).
 *  Re-attaching re-points the sink and updates the live + init-script mask
 *  configuration without re-registering the binding. */
const contextAttachments = new WeakMap<BrowserContext, Attachment>();
const pageAttachments = new WeakMap<Page, Attachment>();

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
function configUpdateScript(active: boolean, maskSelectors: string[]): string {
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
function restartScript(maskSelectors: string[]): string {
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
 *  `recordCrossOriginIframes` is what stops a same-origin subframe from
 *  starting a SECOND recorder and emitting a duplicate full snapshot — in a
 *  subframe that path returns a no-op, and a cross-origin subframe forwards to
 *  the parent instead. Playwright's `addInitScript` runs in every frame, so
 *  without it every iframe would emit its own stream. */
function initScript(maskSelectors: string[]): string {
  return `${wrapBundle(rrwebBundleSource())}\n${starterScript(maskSelectors)}`;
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

function syntheticTargetIds(): (page: Page) => string {
  const ids = new WeakMap<Page, string>();
  let next = 0;
  return (page) => {
    let id = ids.get(page);
    if (id === undefined) {
      next += 1;
      id = `dom-target-${next}`;
      ids.set(page, id);
    }
    return id;
  };
}

/**
 * Inject rrweb into every page of `context` and emit each rrweb event as one
 * `dom/rrweb` envelope. Injection is `addInitScript` on the CONTEXT, so the
 * bundle is re-injected on every new document and runs before any page script:
 * a bundle that lands late produces a full snapshot of an already-mutated DOM
 * and the replay starts from a page that never existed.
 */
export async function attachDomCapture(
  context: BrowserContext,
  options: DomCaptureOptions,
): Promise<DomCaptureHandle> {
  const maskSelectors = (options.maskSelectors ?? []).filter((s) => s.trim().length > 0);
  const maskExtra = maskSelectors.join(",");
  const now = options.now ?? (() => Date.now());
  const fallbackTargetId = syntheticTargetIds();
  const targetIdFor = options.targetIdFor ?? fallbackTargetId;
  const scopePage = options.scopePage;
  const ownedPages = scopePage ? new Set<Page>([scopePage]) : undefined;
  const targetCount =
    options.targetCount ?? (ownedPages ? () => ownedPages.size : () => context.pages().length);

  let count = 0;
  let detached = false;

  const sink = (json: string, page: Page | undefined): void => {
    if (detached) return;
    if (ownedPages && (page === undefined || !ownedPages.has(page))) return;
    // Capture attaches to the CONTEXT, so a page sitting on `about:blank`
    // records a meta + full snapshot before the session navigates anywhere.
    // rrweb replays from the last snapshot at or before the playhead, so those
    // two events make every replay open on a blank frame. Dropping them costs
    // nothing: there is no page state worth reviewing, and the real navigation
    // emits its own snapshot immediately after.
    if (page !== undefined && isBlankDocument(page)) return;
    let payload: unknown;
    try {
      // The await_human control's host element is browxai's own, not the page's.
      payload = dropControlFromRrweb(JSON.parse(json) as unknown);
    } catch (err) {
      log.warn("replay.dom-capture: unparseable rrweb payload", {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    // Masking runs downstream through `Redactor.mask` (the ONE chokepoint).
    // rrweb's own options cover the DOM side (`input[type=password]` + any
    // extra `maskSelectors`); the registered-secret pass runs on the assembled
    // envelope in `session.ts`, so a value that rrweb ignores (a token
    // rendered as page text, a header echoed into a data attribute) is still
    // stripped before the event reaches disk.
    const targetId = page ? targetIdFor(page) : undefined;
    count += 1;
    options.onEvent(
      toReplayEvent(payload, {
        t: eventTimestamp(payload, options.clockOrigin, now()),
        targetId,
        multiTarget: targetCount() > 1,
      }),
    );
  };

  if (scopePage && ownedPages) {
    const popupListening = new Set<Page>();
    const onPopup = (popup: Page): void => {
      if (detached || ownedPages.has(popup)) return;
      ownedPages.add(popup);
      listenPopups(popup);
      if (typeof popup.once === "function") {
        popup.once("close", () => {
          ownedPages.delete(popup);
          if (typeof popup.off === "function") popup.off("popup", onPopup);
          popupListening.delete(popup);
        });
      }
      void wireScopedPage(popup, sink, maskSelectors, maskExtra);
    };
    const listenPopups = (page: Page): void => {
      if (popupListening.has(page) || typeof page.on !== "function") return;
      popupListening.add(page);
      page.on("popup", onPopup);
    };
    await wireScopedPage(scopePage, sink, maskSelectors, maskExtra);
    listenPopups(scopePage);
    return {
      get eventCount() {
        return count;
      },
      async detach() {
        detached = true;
        for (const p of popupListening) {
          if (typeof p.off === "function") p.off("popup", onPopup);
        }
        popupListening.clear();
        const pages = [...ownedPages];
        await Promise.all(
          pages.map(async (p) => {
            const att = pageAttachments.get(p);
            if (att && att.sink === sink) {
              att.active = false;
              await contextBindingBudget
                .installInitScript(p, "replay:config", configUpdateScript(false, []))
                .catch(() => undefined);
            }
          }),
        );
        await stopRecordersOnPages(pages, sink);
      },
    };
  }

  const existing = contextAttachments.get(context);
  if (existing) {
    existing.sink = sink;
    if (!existing.active || existing.maskExtra !== maskExtra) {
      existing.active = true;
      existing.maskExtra = maskExtra;
      await contextBindingBudget
        .installInitScript(context, "replay:config", configUpdateScript(true, maskSelectors))
        .catch(() => undefined);
      await restartOnPages(safeContextPages(context), maskSelectors);
    }
  } else {
    const attachment: Attachment = { sink, active: true, maskExtra };
    contextAttachments.set(context, attachment);
    await installBinding(context, attachment);
    await installInitScript(context, maskSelectors);
  }

  return {
    get eventCount() {
      return count;
    },
    async detach() {
      detached = true;
      const att = contextAttachments.get(context);
      if (att && att.sink === sink) {
        att.active = false;
        await contextBindingBudget
          .installInitScript(context, "replay:config", configUpdateScript(false, []))
          .catch(() => undefined);
      }
      await stopRecorders(context, sink);
    },
  };
}

async function wireScopedPage(
  page: Page,
  sink: (json: string, page: Page | undefined) => void,
  maskSelectors: string[],
  maskExtra: string,
): Promise<void> {
  const existing = pageAttachments.get(page);
  if (existing) {
    existing.sink = sink;
    if (!existing.active || existing.maskExtra !== maskExtra) {
      existing.active = true;
      existing.maskExtra = maskExtra;
      await contextBindingBudget
        .installInitScript(page, "replay:config", configUpdateScript(true, maskSelectors))
        .catch(() => undefined);
      await restartOnPage(page, maskSelectors);
    }
    return;
  }
  const attachment: Attachment = { sink, active: true, maskExtra };
  pageAttachments.set(page, attachment);
  try {
    await contextBindingBudget.installBinding(
      page,
      EMIT_BINDING,
      bindingGuard.wrap("replay_emit", "replay", (source, payload: string) => {
        attachment.sink(payload, (source.page as Page | undefined) ?? page);
      }),
    );
  } catch (err) {
    log.warn("replay.dom-capture: page exposeBinding failed; DOM stream will be empty", {
      binding: EMIT_BINDING,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  const content = initScript(maskSelectors);
  try {
    await contextBindingBudget.installInitScript(page, "replay:init", content);
  } catch (err) {
    log.warn("replay.dom-capture: page addInitScript failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  await page.evaluate(content).catch(() => undefined);
}

async function restartOnPage(page: Page, maskSelectors: string[]): Promise<void> {
  const restarted = await page.evaluate(restartScript(maskSelectors)).catch(() => undefined);
  if (restarted === false) {
    await page.evaluate(initScript(maskSelectors)).catch(() => undefined);
  }
}

async function restartOnPages(pages: Page[], maskSelectors: string[]): Promise<void> {
  await Promise.all(pages.map((p) => restartOnPage(p, maskSelectors)));
}

function safeContextPages(context: BrowserContext): Page[] {
  try {
    return context.pages();
  } catch {
    return [];
  }
}

async function installBinding(context: BrowserContext, attachment: Attachment): Promise<void> {
  try {
    // A page can call this binding as fast as it likes. Over the per-page
    // budget an event is dropped without a reply and nothing else is touched:
    // the stream loses fidelity and no state is closed or failed.
    await contextBindingBudget.installBinding(
      context,
      EMIT_BINDING,
      bindingGuard.wrap("replay_emit", "replay", (source, payload: string) => {
        attachment.sink(payload, source.page as Page | undefined);
      }),
    );
  } catch (err) {
    // Already-registered is the expected failure on BYOB multi-attach, where
    // another browxai process owns the binding on the same Chrome. The page
    // side then queues forever rather than emitting into the void.
    log.warn("replay.dom-capture: exposeBinding failed; DOM stream will be empty", {
      binding: EMIT_BINDING,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function installInitScript(context: BrowserContext, maskSelectors: string[]): Promise<void> {
  const content = initScript(maskSelectors);
  try {
    await contextBindingBudget.installInitScript(context, "replay:init", content);
  } catch (err) {
    log.warn("replay.dom-capture: addInitScript failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  // `addInitScript` only reaches documents created after this call; a page that
  // is already open needs the bundle evaluated directly. Its full snapshot is
  // of the current DOM, not the pristine one — the init-script path is the only
  // one that gets the pristine snapshot.
  for (const page of safeContextPages(context)) {
    await page.evaluate(content).catch(() => undefined);
  }
}

async function stopRecorders(context: BrowserContext, sink: Attachment["sink"]): Promise<void> {
  const ctxAtt = contextAttachments.get(context);
  if (ctxAtt && ctxAtt.sink !== sink) return;
  await stopRecordersOnPages(safeContextPages(context), sink);
}

async function stopRecordersOnPages(pages: Page[], sink: Attachment["sink"]): Promise<void> {
  const targets = pages.filter((page) => {
    const att = pageAttachments.get(page);
    return !att || att.sink === sink;
  });
  if (targets.length === 0) return;
  const stopper = `(function () {
  var w = globalThis, cfg = w[${JSON.stringify(CONFIG_KEY)}];
  if (cfg) cfg.active = false;
  ${STOP_ACTIVE_SNIPPET}
})();`;
  await Promise.all(
    targets.map((page) =>
      teardownCall(
        Promise.resolve()
          .then(() => page.evaluate(stopper))
          .catch(() => undefined),
      ),
    ),
  );
}
