// Types, option normalisation, and record construction helpers for
// PersistentWatchManager (`./persistent-watch.ts`).

import { randomBytes } from "node:crypto";
import type { CDPSession, Page } from "playwright-core";
import type { SecretRegistry } from "../util/secrets.js";
import type { OriginPolicy } from "../policy/origin.js";
import { TokenBucket } from "./binding-guard.js";
import {
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_MAX_EVENTS,
  DEFAULT_MAX_MATCHES_PER_EVENT,
  DEFAULT_MAX_TEXT_CHARS,
  DEFAULT_RATE_LIMIT_PER_SEC,
  DEFAULT_WATCH_EVENTS,
  MAX_ATTR_NAME_CHARS,
  MAX_ATTR_VALUE_CHARS,
  MAX_ATTRIBUTE_FILTER,
  MAX_DEBOUNCE_MS,
  MAX_MAX_EVENTS,
  MAX_MAX_MATCHES_PER_EVENT,
  MAX_MAX_TEXT_CHARS,
  MAX_RATE_LIMIT_PER_SEC,
  MIN_MAX_EVENTS,
  MIN_MAX_TEXT_CHARS,
  MIN_RATE_LIMIT_PER_SEC,
  originKeyOf,
  PERSISTENT_WATCH_EVENT_KINDS,
  WATCH_TEXT_SLACK,
  WatchRingBuffer,
  type PersistentWatchEventKind,
  type WatchReadResult,
} from "../page/persistent-watch-ring.js";
import type { WatchScriptConfig } from "./persistent-watch-script.js";

export interface PersistentWatchStartOptions {
  selector: string;
  events?: readonly PersistentWatchEventKind[];
  attributeFilter?: readonly string[];
  subtree?: boolean;
  includeText?: boolean;
  maxTextChars?: number;
  maxEvents?: number;
  debounceMs?: number;
  rateLimitPerSec?: number;
  maxMatchesPerEvent?: number;
  sameOriginOnly?: boolean;
  originPolicy: OriginPolicy;
}

export interface PersistentWatchSummary {
  watchId: string;
  active: boolean;
  stoppedReason?: string;
  selector: string;
  events: PersistentWatchEventKind[];
  origin: string | null;
  sameOriginOnly: boolean;
  startedAt: number;
  stoppedAt?: number;
  maxEvents: number;
  buffered: number;
  nextSeq: number;
  earliestSeq: number;
  dropped: number;
  rateDropped: number;
}

export type PersistentWatchStartResult =
  | {
      ok: true;
      watchId: string;
      selector: string;
      events: PersistentWatchEventKind[];
      origin: string | null;
      sameOriginOnly: boolean;
      url: string;
      maxEvents: number;
      nextSeq: number;
      activeCount: number;
    }
  | { ok: false; error: string; url?: string };

export type PersistentWatchReadResult =
  | ({
      ok: true;
      watchId: string;
      active: boolean;
      stoppedReason?: string;
      selector: string;
      origin: string | null;
      sameOriginOnly: boolean;
    } & WatchReadResult)
  | { ok: false; error: string };

export interface ActiveWatchRecord {
  watchId: string;
  token: string;
  selector: string;
  events: PersistentWatchEventKind[];
  eventSet: Set<PersistentWatchEventKind>;
  attributeFilter?: string[];
  subtree: boolean;
  includeText: boolean;
  maxTextChars: number;
  pageSlack: number;
  maxEvents: number;
  debounceMs: number;
  rateLimitPerSec: number;
  maxMatchesPerEvent: number;
  sameOriginOnly: boolean;
  origin: string | null;
  initialOpaqueUrl: string | null;
  originPolicy: OriginPolicy;
  startedAt: number;
  stoppedAt?: number;
  stoppedReason?: string;
  ring: WatchRingBuffer;
  bucket: TokenBucket;
  lastNavUrl: string;
}

export interface PersistentWatchManagerDeps {
  getPage: () => Page;
  secrets: SecretRegistry | null;
  now?: () => number;
  /** Injectable CDP opener for unit tests. Defaults to `openCdp(() => page.context().newCDPSession(page))`. */
  openCdpSession?: (page: Page) => Promise<CDPSession>;
  /** Lazy getter so teardown's `closeSignal` (assigned after `postWire`) is always read live. */
  getCloseSignal?: () => AbortSignal | undefined;
}

function clampInt(raw: number | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

function normalizeEvents(
  raw: readonly PersistentWatchEventKind[] | undefined,
): PersistentWatchEventKind[] {
  const valid = new Set<string>(PERSISTENT_WATCH_EVENT_KINDS);
  const src = raw && raw.length > 0 ? raw : DEFAULT_WATCH_EVENTS;
  const out: PersistentWatchEventKind[] = [];
  for (const ev of src) {
    if (valid.has(ev) && !out.includes(ev)) out.push(ev);
  }
  return out.length > 0 ? out : [...DEFAULT_WATCH_EVENTS];
}

function normalizeAttributeFilter(raw: readonly string[] | undefined): string[] | undefined {
  if (!raw || raw.length === 0) return undefined;
  const out: string[] = [];
  for (const name of raw) {
    if (typeof name !== "string") continue;
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > MAX_ATTR_NAME_CHARS) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
    if (out.length >= MAX_ATTRIBUTE_FILTER) break;
  }
  return out.length > 0 ? out : undefined;
}

export function createWatchRecord(
  idSeq: number,
  selector: string,
  currentUrl: string,
  opts: PersistentWatchStartOptions,
  nowMs: number,
  slack: number,
): ActiveWatchRecord {
  const origin = originKeyOf(currentUrl);
  const events = normalizeEvents(opts.events);
  const maxEvents = clampInt(opts.maxEvents, DEFAULT_MAX_EVENTS, MIN_MAX_EVENTS, MAX_MAX_EVENTS);
  const rateLimitPerSec = clampInt(
    opts.rateLimitPerSec,
    DEFAULT_RATE_LIMIT_PER_SEC,
    MIN_RATE_LIMIT_PER_SEC,
    MAX_RATE_LIMIT_PER_SEC,
  );
  return {
    watchId: `w-${idSeq}-${randomBytes(4).toString("hex")}`,
    token: randomBytes(16).toString("hex"),
    selector,
    events,
    eventSet: new Set(events),
    attributeFilter: normalizeAttributeFilter(opts.attributeFilter),
    subtree: opts.subtree ?? true,
    includeText: opts.includeText ?? true,
    maxTextChars: clampInt(
      opts.maxTextChars,
      DEFAULT_MAX_TEXT_CHARS,
      MIN_MAX_TEXT_CHARS,
      MAX_MAX_TEXT_CHARS,
    ),
    pageSlack: Math.max(WATCH_TEXT_SLACK, slack),
    maxEvents,
    debounceMs: clampInt(opts.debounceMs, DEFAULT_DEBOUNCE_MS, 0, MAX_DEBOUNCE_MS),
    rateLimitPerSec,
    maxMatchesPerEvent: clampInt(
      opts.maxMatchesPerEvent,
      DEFAULT_MAX_MATCHES_PER_EVENT,
      1,
      MAX_MAX_MATCHES_PER_EVENT,
    ),
    sameOriginOnly: opts.sameOriginOnly ?? true,
    origin,
    initialOpaqueUrl: origin === null ? currentUrl : null,
    originPolicy: opts.originPolicy,
    startedAt: nowMs,
    ring: new WatchRingBuffer(maxEvents),
    bucket: new TokenBucket(Math.max(10, rateLimitPerSec), rateLimitPerSec, nowMs),
    lastNavUrl: currentUrl,
  };
}

export function toWatchSummary(w: ActiveWatchRecord, active: boolean): PersistentWatchSummary {
  return {
    watchId: w.watchId,
    active,
    ...(w.stoppedReason ? { stoppedReason: w.stoppedReason } : {}),
    selector: w.selector,
    events: [...w.events],
    origin: w.origin,
    sameOriginOnly: w.sameOriginOnly,
    startedAt: w.startedAt,
    ...(w.stoppedAt !== undefined ? { stoppedAt: w.stoppedAt } : {}),
    maxEvents: w.maxEvents,
    buffered: w.ring.size,
    nextSeq: w.ring.nextSeq,
    earliestSeq: w.ring.earliestSeq,
    dropped: w.ring.dropped,
    rateDropped: w.ring.rateDropped,
  };
}

export function toWatchScriptConfig(w: ActiveWatchRecord): WatchScriptConfig {
  return {
    watchId: w.watchId,
    token: w.token,
    selector: w.selector,
    events: [...w.events],
    subtree: w.subtree,
    childList: w.eventSet.has("added") || w.eventSet.has("removed") || w.eventSet.has("text"),
    attributes: w.eventSet.has("attribute"),
    characterData: w.eventSet.has("text"),
    ...(w.attributeFilter ? { attributeFilter: [...w.attributeFilter] } : {}),
    sameOriginOnly: w.sameOriginOnly,
    origin: w.origin,
    includeText: w.includeText,
    maxTextChars: w.maxTextChars,
    pageSlack: w.pageSlack,
    debounceMs: w.debounceMs,
    rateLimitPerSec: w.rateLimitPerSec,
    maxMatchesPerEvent: w.maxMatchesPerEvent,
    maxAttrValueChars: MAX_ATTR_VALUE_CHARS,
  };
}

export function combineAbortSignals(
  a: AbortSignal | undefined,
  b: AbortSignal | undefined,
): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}
