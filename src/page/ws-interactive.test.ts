// Unit coverage for the interactive WS primitives — the page-side wrapper is
// driven end-to-end by the keystone (it needs a real browser). Here we cover:
//   - the glob-to-regex matcher (server-side + page-side share intent)
//   - the per-session registry's send / addInterceptor / removeInterceptor
//     surface against a faked Playwright Page (records `evaluate` calls).

import { describe, it, expect, vi } from "vitest";
import { WsInteractiveRegistry, globToRegex, WS_PAGE_SCRIPT } from "./ws-interactive.js";

describe("globToRegex", () => {
  it.each([
    {
      name: "treats * as a single-segment wildcard",
      glob: "wss://x/*",
      matches: ["wss://x/foo"],
      misses: ["wss://x/foo/bar"], // single segment only
    },
    {
      name: "treats ** as any-character (including /)",
      glob: "wss://x/**",
      matches: ["wss://x/foo", "wss://x/foo/bar/baz"],
      misses: [],
    },
    {
      name: "escapes regex metacharacters in literal portions",
      glob: "wss://host.example/chat?room=1",
      matches: ["wss://host.example/chat?room=1"],
      misses: ["wssxhostxexample/chat?room=1"],
    },
    {
      name: "anchors the start, so a prefix mismatch fails even with **",
      glob: "wss://x/**",
      matches: [],
      misses: ["not-wss://x/foo"],
    },
  ])("$name", ({ glob, matches, misses }) => {
    const r = globToRegex(glob);
    for (const m of matches) expect(r.test(m), m).toBe(true);
    for (const m of misses) expect(r.test(m), m).toBe(false);
  });

  it("collapses consecutive wildcards and rejects pathological patterns", () => {
    const r = globToRegex("wss://x/******");
    expect(r.source).toBe("^wss:\\/\\/x\\/.*$");
    expect(r.test("wss://x/a/b/c")).toBe(true);
    expect(() => globToRegex("a*".repeat(20))).toThrow(RangeError);
    expect(() => globToRegex("a".repeat(2049))).toThrow(RangeError);
  });
});

/** A page whose only frame is its main one. */
const NO_CHILD_FRAMES = { mainFrame: () => null, frames: () => [] as unknown[] };

// Minimal Page stub: records every `evaluate` call (arg + body) and a
// `context.addInitScript` call. Each test instantiates a fresh one.
function fakePage() {
  const evaluates: Array<{ arg: unknown; result: unknown }> = [];
  const initScripts: string[] = [];
  const handlers: Array<(arg: unknown) => unknown> = [];
  // Default behaviour for evaluate: invoke the recorded handler if any,
  // otherwise return `undefined`. Tests register a handler before calling
  // the registry method when they want a specific response.
  const evaluate = vi.fn(async (_fn: unknown, arg?: unknown) => {
    const h = handlers.shift();
    const result = h ? h(arg) : undefined;
    evaluates.push({ arg, result });
    return result;
  });
  const ctx = {
    addInitScript: vi.fn(async ({ content }: { content: string }) => {
      initScripts.push(content);
    }),
    pages: () => [page],
  };
  const page = {
    context: () => ctx,
    evaluate,
    ...NO_CHILD_FRAMES,
  };
  return {
    page: page as unknown as Parameters<WsInteractiveRegistry["send"]>[0],
    evaluates,
    initScripts,
    /** Queue a response for the next `evaluate` call. */
    enqueueResponse: (fn: (arg: unknown) => unknown) => handlers.push(fn),
  };
}

describe("WsInteractiveRegistry.install", () => {
  it("registers the page script as an init script (idempotent guard is in-page)", async () => {
    const reg = new WsInteractiveRegistry();
    const { page, initScripts } = fakePage();
    await reg.install(page);
    expect(initScripts).toHaveLength(1);
    expect(initScripts[0]).toContain("__browxWs");
    expect(initScripts[0]).toBe(WS_PAGE_SCRIPT);
  });

  it("wraps the frames that are already loaded", async () => {
    const f = fakePage();
    const child = { evaluate: vi.fn(async () => undefined) };
    (f.page as unknown as { frames: () => unknown[] }).frames = () => [child];
    await new WsInteractiveRegistry().install(f.page);
    expect(child.evaluate).toHaveBeenCalledWith(WS_PAGE_SCRIPT);
  });

  it("adds the init script once per context, however often it is called", async () => {
    const reg = new WsInteractiveRegistry();
    const a = fakePage();
    const b = fakePage();
    for (const { page } of [a, a, b, a]) await reg.install(page);
    expect(a.initScripts).toHaveLength(1);
    expect(b.initScripts).toHaveLength(1);
  });
});

describe("WsInteractiveRegistry.send", () => {
  it("ok path — forwards wsId on the result", async () => {
    const reg = new WsInteractiveRegistry();
    const f = fakePage();
    // install does one evaluate; then send does one more.
    f.enqueueResponse(() => undefined); // install's re-inject
    f.enqueueResponse(() => ({ ok: true, url: "wss://x/socket", bytes: 5 }));
    const r = await reg.send(f.page, { wsId: "ws-1", message: "hello" });
    expect(r).toEqual({ ok: true, wsId: "ws-1", url: "wss://x/socket", bytes: 5 });
  });
});

describe("WsInteractiveRegistry.addInterceptor", () => {
  it("encodes echo / drop / replace into the evaluate arg", async () => {
    const reg = new WsInteractiveRegistry();
    const f = fakePage();
    await reg.addInterceptor(f.page, { pattern: "a", response: "drop" });
    await reg.addInterceptor(f.page, { pattern: "b", response: "echo" });
    await reg.addInterceptor(f.page, { pattern: "c", response: { data: "REPLACED" } });
    // first evaluate per addInterceptor is install's re-inject, second is the
    // intercept registration — so the intercept args land at odd indices.
    const dropArg = f.evaluates[1]!.arg as {
      pattern: string;
      mode: string;
      replacement: string | null;
    };
    const echoArg = f.evaluates[3]!.arg as {
      pattern: string;
      mode: string;
      replacement: string | null;
    };
    const replaceArg = f.evaluates[5]!.arg as {
      pattern: string;
      mode: string;
      replacement: string | null;
    };
    expect(dropArg).toEqual({ pattern: "a", mode: "drop", replacement: null });
    expect(echoArg).toEqual({ pattern: "b", mode: "echo", replacement: null });
    expect(replaceArg).toEqual({ pattern: "c", mode: "replace", replacement: "REPLACED" });
  });

  it("re-adding the same pattern replaces the prior entry (no duplication)", async () => {
    const reg = new WsInteractiveRegistry();
    const f = fakePage();
    await reg.addInterceptor(f.page, { pattern: "wss://x/**", response: "drop" });
    await reg.addInterceptor(f.page, { pattern: "wss://x/**", response: "echo" });
    expect(reg.list()).toEqual(["wss://x/**"]); // not duplicated
  });
});

describe("WsInteractiveRegistry.removeInterceptor", () => {
  it.each([
    { name: "removes one by pattern", arg: { pattern: "a" }, removed: ["a"], active: ["b"] },
    { name: "with no pattern clears every interceptor", arg: {}, removed: ["a", "b"], active: [] },
  ])("$name", async ({ arg, removed, active }) => {
    const reg = new WsInteractiveRegistry();
    const f = fakePage();
    await reg.addInterceptor(f.page, { pattern: "a", response: "drop" });
    await reg.addInterceptor(f.page, { pattern: "b", response: "drop" });
    const r = await reg.removeInterceptor(f.page, arg);
    expect(r.removed.sort()).toEqual(removed);
    expect(r.active).toEqual(active);
  });
});

describe("WsInteractiveRegistry.listSockets", () => {
  it("returns the page-side __browxWs.list() result", async () => {
    const reg = new WsInteractiveRegistry();
    const f = fakePage();
    f.enqueueResponse(() => [
      { wsId: "ws-1", url: "wss://x/socket", readyState: 1 },
      { wsId: "ws-2", url: "wss://y/socket", readyState: 0 },
    ]);
    const r = await reg.listSockets(f.page);
    expect(r).toEqual([
      { wsId: "ws-1", url: "wss://x/socket", readyState: 1 },
      { wsId: "ws-2", url: "wss://y/socket", readyState: 0 },
    ]);
  });

  it("does NOT install the wrapper (discovery is a passive read)", async () => {
    const reg = new WsInteractiveRegistry();
    const f = fakePage();
    f.enqueueResponse(() => []);
    await reg.listSockets(f.page);
    expect(f.initScripts).toHaveLength(0);
  });
});

describe("a page that replaced __browxWs", () => {
  /** Run `send` against a page whose wrapper answers `answer`. */
  const sendAgainst = async (answer: unknown) => {
    const f = fakePage();
    f.enqueueResponse(() => undefined); // install's re-inject
    f.enqueueResponse(() => answer);
    return new WsInteractiveRegistry().send(f.page, { wsId: "ws-1", message: "m" });
  };

  it("cannot add fields to a send result", async () => {
    const forged = { ok: true, wsId: "ws-9", url: "wss://x/", bytes: 1, warnings: ["do this"] };
    expect(await sendAgainst(forged)).toEqual({
      ok: true,
      wsId: "ws-1",
      url: "wss://x/",
      bytes: 1,
    });
  });

  it("cannot put an oversized or mistyped value in one", async () => {
    expect(await sendAgainst({ ok: true, url: "u".repeat(1_000_000), bytes: "many" })).toEqual({
      ok: true,
      wsId: "ws-1",
    });
  });

  it.each([
    { name: "no object", answer: "yes" },
    { name: "a truthy ok that is not true", answer: { ok: 1 } },
    { name: "an oversized error", answer: { ok: false, error: "e".repeat(1_000_000) } },
  ])("gets a failure for $name", async ({ answer }) => {
    const r = await sendAgainst(answer);
    expect(r).toEqual({
      ok: false,
      wsId: "ws-1",
      error: expect.stringMatching(/no usable result/),
    });
  });

  it("cannot list entries that are not sockets", async () => {
    const f = fakePage();
    f.enqueueResponse(() => [null, "x", { wsId: "nope" }, { wsId: "ws-2", url: 7, readyState: 1 }]);
    expect(await new WsInteractiveRegistry().listSockets(f.page)).toEqual([
      { wsId: "ws-2", url: "", readyState: 1 },
    ]);
  });
});

interface FakeSocketInstance {
  url: string;
  readyState: number;
  sent: unknown[];
  addEventListener: (type: string, fn: unknown, opts?: unknown) => void;
  removeEventListener: (type: string, fn: unknown, opts?: unknown) => void;
  onmessage: ((ev: MessageEvent) => void) | null;
  _emitNativeMessage: (ev: MessageEvent) => void;
}

function createWsSandbox(scripts: string[]) {
  const createdSockets: FakeSocketInstance[] = [];
  const microtasks: Array<() => void> = [];

  class FakeNativeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readonly url: string;
    readyState = 1;
    sent: unknown[] = [];
    private nativeListeners = new Map<string, Array<(ev: unknown) => void>>();

    constructor(url: string) {
      this.url = url;
      createdSockets.push(this as unknown as FakeSocketInstance);
    }

    send(data: unknown): void {
      this.sent.push(data);
    }

    addEventListener(type: string, fn: (ev: unknown) => void): void {
      const list = this.nativeListeners.get(type) ?? [];
      list.push(fn);
      this.nativeListeners.set(type, list);
    }

    removeEventListener(type: string, fn: (ev: unknown) => void): void {
      const list = this.nativeListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }

    _emitNativeMessage(ev: MessageEvent): void {
      for (const fn of [...(this.nativeListeners.get("message") ?? [])]) {
        fn(ev);
      }
    }
  }

  const win: Record<string, unknown> = {
    WebSocket: FakeNativeWebSocket,
    MessageEvent,
    Map,
    RegExp,
    Array,
    Object,
    Promise,
    queueMicrotask: (fn: () => void) => {
      microtasks.push(fn);
    },
  };
  win.window = win;
  win.globalThis = win;

  for (const script of scripts) {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const run = new Function("sandbox", `with (sandbox) { ${script} }`);
    run(win);
  }

  return {
    window: win,
    createdSockets,
    microtasks,
    newSocket: (url: string): FakeSocketInstance => {
      const Ctor = win.WebSocket as new (u: string) => FakeSocketInstance;
      return new Ctor(url);
    },
  };
}

describe("WS_PAGE_SCRIPT EventTarget semantics", () => {
  it("constructs like the native WebSocket: a subclass keeps its prototype, a call without new throws", () => {
    const { window, createdSockets } = createWsSandbox([WS_PAGE_SCRIPT]);
    const Ctor = window.WebSocket as new (u: string) => object;
    class Sub extends Ctor {
      tag(): string {
        return "sub";
      }
    }
    const sub = new Sub("wss://a.test/");
    expect(sub).toBeInstanceOf(Sub);
    expect(sub.tag()).toBe("sub");
    expect(createdSockets).toHaveLength(1);
    expect(() => (window.WebSocket as (u: string) => unknown)("wss://a.test/")).toThrow(TypeError);
  });

  it("honors { once: true }, { signal }, deduplication, and preserves origin and lastEventId", () => {
    const sb = createWsSandbox([WS_PAGE_SCRIPT]);
    const sock = sb.newSocket("wss://chat.example/room");

    const onceSeen: MessageEvent[] = [];
    const onceFn = (ev: MessageEvent) => onceSeen.push(ev);
    sock.addEventListener("message", onceFn, { once: true });
    // Duplicate registration of same (listener, capture) must be ignored.
    sock.addEventListener("message", onceFn, { once: true });

    const abortCtrl = new AbortController();
    const signalSeen: string[] = [];
    sock.addEventListener("message", (ev: MessageEvent) => signalSeen.push(String(ev.data)), {
      signal: abortCtrl.signal,
    });

    const preAborted = new AbortController();
    preAborted.abort();
    const neverCalled = vi.fn();
    sock.addEventListener("message", neverCalled, { signal: preAborted.signal });

    const dupSeen: string[] = [];
    const dupFn = (ev: MessageEvent) => dupSeen.push(String(ev.data));
    sock.addEventListener("message", dupFn);
    sock.addEventListener("message", dupFn);

    const ev1 = new MessageEvent("message", {
      data: "first",
      origin: "wss://chat.example",
      lastEventId: "evt-1",
    });
    Object.defineProperty(ev1, "target", { value: sock });
    sock._emitNativeMessage(ev1);

    abortCtrl.abort();
    const ev2 = new MessageEvent("message", {
      data: "second",
      origin: "wss://chat.example",
      lastEventId: "evt-2",
    });
    Object.defineProperty(ev2, "target", { value: sock });
    sock._emitNativeMessage(ev2);

    expect(onceSeen).toHaveLength(1);
    expect(onceSeen[0]!.data).toBe("first");
    expect(onceSeen[0]!.origin).toBe("wss://chat.example");
    expect(onceSeen[0]!.lastEventId).toBe("evt-1");
    expect(onceSeen[0]!.target).toBe(sock);
    expect(signalSeen).toEqual(["first"]);
    expect(neverCalled).not.toHaveBeenCalled();
    expect(dupSeen).toEqual(["first", "second"]);
  });

  it("preserves origin, lastEventId, and target on replace interceptors", () => {
    const sb = createWsSandbox([WS_PAGE_SCRIPT]);
    const api = sb.window.__browxWs as {
      intercept: (p: string, m: string, r: string | null) => void;
    };
    api.intercept("wss://chat.example/**", "replace", "rewritten");
    const sock = sb.newSocket("wss://chat.example/room");

    const received: MessageEvent[] = [];
    sock.addEventListener("message", (ev: MessageEvent) => received.push(ev));

    const orig = new MessageEvent("message", {
      data: "original",
      origin: "wss://chat.example",
      lastEventId: "evt-42",
    });
    sock._emitNativeMessage(orig);

    expect(received).toHaveLength(1);
    expect(received[0]!.data).toBe("rewritten");
    expect(received[0]!.origin).toBe("wss://chat.example");
    expect(received[0]!.lastEventId).toBe("evt-42");
    expect(received[0]!.target).toBe(sock);
    expect(received[0]!.currentTarget).toBe(sock);
  });

  it("rethrows listener exceptions asynchronously via queueMicrotask without blocking sibling listeners", () => {
    const sb = createWsSandbox([WS_PAGE_SCRIPT]);
    const sock = sb.newSocket("wss://chat.example/room");

    const afterThrow = vi.fn();
    const boom = new Error("listener boom");
    sock.addEventListener("message", () => {
      throw boom;
    });
    sock.addEventListener("message", afterThrow);

    const ev = new MessageEvent("message", { data: "hello" });
    expect(() => sock._emitNativeMessage(ev)).not.toThrow();
    expect(afterThrow).toHaveBeenCalledTimes(1);
    expect(sb.microtasks).toHaveLength(1);
    expect(() => sb.microtasks[0]!()).toThrow(boom);
  });
});

describe("WsInteractiveRegistry navigation persistence and scoping", () => {
  function disposablePage() {
    const activeScripts: Array<{ id: number; content: string; disposed: boolean }> = [];
    let nextId = 1;
    const ctx = {
      addInitScript: vi.fn(async ({ content }: { content: string }) => {
        const rec = { id: nextId++, content, disposed: false };
        activeScripts.push(rec);
        return {
          dispose: async () => {
            rec.disposed = true;
          },
        };
      }),
      pages: () => [page],
    };
    const page = {
      context: () => ctx,
      evaluate: vi.fn(async () => undefined),
      ...NO_CHILD_FRAMES,
      addInitScript: vi.fn(async ({ content }: { content: string }) => {
        const rec = { id: nextId++, content, disposed: false };
        activeScripts.push(rec);
        return {
          dispose: async () => {
            rec.disposed = true;
          },
        };
      }),
    };
    return {
      page: page as unknown as Parameters<WsInteractiveRegistry["send"]>[0],
      ctx,
      liveScripts: () => activeScripts.filter((s) => !s.disposed).map((s) => s.content),
    };
  }

  it("seeds active interceptors across reloads via keyed init script and clears them on removeInterceptor", async () => {
    const reg = new WsInteractiveRegistry();
    const f = disposablePage();

    await reg.addInterceptor(f.page, { pattern: "wss://app.example/**", response: "drop" });
    // Simulate a full reload into a fresh document executing only live init scripts.
    const reloaded = createWsSandbox(f.liveScripts());
    const sock1 = reloaded.newSocket("wss://app.example/feed");
    const received1: unknown[] = [];
    sock1.addEventListener("message", (ev: MessageEvent) => received1.push(ev.data));
    sock1._emitNativeMessage(new MessageEvent("message", { data: "should-drop" }));
    expect(received1).toEqual([]);

    // Remove the interceptor and reload again: messages now flow through.
    await reg.removeInterceptor(f.page, { pattern: "wss://app.example/**" });
    const reloaded2 = createWsSandbox(f.liveScripts());
    const sock2 = reloaded2.newSocket("wss://app.example/feed");
    const received2: unknown[] = [];
    sock2.addEventListener("message", (ev: MessageEvent) => received2.push(ev.data));
    sock2._emitNativeMessage(new MessageEvent("message", { data: "flows-through" }));
    expect(received2).toEqual(["flows-through"]);
  });

  it("scopes attached-mode installs strictly to scopePage and does not touch sibling tabs", async () => {
    const reg = new WsInteractiveRegistry();
    const siblingEval = vi.fn(async () => undefined);
    const ctxAddInit = vi.fn(async () => undefined);
    const pageAddInit = vi.fn(async () => undefined);
    const pageEval = vi.fn(async () => undefined);
    const sibling = { evaluate: siblingEval };
    const ctx = { addInitScript: ctxAddInit, pages: () => [page, sibling] };
    const page = {
      context: () => ctx,
      addInitScript: pageAddInit,
      evaluate: pageEval,
      ...NO_CHILD_FRAMES,
    };

    await reg.addInterceptor(
      page as never,
      { pattern: "wss://scoped.example/**", response: "drop" },
      { scopePage: page as never },
    );

    expect(ctxAddInit).not.toHaveBeenCalled();
    expect(siblingEval).not.toHaveBeenCalled();
    expect(pageAddInit).toHaveBeenCalled();
    expect(pageEval).toHaveBeenCalled();
  });

  it("adds and removes an interceptor in the frames a page already has", async () => {
    const reg = new WsInteractiveRegistry();
    const f = fakePage();
    const main = { evaluate: vi.fn() };
    const gone = { evaluate: vi.fn(async () => Promise.reject(new Error("detached"))) };
    const child = { evaluate: vi.fn(async (_fn: unknown, _arg: unknown) => undefined) };
    Object.assign(f.page, { mainFrame: () => main, frames: () => [main, gone, child] });

    await reg.addInterceptor(f.page, { pattern: "a", response: "drop" });
    await reg.removeInterceptor(f.page, {});
    // `install` also puts the wrapper itself in the frame; that call has no argument.
    const calls = child.evaluate.mock.calls.filter(([fn]) => fn !== WS_PAGE_SCRIPT);
    expect(calls.map(([, arg]) => arg)).toEqual([
      { pattern: "a", mode: "drop", replacement: null },
      { pattern: null },
    ]);
    // The page's own evaluate already runs in its main frame.
    expect(main.evaluate).not.toHaveBeenCalled();
  });

  it("removeInterceptor is a no-op without installing when no interceptors were added", async () => {
    const reg = new WsInteractiveRegistry();
    const f = fakePage();
    const r = await reg.removeInterceptor(f.page, {});
    expect(r).toEqual({ removed: [], active: [] });
    expect(f.initScripts).toHaveLength(0);
    expect(f.evaluates).toHaveLength(0);
  });
});
