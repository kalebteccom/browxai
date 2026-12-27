// The EventSubstrate port (RFC 0009 P4) - the engine-agnostic subscription seam
// for target lifecycle and observation events (console, uncaught errors,
// navigation, new pages/popups, dialogs, and target close).
//
// Dependency direction (architecture doctrine section 1): replay orchestrator /
// console buffer -> EventSubstrate (this port) -> adapter -> Playwright Page |
// Safari BiDi | native no-op. This file names no vendor type, so the
// `ports-name-no-vendor-type` dependency-cruiser rule holds. Implementations
// live in `event-substrate-playwright.ts`, `event-substrate-safari.ts`, and
// `event-substrate-none.ts`, re-exported through `./event-substrate.js`.

/** Closed union of target-level events surfaced across engines. Network and
 *  WebSocket streams remain on `NetworkSubstrate`, which owns their rings and
 *  per-action taps. */
export type TargetEvent =
  | { kind: "console"; level: string; text: string }
  | { kind: "error"; message: string; stack?: string }
  | { kind: "navigated"; url: string; frameId: string }
  | { kind: "page-opened"; url: string }
  | { kind: "dialog"; dialogType: string; message: string }
  | { kind: "closed" };

/** Discriminant names for `TargetEvent`. */
export type TargetEventKind = TargetEvent["kind"];

/** Optional subscription filter. Single-kind consumers (such as `ConsoleBuffer`)
 *  pass `kinds` so adapters attach only the underlying listeners they need and
 *  avoid unused event fan-out (and avoid attaching Playwright's `dialog`
 *  listener when a caller is not observing dialogs). */
export interface EventSubscribeOptions {
  readonly kinds?: ReadonlySet<TargetEventKind> | readonly TargetEventKind[];
}

/** Engine-agnostic event subscription port. One instance wraps one session's
 *  engine handle; callers receive normalized `TargetEvent` records and an
 *  idempotent unsubscribe thunk. Ring and log bounds belong to the caller (L7). */
export interface EventSubstrate {
  /** Engine tag for diagnostics and per-engine tests. */
  readonly engine: string;
  /** Subscribe to target events. Returns an idempotent unsubscribe thunk. */
  subscribe(handler: (e: TargetEvent) => void, opts?: EventSubscribeOptions): () => void;
}
