// Per-session persistent background DOM event watcher.
//
// Uses a dedicated CDP isolated world + Runtime.addBinding + MutationObserver
// (managed in `./persistent-watch-channel.ts`). Zero-overhead when idle: no
// CDP session, listener, binding, or init script exists until the first
// `watch_start`, and all of them are torn down as soon as the last active
// watch stops, the page closes, or the session disposes.

import { randomBytes } from "node:crypto";
import type { CDPSession, Page } from "playwright-core";
import { openCdp } from "../util/cdp-open.js";
import { textCutFor, type TextCut } from "../util/frame-cap.js";
import { log } from "../util/logging.js";
import { isOriginAllowed, type OriginPolicy } from "../policy/origin.js";
import {
  capWatchField,
  clipWatchText,
  MAX_ATTR_NAME_CHARS,
  MAX_ATTR_VALUE_CHARS,
  MAX_SELECTOR_CHARS,
  MAX_STOPPED_WATCHES_RETAINED,
  MAX_TARGET_CHARS,
  MAX_WATCHES_PER_SESSION,
  parseWatchBindingPayload,
  sanitizeWatchUrl,
  watchOriginMatches,
  watchTokenMatches,
  withKnownTokens,
  type WatchRingBuffer,
} from "../page/persistent-watch-ring.js";
import {
  openWatchChannel,
  syncWatchScripts,
  teardownWatchChannel,
  validateWatchSelector,
  type AttachedWatchChannel,
} from "./persistent-watch-channel.js";
import {
  combineAbortSignals,
  createWatchRecord,
  toWatchScriptConfig,
  toWatchSummary,
  type ActiveWatchRecord,
  type PersistentWatchManagerDeps,
  type PersistentWatchReadResult,
  type PersistentWatchStartOptions,
  type PersistentWatchStartResult,
  type PersistentWatchSummary,
} from "./persistent-watch-types.js";

export type {
  PersistentWatchManagerDeps,
  PersistentWatchReadResult,
  PersistentWatchStartOptions,
  PersistentWatchStartResult,
  PersistentWatchSummary,
} from "./persistent-watch-types.js";

/** Manages all persistent background DOM watches for a single browser session. */
export class PersistentWatchManager {
  private readonly deps: PersistentWatchManagerDeps;
  private readonly active = new Map<string, ActiveWatchRecord>();
  private readonly stopped = new Map<string, ActiveWatchRecord>();
  private readonly binding = `__browx_watch_${randomBytes(12).toString("hex")}`;
  private readonly world = `browxai-watch-${randomBytes(6).toString("hex")}`;
  private readonly now: () => number;
  private readonly openCdpSession: (page: Page) => Promise<CDPSession>;
  private channel: AttachedWatchChannel | null = null;
  private disposed = false;
  private wireChain: Promise<void> = Promise.resolve();
  private seqCounter = 0;

  constructor(deps: PersistentWatchManagerDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.openCdpSession =
      deps.openCdpSession ?? ((page) => openCdp(() => page.context().newCDPSession(page)));
  }

  private cut(): TextCut {
    return withKnownTokens(textCutFor(this.deps.secrets));
  }

  private enqueueWire<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.wireChain.then(fn, fn);
    this.wireChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  activeCount(): number {
    return this.active.size;
  }

  listSummaries(includeStopped = false): PersistentWatchSummary[] {
    const out: PersistentWatchSummary[] = [];
    for (const w of this.active.values()) out.push(toWatchSummary(w, true));
    if (includeStopped) {
      for (const w of this.stopped.values()) out.push(toWatchSummary(w, false));
    }
    return out;
  }

  async start(opts: PersistentWatchStartOptions): Promise<PersistentWatchStartResult> {
    if (this.disposed) {
      return { ok: false, error: "watch_start: persistent watch manager is disposed" };
    }
    const selector = typeof opts.selector === "string" ? opts.selector.trim() : "";
    if (!selector) {
      return { ok: false, error: "watch_start: selector must be a non-empty CSS selector" };
    }
    if (selector.length > MAX_SELECTOR_CHARS) {
      return {
        ok: false,
        error: `watch_start: selector exceeds ${MAX_SELECTOR_CHARS} characters`,
      };
    }

    return await this.enqueueWire(async () => {
      if (this.disposed) {
        return { ok: false, error: "watch_start: persistent watch manager is disposed" };
      }
      if (this.active.size >= MAX_WATCHES_PER_SESSION) {
        return {
          ok: false,
          error: `watch_start: maximum of ${MAX_WATCHES_PER_SESSION} active watches per session reached. Stop an existing watch with watch_stop.`,
        };
      }
      let page: Page;
      try {
        page = this.deps.getPage();
      } catch (err) {
        return {
          ok: false,
          error: `watch_start: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      const currentUrl = page.url();
      if (!isOriginAllowed(currentUrl, opts.originPolicy)) {
        return {
          ok: false,
          error: "watch_start: current page origin is blocked by origin policy",
          url: sanitizeWatchUrl(currentUrl, this.cut()),
        };
      }

      const record = createWatchRecord(
        ++this.seqCounter,
        selector,
        currentUrl,
        opts,
        this.now(),
        this.cut().slack,
      );
      const openedChannelNow = this.channel === null;
      try {
        const ch = await this.ensureChannel(page);
        if (this.disposed) {
          if (openedChannelNow) await this.teardownChannel();
          return { ok: false, error: "watch_start: session closed while starting watch" };
        }
        const valid = await validateWatchSelector(ch, this.world, selector);
        if (!valid.ok) {
          if (openedChannelNow && this.active.size === 0) await this.teardownChannel();
          return { ok: false, error: `watch_start: invalid CSS selector (${valid.error})` };
        }
        this.active.set(record.watchId, record);
        const configs = [...this.active.values()].map(toWatchScriptConfig);
        await syncWatchScripts(ch, this.binding, this.world, configs);
      } catch (err) {
        this.active.delete(record.watchId);
        record.ring.close();
        if (this.active.size === 0) {
          await this.teardownChannel();
        } else if (this.channel) {
          const remaining = [...this.active.values()].map(toWatchScriptConfig);
          await syncWatchScripts(this.channel, this.binding, this.world, remaining).catch(
            () => undefined,
          );
        }
        return {
          ok: false,
          error: `watch_start: ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      return {
        ok: true,
        watchId: record.watchId,
        selector,
        events: record.events,
        origin: record.origin,
        sameOriginOnly: record.sameOriginOnly,
        url: sanitizeWatchUrl(currentUrl, this.cut()),
        maxEvents: record.maxEvents,
        nextSeq: record.ring.nextSeq,
        activeCount: this.active.size,
      };
    });
  }

  async read(opts: {
    watchId: string;
    afterSeq?: number;
    limit?: number;
    waitMs?: number;
    includeStopped?: boolean;
    originPolicy?: OriginPolicy;
    signal?: AbortSignal;
  }): Promise<PersistentWatchReadResult> {
    let record = this.active.get(opts.watchId);
    let isActive = record !== undefined;
    if (!record && opts.includeStopped !== false) {
      record = this.stopped.get(opts.watchId);
      isActive = false;
    }
    if (!record) {
      return {
        ok: false,
        error: `watch_read: unknown watchId "${opts.watchId}". Call watch_read without watchId to list active watches.`,
      };
    }
    if (opts.originPolicy) record.originPolicy = opts.originPolicy;

    const afterSeq = opts.afterSeq ?? 0;
    const waitMs = opts.waitMs ?? 0;
    if (isActive && waitMs > 0) {
      const waitSignal = combineAbortSignals(this.deps.getCloseSignal?.(), opts.signal);
      await record.ring.waitForEvent(afterSeq, waitMs, waitSignal);
      isActive = this.active.has(opts.watchId);
    }

    const slice = record.ring.read({ afterSeq, limit: opts.limit });
    return {
      ok: true,
      watchId: record.watchId,
      active: isActive,
      ...(record.stoppedReason ? { stoppedReason: record.stoppedReason } : {}),
      selector: record.selector,
      origin: record.origin,
      sameOriginOnly: record.sameOriginOnly,
      ...slice,
    };
  }

  stop(watchId?: string, reason = "stopped"): Promise<{ stopped: string[]; activeCount: number }> {
    return this.enqueueWire(async () => {
      const stoppedIds: string[] = [];
      if (watchId !== undefined) {
        const rec = this.active.get(watchId);
        if (rec) {
          this.archiveStopped(rec, reason);
          stoppedIds.push(watchId);
        }
      } else {
        for (const rec of [...this.active.values()]) {
          this.archiveStopped(rec, reason);
          stoppedIds.push(rec.watchId);
        }
      }
      if (this.channel) {
        if (this.active.size === 0) {
          await this.teardownChannel();
        } else {
          const configs = [...this.active.values()].map(toWatchScriptConfig);
          await syncWatchScripts(this.channel, this.binding, this.world, configs).catch(
            () => undefined,
          );
        }
      }
      return { stopped: stoppedIds, activeCount: this.active.size };
    });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.enqueueWire(async () => {
      for (const rec of [...this.active.values()]) {
        this.archiveStopped(rec, "session-closed");
      }
      await this.teardownChannel();
      for (const rec of this.stopped.values()) rec.ring.close();
      this.stopped.clear();
    });
  }

  private archiveStopped(rec: ActiveWatchRecord, reason: string): void {
    this.active.delete(rec.watchId);
    rec.stoppedAt = this.now();
    rec.stoppedReason = reason;
    rec.ring.close();
    this.stopped.set(rec.watchId, rec);
    while (this.stopped.size > MAX_STOPPED_WATCHES_RETAINED) {
      const oldestKey = this.stopped.keys().next().value;
      if (oldestKey === undefined) break;
      this.stopped.delete(oldestKey);
    }
  }

  private async ensureChannel(page: Page): Promise<AttachedWatchChannel> {
    if (this.channel && this.channel.page === page) return this.channel;
    if (this.channel) await this.teardownChannel();
    const cdp = await this.openCdpSession(page);
    const ch = await openWatchChannel(cdp, page, {
      binding: this.binding,
      world: this.world,
      onBindingCalled: (channel, ev) => this.handleBindingCalled(channel, ev),
      onNavigation: (url) => this.handleNavigation(url),
      onPageClose: () => void this.stop(undefined, "page-closed"),
    });
    this.channel = ch;
    return ch;
  }

  private handleBindingCalled(
    ch: AttachedWatchChannel,
    ev: { name: string; payload: unknown; executionContextId: number },
  ): void {
    if (this.disposed || ev.name !== this.binding) return;
    if (!ch.worlds.has(ev.executionContextId)) {
      if (!ch.warnedForeign) {
        ch.warnedForeign = true;
        log.warn("persistent-watch: dropped binding call from outside isolated world");
      }
      return;
    }
    const parsed = parseWatchBindingPayload(ev.payload);
    if (!parsed) return;
    const watch = this.active.get(parsed.watchId);
    if (!watch || !watchTokenMatches(watch.token, parsed.token)) return;
    if (!watch.eventSet.has(parsed.kind)) return;

    const liveUrl = ch.page.url();
    if (!isOriginAllowed(liveUrl, watch.originPolicy) || !watchOriginMatches(watch, liveUrl)) {
      return;
    }

    const nowMs = this.now();
    if (!watch.bucket.take(nowMs)) {
      watch.ring.recordRateDrop();
      return;
    }

    const currentCut = this.cut();
    const event: Parameters<WatchRingBuffer["push"]>[0] = {
      ts: nowMs,
      kind: parsed.kind,
      selector: watch.selector,
      target: clipWatchText(parsed.target ?? "node", MAX_TARGET_CHARS, currentCut, watch.pageSlack),
      url: sanitizeWatchUrl(liveUrl, currentCut),
    };
    if (watch.includeText && parsed.text !== undefined && watch.maxTextChars > 0) {
      event.text = clipWatchText(parsed.text, watch.maxTextChars, currentCut, watch.pageSlack);
    }
    if (parsed.kind === "attribute" && parsed.attrName !== undefined) {
      event.attrName = capWatchField(parsed.attrName, MAX_ATTR_NAME_CHARS, currentCut);
      if (parsed.attrValue !== undefined) {
        event.attrValue = clipWatchText(
          parsed.attrValue,
          MAX_ATTR_VALUE_CHARS,
          currentCut,
          watch.pageSlack,
        );
      }
    }
    if (parsed.matchCount !== undefined) event.matchCount = parsed.matchCount;
    watch.ring.push(event);
  }

  private handleNavigation(url: string): void {
    if (this.disposed) return;
    const nowMs = this.now();
    const currentCut = this.cut();
    for (const watch of this.active.values()) {
      if (watch.lastNavUrl === url) continue;
      watch.lastNavUrl = url;
      if (!watch.eventSet.has("navigated")) continue;
      if (!watch.bucket.take(nowMs)) {
        watch.ring.recordRateDrop();
        continue;
      }
      const allowed = isOriginAllowed(url, watch.originPolicy);
      watch.ring.push({
        ts: nowMs,
        kind: "navigated",
        selector: watch.selector,
        target: allowed ? "document" : "origin-blocked",
        url: allowed ? sanitizeWatchUrl(url, currentCut) : "[blocked-origin]",
      });
    }
  }

  private async teardownChannel(): Promise<void> {
    const ch = this.channel;
    this.channel = null;
    if (!ch) return;
    await teardownWatchChannel(ch, this.binding);
  }
}
