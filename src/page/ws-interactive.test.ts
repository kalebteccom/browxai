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
});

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
