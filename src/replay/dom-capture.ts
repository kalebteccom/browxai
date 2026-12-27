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

import type { BrowserContext, Page } from "playwright-core";
import { dropControlFromRrweb } from "../helper/human-control-filter.js";
import { bindingGuard } from "../session/binding-guard.js";
import { contextBindingBudget } from "../session/context-binding-budget.js";
import { teardownCall } from "../util/deadline.js";
import { log } from "../util/logging.js";
import {
  EMIT_BINDING,
  configUpdateScript,
  eventTimestamp,
  initScript,
  restartScript,
  stopScript,
  stripMetaHref,
  toReplayEvent,
} from "./dom-capture-scripts.js";
import type { ReplayEvent } from "./schema.js";

export {
  DOM_EVENT_TYPE,
  DOM_PAYLOAD_VERSION,
  eventTimestamp,
  rrwebBundleSource,
  stripMetaHref,
  toReplayEvent,
} from "./dom-capture-scripts.js";

/** A page that has not navigated yet. `page.url()` is synchronous and reads the
 *  last committed URL, so this never races the emit path. */
function isBlankDocument(page: Page): boolean {
  const url = page.url();
  return url === "" || url === "about:blank";
}

export interface DomCaptureOptions {
  /** Unix ms. Every emitted `t` is relative to it (`ReplayManifest.clockOrigin`). */
  clockOrigin: number;
  /** Every rrweb event, wrapped in the browxai envelope. The registered-secret
   *  mask does NOT run here: the ONE chokepoint is `Redactor.mask` in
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
      payload = stripMetaHref(dropControlFromRrweb(JSON.parse(json) as unknown));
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
  // of the current DOM, not the pristine one: the init-script path is the only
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
  const stopper = stopScript();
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
