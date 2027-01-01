// Isolated-world script generator for persistent DOM watches.
//
// Runs ONLY inside browxai's dedicated CDP isolated world (never the page's
// main JS world) and ONLY in the top-level frame (`window === window.top`).
// Isolated worlds share the live DOM tree (so MutationObserver sees every real
// mutation, including SPA updates) while keeping JS globals, bindings, and
// per-watch tokens completely unreachable from page scripts.
//
// Re-installing the generated script is idempotent: `globalThis.__browxPersistentWatchState`
// diffs active watch IDs so adding a second watch leaves the first watch's
// MutationObserver running uninterrupted.

import { pageReadLength } from "../util/frame-cap.js";
import type { PersistentWatchEventKind } from "../page/persistent-watch-ring.js";

export interface WatchScriptConfig {
  watchId: string;
  token: string;
  selector: string;
  events: readonly PersistentWatchEventKind[];
  subtree: boolean;
  childList: boolean;
  attributes: boolean;
  characterData: boolean;
  attributeFilter?: readonly string[];
  sameOriginOnly: boolean;
  origin: string | null;
  includeText: boolean;
  maxTextChars: number;
  pageSlack: number;
  debounceMs: number;
  rateLimitPerSec: number;
  maxMatchesPerEvent: number;
  maxAttrValueChars: number;
}

/** Build the self-contained ES script that reconciles all active persistent
 *  watches inside the isolated world and pushes coalesced events to `binding`. */
export function buildPersistentWatchScript(
  binding: string,
  configs: readonly WatchScriptConfig[],
): string {
  const serializedConfigs = configs.map((c) => ({
    ...c,
    targetReadLen: pageReadLength(160, c.pageSlack),
    textReadLen: c.includeText ? pageReadLength(c.maxTextChars, c.pageSlack) : 0,
    attrReadLen: pageReadLength(c.maxAttrValueChars, c.pageSlack),
    // Page-side DoS ceiling is 2x the server's authoritative rate limit so
    // over-limit bursts reach the server and increment `rateDropped` accurately,
    // while runaway page loops are still shed inside the renderer.
    pageRateLimitPerSec: c.rateLimitPerSec * 2,
    pageBurst: Math.max(20, c.rateLimitPerSec * 2),
  }));
  // Escape `<` so embedded JSON can never close a `<script>` context if inspected.
  const cfgJson = JSON.stringify(serializedConfigs).replace(/</g, "\\u003c");
  const bindingJson = JSON.stringify(binding).replace(/</g, "\\u003c");

  return `(() => {
  try { if (window !== window.top) return; } catch { return; }
  const BINDING = ${bindingJson};
  const CONFIGS = ${cfgJson};
  const KEY = "__browxPersistentWatchState";
  const state = globalThis[KEY] || (globalThis[KEY] = { active: new Map(), pending: new Map() });

  function originAllowed(cfg) {
    if (!cfg.sameOriginOnly) return true;
    try {
      if (cfg.origin !== null) return location.origin === cfg.origin;
      return location.origin === "null";
    } catch {
      return false;
    }
  }

  function describeEl(el, readLen) {
    if (!el || el.nodeType !== 1) return "node";
    const tag = (el.tagName || "el").toLowerCase();
    const id = typeof el.id === "string" && el.id ? "#" + el.id : "";
    let cls = "";
    if (typeof el.className === "string" && el.className.trim()) {
      const parts = el.className.trim().split(/\\s+/);
      const firstTwo = parts.length > 1 ? parts[0] + "." + parts[1] : parts[0];
      if (firstTwo) cls = "." + firstTwo;
    }
    const out = tag + id + cls;
    return out.length > readLen ? out.slice(0, readLen) : out;
  }

  function readText(el, readLen) {
    if (readLen <= 0 || !el) return undefined;
    const raw = typeof el.textContent === "string" ? el.textContent.trim() : "";
    if (!raw) return undefined;
    return raw.length > readLen ? raw.slice(0, readLen) : raw;
  }

  function readAttr(el, name, readLen) {
    if (!el || el.nodeType !== 1 || typeof el.getAttribute !== "function") return undefined;
    const raw = el.getAttribute(name);
    if (typeof raw !== "string") return undefined;
    return raw.length > readLen ? raw.slice(0, readLen) : raw;
  }

  function matchesNode(node, selector) {
    if (!node || node.nodeType !== 1) return null;
    try {
      if (node.matches && node.matches(selector)) return node;
    } catch {
      return null;
    }
    return null;
  }

  function collectMatches(node, selector, cap) {
    const hits = [];
    let total = 0;
    if (!node || node.nodeType !== 1 || cap <= 0) return { hits, total };
    if (matchesNode(node, selector)) {
      total++;
      hits.push(node);
    }
    if (typeof node.querySelectorAll === "function") {
      try {
        const list = node.querySelectorAll(selector);
        total += list.length;
        for (let i = 0; i < list.length && hits.length < cap; i++) {
          hits.push(list[i]);
        }
      } catch {
        // invalid selector or detached node
      }
    }
    return { hits, total };
  }

  function stopOne(id) {
    const pending = state.pending.get(id);
    if (pending) {
      pending.stopped = true;
      state.pending.delete(id);
    }
    const entry = state.active.get(id);
    if (!entry) return;
    entry.stopped = true;
    state.active.delete(id);
    try { entry.observer.disconnect(); } catch {}
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.queue.length = 0;
    entry.overflowCount = 0;
  }

  function startOne(cfg) {
    if (!originAllowed(cfg)) return;
    const send = globalThis[BINDING];
    if (typeof send !== "function") return;
    const eventSet = new Set(cfg.events);
    const wantAdded = eventSet.has("added");
    const wantRemoved = eventSet.has("removed");
    const wantText = eventSet.has("text");
    const wantAttr = eventSet.has("attribute");
    if (!wantAdded && !wantRemoved && !wantText && !wantAttr) return;

    const entry = {
      observer: null,
      timer: null,
      queue: [],
      overflowCount: 0,
      overflowKind: "added",
      stopped: false,
      tokens: cfg.pageBurst,
      lastRefill: Date.now(),
    };

    function takeToken() {
      const now = Date.now();
      const elapsed = Math.max(0, now - entry.lastRefill);
      entry.lastRefill = now;
      entry.tokens = Math.min(cfg.pageBurst, entry.tokens + (elapsed / 1000) * cfg.pageRateLimitPerSec);
      if (entry.tokens < 1) return false;
      entry.tokens -= 1;
      return true;
    }

    function emit(payload) {
      if (entry.stopped) return;
      if (!originAllowed(cfg)) {
        stopOne(cfg.watchId);
        return;
      }
      if (!takeToken()) return;
      try {
        const fn = globalThis[BINDING];
        if (typeof fn === "function") {
          fn(JSON.stringify({ watchId: cfg.watchId, token: cfg.token, ...payload }));
        }
      } catch {
        // binding detached or payload refused
      }
    }

    function recordOverflow(kind, extraCount) {
      if (extraCount <= 0) return;
      entry.overflowKind = kind;
      entry.overflowCount += extraCount;
      if (cfg.debounceMs <= 0 && entry.timer === null) {
        flush();
      } else if (entry.timer === null) {
        entry.timer = setTimeout(flush, cfg.debounceMs);
      }
    }

    function flush() {
      entry.timer = null;
      if (entry.stopped) return;
      if (entry.queue.length === 0 && entry.overflowCount === 0) return;
      const batch = entry.queue.splice(0, cfg.maxMatchesPerEvent);
      const excessQueued = entry.queue.length;
      const totalOverflow = entry.overflowCount + excessQueued;
      const overflowKind = entry.overflowKind;
      entry.queue.length = 0;
      entry.overflowCount = 0;
      for (let i = 0; i < batch.length; i++) emit(batch[i]);
      if (totalOverflow > 0) {
        emit({ kind: overflowKind, target: "batch", matchCount: totalOverflow });
      }
    }

    function enqueue(ev) {
      if (entry.stopped) return;
      if (entry.queue.length < cfg.maxMatchesPerEvent) {
        entry.queue.push(ev);
      } else {
        entry.overflowKind = ev.kind;
        entry.overflowCount += 1;
      }
      if (cfg.debounceMs <= 0) {
        flush();
      } else if (entry.timer === null) {
        entry.timer = setTimeout(flush, cfg.debounceMs);
      }
    }

    function enqueueTextFor(targetNode, seenText) {
      if (!targetNode || targetNode.nodeType !== 1 || seenText.size >= cfg.maxMatchesPerEvent) return;
      let host = null;
      try { host = targetNode.closest ? targetNode.closest(cfg.selector) : null; } catch {}
      if (!host || seenText.has(host)) return;
      seenText.add(host);
      const ev = { kind: "text", target: describeEl(host, cfg.targetReadLen) };
      if (cfg.includeText) {
        const txt = readText(host, cfg.textReadLen);
        if (txt !== undefined) ev.text = txt;
      }
      enqueue(ev);
    }

    function processChildListNodes(nodes, kind, seen, cap) {
      let emittedCount = 0;
      let excessCount = 0;
      for (let j = 0; j < nodes.length; j++) {
        const n = nodes[j];
        if (n.nodeType !== 1) continue;
        const { hits, total } = collectMatches(n, cfg.selector, cap);
        if (total > hits.length) excessCount += total - hits.length;
        for (let k = 0; k < hits.length; k++) {
          const el = hits[k];
          if (seen.has(el)) continue;
          seen.add(el);
          if (seen.size <= cap) {
            emittedCount++;
            const ev = { kind, target: describeEl(el, cfg.targetReadLen) };
            if (cfg.includeText) {
              const txt = readText(el, cfg.textReadLen);
              if (txt !== undefined) ev.text = txt;
            }
            enqueue(ev);
          } else {
            excessCount++;
          }
        }
      }
      if (excessCount > 0) recordOverflow(kind, excessCount);
      return emittedCount;
    }

    const observer = new MutationObserver((records) => {
      if (entry.stopped) return;
      if (!originAllowed(cfg)) {
        stopOne(cfg.watchId);
        return;
      }
      const seenAdded = new Set();
      const seenRemoved = new Set();
      const seenText = new Set();
      const seenAttr = new Map();
      let attrCount = 0;
      let attrOverflow = 0;

      for (let i = 0; i < records.length; i++) {
        const r = records[i];
        if (r.type === "childList") {
          const addedNodes = r.addedNodes || [];
          const removedNodes = r.removedNodes || [];
          if (wantAdded && addedNodes.length > 0) {
            processChildListNodes(addedNodes, "added", seenAdded, cfg.maxMatchesPerEvent);
          }
          if (wantRemoved && removedNodes.length > 0) {
            processChildListNodes(removedNodes, "removed", seenRemoved, cfg.maxMatchesPerEvent);
          }
          if (wantText && (addedNodes.length > 0 || removedNodes.length > 0)) {
            enqueueTextFor(r.target, seenText);
          }
        } else if (r.type === "characterData" && wantText) {
          const parent = r.target && r.target.parentElement;
          enqueueTextFor(parent, seenText);
        } else if (r.type === "attributes" && wantAttr) {
          const el = r.target;
          if (!matchesNode(el, cfg.selector)) continue;
          const attrName = typeof r.attributeName === "string" ? r.attributeName : "";
          const prev = seenAttr.get(el);
          if (prev && prev.has(attrName)) continue;
          const set = prev || new Set();
          set.add(attrName);
          seenAttr.set(el, set);
          if (attrCount < cfg.maxMatchesPerEvent) {
            attrCount++;
            const ev = {
              kind: "attribute",
              target: describeEl(el, cfg.targetReadLen),
              attrName,
            };
            const attrValue = readAttr(el, attrName, cfg.attrReadLen);
            if (attrValue !== undefined) ev.attrValue = attrValue;
            enqueue(ev);
          } else {
            attrOverflow++;
          }
        }
      }
      if (attrOverflow > 0) recordOverflow("attribute", attrOverflow);
    });

    entry.observer = observer;
    const obsOpts = { subtree: cfg.subtree };
    if (cfg.childList) obsOpts.childList = true;
    if (cfg.characterData) obsOpts.characterData = true;
    if (cfg.attributes) {
      obsOpts.attributes = true;
      if (Array.isArray(cfg.attributeFilter) && cfg.attributeFilter.length > 0) {
        obsOpts.attributeFilter = cfg.attributeFilter;
      }
    }

    const root = document.documentElement || document;
    try {
      observer.observe(root, obsOpts);
      state.active.set(cfg.watchId, entry);
    } catch {
      state.pending.set(cfg.watchId, entry);
      document.addEventListener(
        "DOMContentLoaded",
        () => {
          state.pending.delete(cfg.watchId);
          if (entry.stopped || state.active.has(cfg.watchId) || !originAllowed(cfg)) return;
          try {
            const readyRoot = document.documentElement || document;
            observer.observe(readyRoot, obsOpts);
            state.active.set(cfg.watchId, entry);
          } catch {}
        },
        { once: true },
      );
    }
  }

  const keep = new Set();
  for (let i = 0; i < CONFIGS.length; i++) keep.add(CONFIGS[i].watchId);
  for (const id of [...state.pending.keys()]) {
    if (!keep.has(id)) stopOne(id);
  }
  for (const id of [...state.active.keys()]) {
    if (!keep.has(id)) stopOne(id);
  }
  for (let i = 0; i < CONFIGS.length; i++) {
    const cfg = CONFIGS[i];
    if (!state.active.has(cfg.watchId) && !state.pending.has(cfg.watchId)) {
      startOne(cfg);
    }
  }
})();`;
}

/** Minimal teardown script evaluated in the isolated world before detaching CDP. */
export const PERSISTENT_WATCH_TEARDOWN_SCRIPT = `(() => {
  const KEY = "__browxPersistentWatchState";
  const state = globalThis[KEY];
  if (!state) return;
  if (state.pending) {
    for (const entry of state.pending.values()) entry.stopped = true;
    state.pending.clear();
  }
  if (state.active) {
    for (const entry of state.active.values()) {
      entry.stopped = true;
      try { entry.observer.disconnect(); } catch {}
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      entry.queue.length = 0;
      entry.overflowCount = 0;
    }
    state.active.clear();
  }
})();`;
