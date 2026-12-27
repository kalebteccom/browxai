// SafariEventSubstrate (RFC 0009 P4) - EventSubstrate adapter for Safari over
// its optional WebDriver-BiDi event stream (`log.entryAdded` and
// `browsingContext.load`).
//
// When BiDi did not negotiate on the session, `subscribe()` returns a no-op
// unsubscribe cleanly so Classic-only Safari sessions continue without error.
// When BiDi is live, both `ConsoleBuffer` (`console_read`) and `ReplaySession`
// (`.browx` archives) subscribe through this single port, giving Safari
// archives a real console stream without any Playwright Page.
//
// Dependency direction: consumer -> EventSubstrate (`event-substrate-types.ts`)
// -> this adapter -> SafariSessionHandle (via `../engine/index.js`). Never
// imports back from the `event-substrate.js` barrel.

import type { SafariSessionHandle } from "../engine/index.js";
import type {
  EventSubscribeOptions,
  EventSubstrate,
  TargetEvent,
  TargetEventKind,
} from "./event-substrate-types.js";

function wantsKind(filter: ReadonlySet<TargetEventKind> | null, kind: TargetEventKind): boolean {
  return filter === null || filter.has(kind);
}

function normalizeKinds(opts?: EventSubscribeOptions): ReadonlySet<TargetEventKind> | null {
  if (!opts?.kinds) return null;
  return opts.kinds instanceof Set ? opts.kinds : new Set(opts.kinds);
}

export class SafariEventSubstrate implements EventSubstrate {
  readonly engine = "safari";

  constructor(private readonly handle: SafariSessionHandle) {}

  subscribe(handler: (e: TargetEvent) => void, opts?: EventSubscribeOptions): () => void {
    const bidi = this.handle.bidi;
    if (!bidi) return () => undefined;

    const filter = normalizeKinds(opts);
    const offs: Array<() => void> = [];

    if (wantsKind(filter, "console")) {
      const onLog = (p: Record<string, unknown>): void => {
        const rawLevel = typeof p.level === "string" ? p.level : "info";
        const level = rawLevel === "warn" ? "warning" : rawLevel;
        const text = typeof p.text === "string" ? p.text : "";
        handler({ kind: "console", level, text });
      };
      bidi.on("log.entryAdded", onLog);
      offs.push(() => bidi.off("log.entryAdded", onLog));
    }

    if (wantsKind(filter, "navigated")) {
      const onLoad = (p: Record<string, unknown>): void => {
        if (typeof p.url !== "string") return;
        const frameId = typeof p.context === "string" ? p.context : "main";
        handler({ kind: "navigated", url: p.url, frameId });
      };
      bidi.on("browsingContext.load", onLoad);
      offs.push(() => bidi.off("browsingContext.load", onLoad));
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      for (const off of offs.splice(0)) off();
    };
  }
}
