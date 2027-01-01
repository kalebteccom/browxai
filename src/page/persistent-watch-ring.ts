// Pure bounded ring buffer, cursor semantics, payload validation, and
// mask-first field capping for persistent DOM watches (`watch_start` /
// `watch_read` / `watch_stop`).
//
// Zero Playwright / CDP dependencies so it is directly unit-testable in Node.

import { timingSafeEqual } from "node:crypto";
import { capMasked, clipMasked, PLAIN_CUT, type TextCut } from "../util/frame-cap.js";
import { safeUrl, unwrapOrigin } from "../util/origin-unwrap.js";
import { redactKnownSecrets } from "../util/secret-patterns.js";
import {
  redactUrlForLog,
  sanitizeUrlsInText,
  sanitizeUrlsInTextWithSafeEnd,
} from "../util/url-sanitizer.js";

export type PersistentWatchEventKind = "added" | "removed" | "text" | "attribute" | "navigated";

export const PERSISTENT_WATCH_EVENT_KINDS: readonly PersistentWatchEventKind[] = [
  "added",
  "removed",
  "text",
  "attribute",
  "navigated",
];

export const DEFAULT_WATCH_EVENTS: readonly PersistentWatchEventKind[] = [
  "added",
  "text",
  "navigated",
];

export const MAX_WATCHES_PER_SESSION = 16;
export const MAX_STOPPED_WATCHES_RETAINED = 16;
export const DEFAULT_MAX_EVENTS = 200;
export const MIN_MAX_EVENTS = 1;
export const MAX_MAX_EVENTS = 2_000;
export const DEFAULT_MAX_TEXT_CHARS = 512;
export const MIN_MAX_TEXT_CHARS = 0;
export const MAX_MAX_TEXT_CHARS = 4_096;
export const WATCH_TEXT_SLACK = 4_096;
export const DEFAULT_RATE_LIMIT_PER_SEC = 20;
export const MIN_RATE_LIMIT_PER_SEC = 1;
export const MAX_RATE_LIMIT_PER_SEC = 100;
export const DEFAULT_DEBOUNCE_MS = 100;
export const MAX_DEBOUNCE_MS = 10_000;
export const DEFAULT_MAX_MATCHES_PER_EVENT = 20;
export const MAX_MAX_MATCHES_PER_EVENT = 100;
export const MAX_ATTRIBUTE_FILTER = 32;
export const MAX_ATTR_NAME_CHARS = 64;
export const MAX_ATTR_VALUE_CHARS = 512;
export const MAX_SELECTOR_CHARS = 512;
export const MAX_TARGET_CHARS = 160;
export const MAX_PAYLOAD_CHARS = 64 * 1024;
export const DEFAULT_WATCH_READ_LIMIT = 50;
export const MAX_WATCH_READ_LIMIT = 500;
export const MAX_WATCH_WAIT_MS = 30_000;
export const MAX_WAITERS_PER_WATCH = 16;

const KIND_SET: ReadonlySet<string> = new Set<string>(PERSISTENT_WATCH_EVENT_KINDS);

export interface PersistentWatchEvent {
  seq: number;
  ts: number;
  kind: PersistentWatchEventKind;
  selector: string;
  target: string;
  url: string;
  text?: string;
  attrName?: string;
  attrValue?: string;
  matchCount?: number;
}

export interface WatchReadResult {
  events: PersistentWatchEvent[];
  nextSeq: number;
  earliestSeq: number;
  dropped: number;
  rateDropped: number;
  overflowed: boolean;
  count: number;
  hasMore: boolean;
}

interface PendingWaiter {
  afterSeq: number;
  resolve: (woke: boolean) => void;
  cleanup: () => void;
}

/** Bounded FIFO ring buffer with strictly monotonic 1-based sequence IDs,
 *  eviction accounting, and AbortSignal-aware push waiters. */
export class WatchRingBuffer {
  private readonly cap: number;
  private readonly items: PersistentWatchEvent[] = [];
  private readonly waiters = new Set<PendingWaiter>();
  private _nextSeq = 1;
  private _dropped = 0;
  private _rateDropped = 0;
  private _closed = false;

  constructor(cap: number = DEFAULT_MAX_EVENTS) {
    if (!Number.isInteger(cap) || cap < MIN_MAX_EVENTS || cap > MAX_MAX_EVENTS) {
      throw new Error(
        `WatchRingBuffer: cap must be an integer in [${MIN_MAX_EVENTS}, ${MAX_MAX_EVENTS}]`,
      );
    }
    this.cap = cap;
  }

  get nextSeq(): number {
    return this._nextSeq;
  }

  get earliestSeq(): number {
    return this.items.length > 0 ? this.items[0]!.seq : this._nextSeq;
  }

  get dropped(): number {
    return this._dropped;
  }

  get rateDropped(): number {
    return this._rateDropped;
  }

  get size(): number {
    return this.items.length;
  }

  recordRateDrop(): void {
    this._rateDropped += 1;
  }

  push(event: Omit<PersistentWatchEvent, "seq">): PersistentWatchEvent {
    const seq = this._nextSeq++;
    const stored: PersistentWatchEvent = { ...event, seq };
    this.items.push(stored);
    while (this.items.length > this.cap) {
      this.items.shift();
      this._dropped += 1;
    }
    this.notifyWaiters(seq);
    return stored;
  }

  read(opts: { afterSeq?: number; limit?: number } = {}): WatchReadResult {
    const rawAfter = opts.afterSeq ?? 0;
    const afterSeq = Number.isFinite(rawAfter) ? Math.max(0, Math.floor(rawAfter)) : 0;
    const rawLimit = opts.limit ?? DEFAULT_WATCH_READ_LIMIT;
    const limit = Math.min(
      MAX_WATCH_READ_LIMIT,
      Math.max(1, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : DEFAULT_WATCH_READ_LIMIT),
    );
    const earliest = this.earliestSeq;
    const overflowed = this._dropped > 0 && afterSeq < earliest - 1;
    const matched: PersistentWatchEvent[] = [];
    let hasMore = false;
    for (const ev of this.items) {
      if (ev.seq <= afterSeq) continue;
      if (matched.length < limit) {
        matched.push(ev);
      } else {
        hasMore = true;
        break;
      }
    }
    return {
      events: matched,
      nextSeq: this._nextSeq,
      earliestSeq: earliest,
      dropped: this._dropped,
      rateDropped: this._rateDropped,
      overflowed,
      count: matched.length,
      hasMore,
    };
  }

  /** Wait until an event with `seq > afterSeq` arrives, the buffer closes,
   *  `timeoutMs` elapses, or `signal` aborts. Returns true if a new event
   *  arrived before timeout/close/abort. */
  waitForEvent(afterSeq: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    const target = Number.isFinite(afterSeq) ? Math.max(0, Math.floor(afterSeq)) : 0;
    if (this._nextSeq - 1 > target) return Promise.resolve(true);
    if (this._closed || signal?.aborted) return Promise.resolve(false);
    const waitMs = Math.min(MAX_WATCH_WAIT_MS, Math.max(1, Math.floor(timeoutMs)));
    if (this.waiters.size >= MAX_WAITERS_PER_WATCH) return Promise.resolve(false);

    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = (): void => finish(false);
      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener("abort", onAbort);
        this.waiters.delete(waiter);
      };
      const finish = (woke: boolean): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(woke);
      };
      const waiter: PendingWaiter = { afterSeq: target, resolve: finish, cleanup };
      this.waiters.add(waiter);
      timer = setTimeout(() => finish(false), waitMs);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  close(): void {
    this._closed = true;
    for (const w of [...this.waiters]) {
      w.resolve(false);
    }
    this.waiters.clear();
  }

  private notifyWaiters(seq: number): void {
    for (const w of [...this.waiters]) {
      if (seq > w.afterSeq) w.resolve(true);
    }
  }
}

export interface ParsedWatchBindingPayload {
  watchId: string;
  token: string;
  kind: PersistentWatchEventKind;
  target?: string;
  text?: string;
  attrName?: string;
  attrValue?: string;
  matchCount?: number;
}

function isBoundedString(v: unknown, maxLen: number): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= maxLen;
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (!isBoundedString(raw, MAX_PAYLOAD_CHARS)) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function clampMatchCount(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) return undefined;
  return Math.min(10_000, Math.floor(raw));
}

function attachOptionalPayloadFields(
  obj: Record<string, unknown>,
  out: ParsedWatchBindingPayload,
): void {
  if (typeof obj.target === "string") out.target = obj.target;
  if (typeof obj.text === "string") out.text = obj.text;
  if (typeof obj.attrName === "string") out.attrName = obj.attrName;
  if (typeof obj.attrValue === "string") out.attrValue = obj.attrValue;
  const matchCount = clampMatchCount(obj.matchCount);
  if (matchCount !== undefined) out.matchCount = matchCount;
}

/** Parse and structurally validate a raw CDP binding payload BEFORE trusting
 *  any field. Rejects non-strings and payloads past `MAX_PAYLOAD_CHARS`. */
export function parseWatchBindingPayload(raw: unknown): ParsedWatchBindingPayload | null {
  const obj = parseJsonObject(raw);
  if (!obj) return null;
  if (!isBoundedString(obj.watchId, 64) || !isBoundedString(obj.token, 128)) return null;
  if (typeof obj.kind !== "string" || !KIND_SET.has(obj.kind)) return null;

  const out: ParsedWatchBindingPayload = {
    watchId: obj.watchId,
    token: obj.token,
    kind: obj.kind as PersistentWatchEventKind,
  };
  attachOptionalPayloadFields(obj, out);
  return out;
}

/** Constant-time comparison of the per-watch CSPRNG token. */
export function watchTokenMatches(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Longest head of a built-in token that is too short for its pattern to match,
 *  rounded up. A cut that drops this many characters drops such a head whole. */
const KNOWN_TOKEN_SLACK = 64;

/** `cut` with the built-in token patterns applied after the session mask, so a
 *  token that crosses a cut is replaced before the text is shortened. */
export function withKnownTokens(cut: TextCut): TextCut {
  const { mask } = cut;
  return {
    mask: (s) => redactKnownSecrets(mask ? mask(s) : s),
    slack: Math.max(cut.slack, KNOWN_TOKEN_SLACK),
  };
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  // bound: strictly increases by 1 and stops at `min(a.length, b.length)`.
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  if (i > 0 && i < a.length && (a.charCodeAt(i - 1) & 0xfc00) === 0xd800) i--;
  return i;
}

/** Mask-first truncation for a page-supplied watch string whose upstream
 *  page reader kept `pageSlack` characters past `maxChars`.
 *
 *  Checks whether the raw string hit the page-side cut boundary BEFORE URL
 *  sanitisation alters its length, tracks the exact safe output offset across
 *  URL replacements (`sanitizeUrlsInTextWithSafeEnd`), and caps against the
 *  longest common prefix of `mask(urlCleaned)` and `mask(safePrefix)` so
 *  neither URL expansion nor mask-alias expansion in the unsafe tail can ever
 *  leak a partial secret head. */
export function clipWatchText(
  raw: string,
  maxChars: number,
  cut: TextCut = PLAIN_CUT,
  pageSlack: number = WATCH_TEXT_SLACK,
): string {
  if (maxChars <= 0) return "";
  const wasCut = raw.length > maxChars + pageSlack;
  if (!wasCut || !cut.mask || cut.slack <= 0) {
    const urlCleaned = sanitizeUrlsInText(raw);
    return clipMasked(urlCleaned, maxChars, cut.mask, {
      cut: wasCut,
      slack: 0,
      marker: "…",
      keep: maxChars,
    });
  }
  const safeRawEnd = Math.max(0, raw.length - cut.slack);
  const { text: urlCleaned, safeEnd } = sanitizeUrlsInTextWithSafeEnd(raw, safeRawEnd);
  if (safeEnd <= 0) return "…";
  const maskedFull = cut.mask(urlCleaned);
  const maskedPrefix = cut.mask(urlCleaned.slice(0, Math.min(safeEnd, urlCleaned.length)));
  const lcp = commonPrefixLength(maskedFull, maskedPrefix);
  const safeLimit = Math.min(
    maxChars,
    lcp,
    Math.max(0, maskedFull.length - (urlCleaned.length - safeEnd)),
  );
  return maskedFull.slice(0, Math.max(0, safeLimit)) + "…";
}

/** Mask-first truncation for a server-side watch string (attrName). */
export function capWatchField(raw: string, maxChars: number, cut: TextCut = PLAIN_CUT): string {
  if (maxChars <= 0) return "";
  const urlCleaned = sanitizeUrlsInText(raw);
  const capped = capMasked(urlCleaned, maxChars, cut.mask, cut.slack);
  return capped.truncated ? `${capped.payload}…` : capped.payload;
}

/** Sanitise an event URL (strips userinfo, query, fragment, and token-like path
 *  segments) and apply the current secrets mask. */
export function sanitizeWatchUrl(rawUrl: string, cut: TextCut = PLAIN_CUT): string {
  const redacted = redactUrlForLog(rawUrl);
  return cut.mask ? cut.mask(redacted) : redacted;
}

/** Extract the canonical origin key of `rawUrl`, unwrapping `blob:`/`filesystem:`.
 *  Returns `null` for opaque or unparseable origins (`about:blank`, `data:`, `file:`). */
export function originKeyOf(rawUrl: string): string | null {
  const parsed = safeUrl(rawUrl);
  const unwrapped = parsed && unwrapOrigin(parsed);
  if (!unwrapped) return null;
  return unwrapped.origin !== "null" ? unwrapped.origin : null;
}

export interface WatchOriginScope {
  sameOriginOnly: boolean;
  origin: string | null;
  initialOpaqueUrl: string | null;
}

/** True when `currentUrl` satisfies the watch's origin binding. Always fails
 *  closed on opaque origin drift when `sameOriginOnly` is true. */
export function watchOriginMatches(scope: WatchOriginScope, currentUrl: string): boolean {
  if (!scope.sameOriginOnly) return true;
  if (scope.origin !== null) return originKeyOf(currentUrl) === scope.origin;
  return scope.initialOpaqueUrl !== null && currentUrl === scope.initialOpaqueUrl;
}
