// PlaywrightEventSubstrate (RFC 0009 P4) - EventSubstrate adapter for the
// Playwright engines (chromium, firefox, webkit, android, electron).
//
// Translates Playwright Page / BrowserContext events into normalized
// `TargetEvent` records. Only the listeners requested by `opts.kinds` are
// attached, so a console-only or replay consumer never installs a stray
// `page.on("dialog")` listener (which disables Playwright's auto-dismiss) and
// never pays for discarded events.
//
// Dependency direction: consumer -> EventSubstrate (`event-substrate-types.ts`)
// -> this adapter -> Playwright Page / BrowserContext. Never imports back from
// the `event-substrate.js` barrel.

import type { BrowserContext, ConsoleMessage, Dialog, Frame, Page } from "playwright-core";
import type {
  EventSubscribeOptions,
  EventSubstrate,
  TargetEvent,
  TargetEventKind,
} from "./event-substrate-types.js";

/** Scope for `page-opened` events:
 *  - `"context"`: persistent/incognito sessions own the whole BrowserContext
 *    and listen on `context.on("page")`.
 *  - `"page"`: attached sessions share a user browser context and listen only
 *    on `page.on("popup")` (recursively for popups opened by leased popups). */
export type PlaywrightEventScope = "context" | "page";

function wantsKind(filter: ReadonlySet<TargetEventKind> | null, kind: TargetEventKind): boolean {
  return filter === null || filter.has(kind);
}

function normalizeKinds(opts?: EventSubscribeOptions): ReadonlySet<TargetEventKind> | null {
  if (!opts?.kinds) return null;
  return opts.kinds instanceof Set ? opts.kinds : new Set(opts.kinds);
}

function safeOff(target: unknown, event: string, fn: (...args: never[]) => void): void {
  const rec = target as { off?: (ev: string, listener: (...args: never[]) => void) => void };
  if (typeof rec.off === "function") rec.off(event, fn);
}

function attachContextPages(ctx: BrowserContext, handler: (e: TargetEvent) => void): () => void {
  const onPage = (p: Page): void => {
    handler({ kind: "page-opened", url: p.url() });
  };
  ctx.on("page", onPage);
  return () => safeOff(ctx, "page", onPage);
}

function attachPagePopups(page: Page, handler: (e: TargetEvent) => void): () => void {
  const listening = new Set<Page>();
  const onPopup = (p: Page): void => {
    handler({ kind: "page-opened", url: p.url() });
    listen(p);
    if (typeof p.once === "function") {
      p.once("close", () => {
        safeOff(p, "popup", onPopup);
        listening.delete(p);
      });
    }
  };
  const listen = (target: Page): void => {
    if (listening.has(target) || typeof target.on !== "function") return;
    listening.add(target);
    target.on("popup", onPopup);
  };
  listen(page);
  return () => {
    for (const p of listening) safeOff(p, "popup", onPopup);
    listening.clear();
  };
}

export class PlaywrightEventSubstrate implements EventSubstrate {
  readonly engine: string;
  private readonly scope: PlaywrightEventScope;

  constructor(
    private readonly page: Page,
    engine = "chromium",
    scope: PlaywrightEventScope = "context",
  ) {
    this.engine = engine;
    this.scope = scope;
  }

  subscribe(handler: (e: TargetEvent) => void, opts?: EventSubscribeOptions): () => void {
    const filter = normalizeKinds(opts);
    const offs: Array<() => void> = [];

    if (wantsKind(filter, "console")) {
      const onConsole = (m: ConsoleMessage): void => {
        handler({ kind: "console", level: m.type(), text: m.text() });
      };
      this.page.on("console", onConsole);
      offs.push(() => safeOff(this.page, "console", onConsole));
    }

    if (wantsKind(filter, "error")) {
      const onError = (err: Error): void => {
        handler({
          kind: "error",
          message: err.message,
          ...(err.stack !== undefined ? { stack: err.stack } : {}),
        });
      };
      this.page.on("pageerror", onError);
      offs.push(() => safeOff(this.page, "pageerror", onError));
    }

    if (wantsKind(filter, "navigated")) {
      const onFrame = (frame: Frame): void => {
        if (typeof this.page.mainFrame === "function" && frame !== this.page.mainFrame()) return;
        handler({ kind: "navigated", url: frame.url(), frameId: "main" });
      };
      this.page.on("framenavigated", onFrame);
      offs.push(() => safeOff(this.page, "framenavigated", onFrame));
    }

    if (wantsKind(filter, "page-opened")) {
      if (this.scope === "page") {
        offs.push(attachPagePopups(this.page, handler));
      } else if (typeof this.page.context === "function") {
        offs.push(attachContextPages(this.page.context(), handler));
      }
    }

    if (wantsKind(filter, "dialog")) {
      const onDialog = (d: Dialog): void => {
        handler({ kind: "dialog", dialogType: d.type(), message: d.message() });
      };
      this.page.on("dialog", onDialog);
      offs.push(() => safeOff(this.page, "dialog", onDialog));
    }

    if (wantsKind(filter, "closed")) {
      const onClose = (): void => {
        handler({ kind: "closed" });
      };
      this.page.on("close", onClose);
      offs.push(() => safeOff(this.page, "close", onClose));
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      for (const off of offs.splice(0)) off();
    };
  }
}
