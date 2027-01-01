import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { runInNewContext } from "node:vm";
import type { BrowserContext, Page } from "playwright-core";
import { TEARDOWN_PAGE_CALL_MS } from "../util/deadline.js";
import {
  DOM_EVENT_TYPE,
  DOM_PAYLOAD_VERSION,
  attachDomCapture,
  eventTimestamp,
  rrwebBundleSource,
  toReplayEvent,
  stripMetaHref,
} from "./dom-capture.js";

type Binding = (source: { page?: Page }, payload: string) => unknown;

interface FakePageHandle {
  page: Page;
  bindings: Map<string, Binding>;
  initScripts: string[];
  evaluated: string[];
  emitPopup(popup: Page): void;
}

interface FakeContext {
  context: BrowserContext;
  bindings: Map<string, Binding>;
  initScripts: string[];
  exposeCalls: number;
}

function fakePage(url = "https://fixture.test/"): Page {
  return fakePageHandle(url).page;
}

function fakePageHandle(url = "https://fixture.test/"): FakePageHandle {
  const emitter = new EventEmitter();
  const bindings = new Map<string, Binding>();
  const initScripts: string[] = [];
  const evaluated: string[] = [];
  const page = {
    evaluate: async (script: string) => {
      evaluated.push(script);
      return true;
    },
    exposeBinding: async (name: string, fn: Binding) => {
      bindings.set(name, fn);
    },
    addInitScript: async (script: { content: string }) => {
      initScripts.push(script.content);
    },
    on: (ev: string, fn: (...a: unknown[]) => void) => emitter.on(ev, fn),
    off: (ev: string, fn: (...a: unknown[]) => void) => emitter.off(ev, fn),
    once: (ev: string, fn: (...a: unknown[]) => void) => emitter.once(ev, fn),
    isClosed: () => false,
    url: () => url,
  } as unknown as Page;
  return {
    page,
    bindings,
    initScripts,
    evaluated,
    emitPopup(popup: Page) {
      emitter.emit("popup", popup);
    },
  };
}

function fakeContext(pages: Page[] = [], exposeThrows = false): FakeContext {
  const bindings = new Map<string, Binding>();
  const initScripts: string[] = [];
  const state = { exposeCalls: 0 };
  const livePages = [...pages];
  const context = {
    exposeBinding: async (name: string, fn: Binding) => {
      state.exposeCalls += 1;
      if (exposeThrows) throw new Error(`Function "${name}" has been already registered`);
      bindings.set(name, fn);
    },
    addInitScript: async (script: { content: string }) => {
      initScripts.push(script.content);
    },
    pages: () => livePages,
  } as unknown as BrowserContext;
  return {
    context,
    bindings,
    initScripts,
    get exposeCalls() {
      return state.exposeCalls;
    },
  };
}

// ---- envelope wrapping ---------------------------------------------------

describe("toReplayEvent — the browxai envelope around an rrweb event", () => {
  it("carries the rrweb event verbatim under a dom/rrweb envelope", () => {
    const rrwebEvent = { type: 2, data: { node: { id: 1 } }, timestamp: 1_700_000_000_000 };
    const ev = toReplayEvent(rrwebEvent, { t: 1432, multiTarget: false });

    expect(ev.type).toBe(DOM_EVENT_TYPE);
    expect(ev.type).toBe("dom/rrweb");
    expect(ev.v).toBe(DOM_PAYLOAD_VERSION);
    expect(ev.t).toBe(1432);
    // Identity, not a structural copy: nothing is reshaped on the way through.
    expect(ev.payload).toBe(rrwebEvent);
  });

  it("rounds and floors t at zero so a page clock ahead of the origin cannot go negative", () => {
    expect(toReplayEvent({}, { t: 12.6, multiTarget: false }).t).toBe(13);
    expect(toReplayEvent({}, { t: -50, multiTarget: false }).t).toBe(0);
  });
});

// ---- the targetId rule ---------------------------------------------------

describe("toReplayEvent — targetId is written only on a multi-target session", () => {
  it.each<[string, string | undefined, boolean]>([
    ["writes targetId when the session holds more than one target", "T1", true],
    ["omits the key when multi-target but no id could be resolved", undefined, false],
  ])("%s", (_label, targetId, written) => {
    const ev = toReplayEvent({}, { t: 1, targetId, multiTarget: true });
    expect("targetId" in ev).toBe(written);
    if (written) expect(ev.targetId).toBe(targetId);
  });
});

// ---- the clock -----------------------------------------------------------

describe("eventTimestamp", () => {
  it.each<[string, unknown, number, number]>([
    [
      "prefers the rrweb event's own timestamp, relative to clockOrigin",
      { timestamp: 1_000_500 },
      9_999_999,
      500,
    ],
    ["falls back to arrival time when rrweb carried no timestamp", {}, 1_000_250, 250],
    ["falls back to arrival time when the event is null", null, 1_000_250, 250],
  ])("%s", (_label, rrwebEvent, arrival, expected) => {
    expect(eventTimestamp(rrwebEvent, 1_000_000, arrival)).toBe(expected);
  });
});

// ---- injection wiring ----------------------------------------------------

describe("attachDomCapture — injection", () => {
  it.each<[string, string[] | undefined, string[]]>([
    [
      "registers the emit binding and an init script carrying the rrweb bundle",
      undefined,
      ["rr.record("],
    ],
    [
      "masks input[type=password], OTP, and payment card autocomplete fields by default and appends configured selectors",
      [".pii", "#ssn"],
      [
        '"always":"input[type=password],[data-rr-is-password],input[autocomplete*=',
        'input[autocomplete=\\"one-time-code\\" i]',
        'input[autocomplete^=\\"cc-\\" i]',
        '"extra":".pii,#ssn"',
        '"password"',
      ],
    ],
  ])("%s", async (_label, maskSelectors, expected) => {
    const f = fakeContext();
    await attachDomCapture(f.context, {
      clockOrigin: 0,
      onEvent: () => undefined,
      ...(maskSelectors ? { maskSelectors } : {}),
    });

    expect(f.bindings.has("__browx_rrweb_emit")).toBe(true);
    expect(f.initScripts).toHaveLength(1);
    const script = f.initScripts[0]!;
    expect(script).toContain(rrwebBundleSource());
    for (const part of expected) expect(script).toContain(part);
  });

  it("survives a binding that is already registered by another attach", async () => {
    const f = fakeContext([], true);
    const handle = await attachDomCapture(f.context, { clockOrigin: 0, onEvent: () => undefined });
    // Injection still happens; the stream is simply empty until the owner
    // releases the binding. No throw reaches the caller.
    expect(f.initScripts).toHaveLength(1);
    expect(handle.eventCount).toBe(0);
  });

  it("re-points the sink on re-attach instead of re-registering the binding", async () => {
    const f = fakeContext();
    const first: unknown[] = [];
    const second: unknown[] = [];
    await attachDomCapture(f.context, { clockOrigin: 0, onEvent: (e) => first.push(e) });
    await attachDomCapture(f.context, { clockOrigin: 0, onEvent: (e) => second.push(e) });

    expect(f.exposeCalls).toBe(1);
    expect(f.initScripts).toHaveLength(1);

    f.bindings.get("__browx_rrweb_emit")!({}, JSON.stringify({ type: 3, timestamp: 5 }));
    expect(first).toHaveLength(0);
    expect(second).toHaveLength(1);
  });
});

describe("attachDomCapture — the emitted stream", () => {
  it("wraps each rrweb event the binding delivers", async () => {
    const f = fakeContext();
    const out: Array<{ t: number; type: string; payload: unknown }> = [];
    await attachDomCapture(f.context, {
      clockOrigin: 1_000_000,
      onEvent: (e) => out.push(e),
    });

    const emit = f.bindings.get("__browx_rrweb_emit")!;
    emit({}, JSON.stringify({ type: 2, timestamp: 1_000_100, data: { href: "/a" } }));
    emit({}, JSON.stringify({ type: 3, timestamp: 1_000_400, data: { source: 0 } }));

    expect(out.map((e) => e.type)).toEqual(["dom/rrweb", "dom/rrweb"]);
    expect(out.map((e) => e.t)).toEqual([100, 400]);
    expect(out[0]!.payload).toEqual({ type: 2, timestamp: 1_000_100, data: { href: "/a" } });
  });

  it("drops an unparseable payload without emitting or throwing", async () => {
    const f = fakeContext();
    const out: unknown[] = [];
    const handle = await attachDomCapture(f.context, {
      clockOrigin: 0,
      onEvent: (e) => out.push(e),
    });

    f.bindings.get("__browx_rrweb_emit")!({}, "{not json");
    expect(out).toHaveLength(0);
    expect(handle.eventCount).toBe(0);
  });

  it("stops emitting after detach", async () => {
    const f = fakeContext([fakePage()]);
    const out: unknown[] = [];
    const handle = await attachDomCapture(f.context, {
      clockOrigin: 0,
      onEvent: (e) => out.push(e),
    });
    await handle.detach();

    f.bindings.get("__browx_rrweb_emit")!({}, JSON.stringify({ type: 3, timestamp: 0 }));
    expect(out).toHaveLength(0);
  });

  it("bounds stopRecorders on a stuck page while still stopping healthy siblings", async () => {
    vi.useFakeTimers();
    try {
      let rejectLate!: (err: Error) => void;
      let stuckCalls = 0;
      const stuckEval = vi.fn(() => {
        stuckCalls += 1;
        // First call is installInitScript; second call is stopRecorders hanging.
        if (stuckCalls === 1) return Promise.resolve(undefined);
        return new Promise<void>((_res, rej) => (rejectLate = rej));
      });
      const healthyEval = vi.fn(async () => undefined);
      const stuckPage = {
        evaluate: stuckEval,
        isClosed: () => false,
        url: () => "https://a.test/",
      } as unknown as Page;
      const healthyPage = {
        evaluate: healthyEval,
        isClosed: () => false,
        url: () => "https://b.test/",
      } as unknown as Page;
      const f = fakeContext([stuckPage, healthyPage]);
      const handle = await attachDomCapture(f.context, {
        clockOrigin: 0,
        onEvent: () => undefined,
      });
      healthyEval.mockClear();

      let finished = false;
      const detaching = handle.detach().then(() => {
        finished = true;
      });
      await vi.advanceTimersByTimeAsync(TEARDOWN_PAGE_CALL_MS - 1);
      expect(finished).toBe(false);
      // Healthy sibling stopped concurrently without waiting behind the stuck page.
      expect(healthyEval).toHaveBeenCalledOnce();
      expect(stuckCalls).toBe(2);

      await vi.advanceTimersByTimeAsync(1);
      await detaching;
      expect(finished).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      // A late rejection after the deadline must stay handled.
      rejectLate(new Error("page crashed later"));
      await Promise.resolve();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("attachDomCapture — targetId against a live context", () => {
  it("omits targetId while the context holds one page and writes it once a second opens", async () => {
    const a = fakePage();
    const b = fakePage();
    const pages: Page[] = [a];
    const f = fakeContext(pages);
    const out: Array<{ targetId?: string }> = [];
    await attachDomCapture(f.context, {
      clockOrigin: 0,
      onEvent: (e) => out.push(e),
      targetIdFor: (p) => (p === a ? "T-A" : "T-B"),
      targetCount: () => pages.length,
    });

    const emit = f.bindings.get("__browx_rrweb_emit")!;
    emit({ page: a }, JSON.stringify({ type: 3, timestamp: 0 }));
    expect("targetId" in out[0]!).toBe(false);

    pages.push(b);
    emit({ page: a }, JSON.stringify({ type: 3, timestamp: 0 }));
    emit({ page: b }, JSON.stringify({ type: 3, timestamp: 0 }));
    expect(out[1]!.targetId).toBe("T-A");
    expect(out[2]!.targetId).toBe("T-B");
  });

  it("mints a stable synthetic id per page when the session layer supplies none", async () => {
    const a = fakePage();
    const b = fakePage();
    const f = fakeContext([a, b]);
    const out: Array<{ targetId?: string }> = [];
    await attachDomCapture(f.context, {
      clockOrigin: 0,
      onEvent: (e) => out.push(e),
    });

    const emit = f.bindings.get("__browx_rrweb_emit")!;
    emit({ page: a }, JSON.stringify({ type: 3, timestamp: 0 }));
    emit({ page: b }, JSON.stringify({ type: 3, timestamp: 0 }));
    emit({ page: a }, JSON.stringify({ type: 3, timestamp: 0 }));

    expect(out[0]!.targetId).toBeTruthy();
    expect(out[1]!.targetId).not.toBe(out[0]!.targetId);
    expect(out[2]!.targetId).toBe(out[0]!.targetId);
  });
});

describe("stripMetaHref", () => {
  it("records the page address without query, fragment and userinfo", () => {
    const meta = { type: 4, data: { href: "https://u:p@app.test/cb?token=t#f", width: 8 } }; // trufflehog:ignore
    expect(stripMetaHref(meta)).toEqual({
      type: 4,
      data: { href: "https://app.test/cb?…#…", width: 8 },
    });
  });

  it("leaves every other event as it is", () => {
    const other = { type: 3, data: { href: "https://app.test/?q=1" } };
    expect(stripMetaHref(other)).toBe(other);
    expect(stripMetaHref(null)).toBeNull();
  });
});

describe("about:blank suppression", () => {
  // Capture attaches to the CONTEXT, so a page that has not navigated records a
  // meta + full snapshot. rrweb replays from the last snapshot at or before the
  // playhead, so without this every replay opens on a blank frame.
  const snapshot = JSON.stringify({ type: 2, timestamp: 1_000_100, data: {} });

  it("drops events from a page that has not navigated", async () => {
    const f = fakeContext();
    const out: unknown[] = [];
    await attachDomCapture(f.context, { clockOrigin: 1_000_000, onEvent: (e) => out.push(e) });
    const emit = f.bindings.get("__browx_rrweb_emit")!;

    emit({ page: fakePage("about:blank") }, snapshot);
    emit({ page: fakePage("") }, snapshot);

    expect(out).toHaveLength(0);
  });
});

describe("attachDomCapture: attached-mode page isolation", () => {
  it("scopes binding, init scripts and evaluation strictly to scopePage and never touches sibling tabs or context", async () => {
    const tabA = fakePageHandle("https://app.test/");
    const tabB = fakePageHandle("https://sibling.example/");
    const f = fakeContext([tabA.page, tabB.page]);
    const out: Array<{ payload: unknown }> = [];

    const handle = await attachDomCapture(f.context, {
      clockOrigin: 0,
      scopePage: tabA.page,
      onEvent: (e) => out.push(e),
    });

    // Context-level hooks must NEVER run in attached mode.
    expect(f.exposeCalls).toBe(0);
    expect(f.initScripts).toHaveLength(0);
    // Sibling tab B must be completely untouched.
    expect(tabB.bindings.size).toBe(0);
    expect(tabB.initScripts).toHaveLength(0);
    expect(tabB.evaluated).toHaveLength(0);
    // Owned tab A is wired.
    expect(tabA.bindings.has("__browx_rrweb_emit")).toBe(true);
    expect(tabA.initScripts).toHaveLength(1);
    expect(tabA.evaluated).toHaveLength(1);

    // Events from tab A land; events claiming tab B are dropped.
    const emitA = tabA.bindings.get("__browx_rrweb_emit")!;
    emitA(
      { page: tabB.page },
      JSON.stringify({ type: 3, data: { marker: "SIBLING" }, timestamp: 1 }),
    );
    emitA({ page: tabA.page }, JSON.stringify({ type: 3, data: { marker: "APP" }, timestamp: 2 }));

    expect(out).toHaveLength(1);
    expect(out[0]!.payload).toEqual({ type: 3, data: { marker: "APP" }, timestamp: 2 });

    await handle.detach();
    // Detach only stops tab A, never tab B.
    expect(tabB.evaluated).toHaveLength(0);
    expect(tabA.evaluated).toHaveLength(2);
  });

  it("keeps two attached sessions recording in the same context isolated from each other", async () => {
    const tabA = fakePageHandle("https://a.test/");
    const tabB = fakePageHandle("https://b.test/");
    const f = fakeContext([tabA.page, tabB.page]);
    const outA: unknown[] = [];
    const outB: unknown[] = [];

    const handleA = await attachDomCapture(f.context, {
      clockOrigin: 0,
      scopePage: tabA.page,
      onEvent: (e) => outA.push(e.payload),
    });
    const handleB = await attachDomCapture(f.context, {
      clockOrigin: 0,
      scopePage: tabB.page,
      onEvent: (e) => outB.push(e.payload),
    });

    tabA.bindings.get("__browx_rrweb_emit")!({ page: tabA.page }, JSON.stringify({ id: "A1" }));
    tabB.bindings.get("__browx_rrweb_emit")!({ page: tabB.page }, JSON.stringify({ id: "B1" }));
    expect(outA).toEqual([{ id: "A1" }]);
    expect(outB).toEqual([{ id: "B1" }]);

    // Detaching B must not stop A.
    await handleB.detach();
    tabA.bindings.get("__browx_rrweb_emit")!({ page: tabA.page }, JSON.stringify({ id: "A2" }));
    tabB.bindings.get("__browx_rrweb_emit")!({ page: tabB.page }, JSON.stringify({ id: "B2" }));
    expect(outA).toEqual([{ id: "A1" }, { id: "A2" }]);
    expect(outB).toEqual([{ id: "B1" }]);
    await handleA.detach();
  });

  it("captures popups and nested popups opened by scopePage without touching unrelated tabs", async () => {
    const tabA = fakePageHandle("https://app.test/");
    const popup = fakePageHandle("https://app.test/popup");
    const nestedPopup = fakePageHandle("https://app.test/popup-child");
    const tabB = fakePageHandle("https://mail.test/");
    const f = fakeContext([tabA.page, tabB.page]);
    const out: unknown[] = [];

    const handle = await attachDomCapture(f.context, {
      clockOrigin: 0,
      scopePage: tabA.page,
      onEvent: (e) => out.push(e.payload),
    });
    tabA.emitPopup(popup.page);
    await Promise.resolve();
    await Promise.resolve();

    popup.emitPopup(nestedPopup.page);
    await Promise.resolve();
    await Promise.resolve();

    expect(popup.bindings.has("__browx_rrweb_emit")).toBe(true);
    expect(nestedPopup.bindings.has("__browx_rrweb_emit")).toBe(true);
    expect(tabB.bindings.size).toBe(0);
    popup.bindings.get("__browx_rrweb_emit")!({ page: popup.page }, JSON.stringify({ id: "P1" }));
    nestedPopup.bindings.get("__browx_rrweb_emit")!(
      { page: nestedPopup.page },
      JSON.stringify({ id: "P2" }),
    );
    expect(out).toEqual([{ id: "P1" }, { id: "P2" }]);
    await handle.detach();
    expect(nestedPopup.evaluated).toHaveLength(2);
  });

  it("does not stop a newer sink's recorder when an older handle on the same page detaches", async () => {
    const tabA = fakePageHandle("https://app.test/");
    const f = fakeContext([tabA.page]);
    const out1: unknown[] = [];
    const out2: unknown[] = [];

    const h1 = await attachDomCapture(f.context, {
      clockOrigin: 0,
      scopePage: tabA.page,
      onEvent: (e) => out1.push(e.payload),
    });
    const h2 = await attachDomCapture(f.context, {
      clockOrigin: 0,
      scopePage: tabA.page,
      onEvent: (e) => out2.push(e.payload),
    });
    const evalsBeforeOldDetach = tabA.evaluated.length;
    const initScriptsBeforeOldDetach = tabA.initScripts.length;

    await h1.detach();

    // h1 no longer owns tabA's attachment, so detaching h1 must not append a
    // stop init script or evaluate a stopper against h2's live recorder.
    expect(tabA.evaluated).toHaveLength(evalsBeforeOldDetach);
    expect(tabA.initScripts).toHaveLength(initScriptsBeforeOldDetach);
    tabA.bindings.get("__browx_rrweb_emit")!({ page: tabA.page }, JSON.stringify({ id: "H2" }));
    expect(out1).toEqual([]);
    expect(out2).toEqual([{ id: "H2" }]);

    await h2.detach();
    expect(tabA.evaluated).toHaveLength(evalsBeforeOldDetach + 1);
  });
});

describe("attachDomCapture: re-recording maskSelectors and post-detach stop", () => {
  it("starts synchronously at document_start and synchronously stops/restarts via configUpdateScript", async () => {
    const pageA = fakePageHandle("https://app.test/");
    const f = fakeContext([pageA.page]);

    const h1 = await attachDomCapture(f.context, {
      clockOrigin: 0,
      onEvent: () => undefined,
      maskSelectors: [".old"],
    });
    await h1.detach();

    // Detach appends an active=false patch so future navigations do not keep rrweb running.
    expect(f.initScripts.at(-1)).toContain("cfg.active = false");

    const h2 = await attachDomCapture(f.context, {
      clockOrigin: 0,
      onEvent: () => undefined,
      maskSelectors: [".secret"],
    });

    // Re-attach pushes a config update init script AND restarts rrweb on the open page.
    expect(f.initScripts.at(-1)).toContain("cfg.active = true");
    expect(f.initScripts.at(-1)).toContain('cfg.extra = ".secret"');
    expect(pageA.evaluated.at(-1)).toContain('cfg.extra = ".secret"');

    // Strip the real rrweb UMD bundle prefix so we test our starter/patch scripts against a fake rrweb.
    const stripBundle = (s: string) => {
      const idx = s.indexOf('var C = {"binding"');
      return idx >= 0 ? `(function () {\n  ${s.slice(idx)}` : s;
    };

    interface RecorderInstance {
      maskTextSelector: string | null;
      stopped: boolean;
      emit: (e: unknown) => void;
    }

    // Evaluate EACH init script synchronously in its own VM invocation,
    // matching Chromium's Page.addScriptToEvaluateOnNewDocument at document_start.
    const simulateNavigation = (scripts: string[], readyState: string) => {
      const instances: RecorderInstance[] = [];
      const emitted: string[] = [];
      const fakeGlobal: Record<string, unknown> = {
        __browx_rrweb_emit: (line: string) => emitted.push(line),
        rrweb: {
          record: (opts: { maskTextSelector: string | null; emit: (e: unknown) => void }) => {
            const inst: RecorderInstance = {
              maskTextSelector: opts.maskTextSelector,
              stopped: false,
              emit: opts.emit,
            };
            instances.push(inst);
            return () => {
              inst.stopped = true;
            };
          },
        },
      };
      for (const script of scripts) {
        runInNewContext(stripBundle(script), {
          globalThis: fakeGlobal,
          document: { readyState },
          JSON,
          setTimeout,
        });
      }
      return { instances, emitted, fakeGlobal };
    };

    // 1. Fresh single starterScript at document_start (readyState === "loading")
    //    must start synchronously BEFORE the page's first inline script runs.
    const freshStart = simulateNavigation([f.initScripts[0]!], "loading");
    expect(freshStart.fakeGlobal.__browx_rrweb_installed).toBe(true);
    expect(freshStart.instances.map((i) => i.maskTextSelector)).toEqual([".old"]);
    expect(freshStart.instances[0]!.stopped).toBe(false);

    // 2. Full init script chain while h2 is active at document_start:
    //    configUpdateScript synchronously stops ".old", invalidates its emit
    //    via cfg.gen, and restarts with ".secret" before any page script runs.
    for (const readyState of ["loading", "complete"]) {
      const activeNav = simulateNavigation(f.initScripts, readyState);
      expect(activeNav.fakeGlobal.__browx_rrweb_installed).toBe(true);
      const activeInstances = activeNav.instances.filter((i) => !i.stopped);
      expect(activeInstances.map((i) => i.maskTextSelector)).toEqual([".secret"]);
      const stoppedOld = activeNav.instances.find((i) => i.maskTextSelector === ".old");
      expect(stoppedOld?.stopped).toBe(true);
      stoppedOld?.emit({ stale: true });
      expect(activeNav.emitted).toEqual([]);
      activeInstances[0]!.emit({ fresh: true });
      expect(activeNav.emitted).toEqual([JSON.stringify({ fresh: true })]);
    }

    // 3. After detaching h2, configUpdateScript(false) synchronously stops every
    //    started recorder, clears __browx_rrweb_installed, and drops any post-stop emit.
    await h2.detach();
    for (const readyState of ["loading", "complete"]) {
      const detachedNav = simulateNavigation(f.initScripts, readyState);
      expect(detachedNav.fakeGlobal.__browx_rrweb_installed).toBe(false);
      expect(detachedNav.instances.filter((i) => !i.stopped)).toEqual([]);
      for (const inst of detachedNav.instances) inst.emit({ leaked: true });
      expect(detachedNav.emitted).toEqual([]);
    }
  });
});
