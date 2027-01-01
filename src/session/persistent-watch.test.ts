import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { CDPSession, Page } from "playwright-core";
import { resolveOriginPolicy } from "../policy/origin.js";
import { SecretRegistry } from "../util/secrets.js";
import { PersistentWatchManager } from "./persistent-watch.js";

function makeFakeCdp() {
  const emitter = new EventEmitter();
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  let scriptSeq = 0;
  let selectorValid = true;
  let lastScript = "";
  let syncEvalCount = 0;
  let failSyncEvalAt: number | null = null;
  const cdp = {
    on: (ev: string, fn: (...args: unknown[]) => void) => emitter.on(ev, fn),
    off: (ev: string, fn: (...args: unknown[]) => void) => emitter.off(ev, fn),
    detach: vi.fn(async () => undefined),
    send: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame-main" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 42 };
      if (method === "Page.addScriptToEvaluateOnNewDocument") {
        lastScript = String(params?.source ?? "");
        return { identifier: `doc-script-${++scriptSeq}` };
      }
      if (method === "Runtime.evaluate") {
        if (String(params?.expression ?? "").includes("createDocumentFragment")) {
          return {
            result: {
              value: selectorValid ? { ok: true } : { ok: false, error: "SyntaxError" },
            },
          };
        }
        syncEvalCount++;
        if (failSyncEvalAt !== null && syncEvalCount === failSyncEvalAt) {
          throw new Error("boom during second sync");
        }
        return { result: { value: undefined } };
      }
      return {};
    }),
  } as unknown as CDPSession;
  return {
    cdp,
    emitter,
    calls,
    setSelectorValid: (v: boolean) => {
      selectorValid = v;
    },
    setFailSyncEvalAt: (n: number | null) => {
      failSyncEvalAt = n;
    },
    getLastScript: () => lastScript,
    getBindingName: () => {
      const add = calls.find((c) => c.method === "Runtime.addBinding");
      return String(add?.params?.name ?? "");
    },
    getWorldName: () => {
      const add = calls.find((c) => c.method === "Runtime.addBinding");
      return String(add?.params?.executionContextName ?? "");
    },
  };
}

function makeFakePage(initialUrl: string) {
  let url = initialUrl;
  const emitter = new EventEmitter();
  const page = {
    url: () => url,
    on: (ev: string, fn: (...args: unknown[]) => void) => emitter.on(ev, fn),
    off: (ev: string, fn: (...args: unknown[]) => void) => emitter.off(ev, fn),
  } as unknown as Page;
  return {
    page,
    emitter,
    setUrl: (u: string) => {
      url = u;
    },
  };
}

function extractToken(script: string, watchId: string): string {
  const m = new RegExp(`"watchId":"${watchId}","token":"([a-f0-9]+)"`).exec(script);
  if (!m?.[1]) throw new Error("token not found in generated script");
  return m[1];
}

describe("PersistentWatchManager", () => {
  it("refuses blocked origin without opening a CDP session", async () => {
    const fakePage = makeFakePage("https://blocked.example/secret");
    const openCdpSession = vi.fn();
    const mgr = new PersistentWatchManager({
      getPage: () => fakePage.page,
      secrets: null,
      openCdpSession,
    });
    const res = await mgr.start({
      selector: ".msg",
      originPolicy: resolveOriginPolicy({ BROWX_BLOCKED_ORIGINS: "https://blocked.example" }),
    });
    expect(res.ok).toBe(false);
    expect(openCdpSession).not.toHaveBeenCalled();
  });

  it("drops foreign-world, extension-world, iframe-world, wrong-token, and cross-origin events", async () => {
    const fakePage = makeFakePage("https://chat.example/room/12345");
    const fakeCdp = makeFakeCdp();
    const secrets = new SecretRegistry();
    secrets.register({ name: "TOKEN", value: "super-secret-value-xyz" });
    const mgr = new PersistentWatchManager({
      getPage: () => fakePage.page,
      secrets,
      openCdpSession: async () => fakeCdp.cdp,
    });

    const started = await mgr.start({
      selector: ".msg",
      originPolicy: resolveOriginPolicy({}),
      rateLimitPerSec: 100,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const binding = fakeCdp.getBindingName();
    const world = fakeCdp.getWorldName();
    const token = extractToken(fakeCdp.getLastScript(), started.watchId);

    // Register foreign / extension / iframe contexts
    fakeCdp.emitter.emit("Runtime.executionContextCreated", {
      context: {
        id: 99,
        name: world,
        origin: "chrome-extension://abc",
        auxData: { type: "isolated", frameId: "frame-main" },
      },
    });
    fakeCdp.emitter.emit("Runtime.executionContextCreated", {
      context: {
        id: 100,
        name: world,
        origin: "https://chat.example",
        auxData: { type: "isolated", frameId: "frame-iframe" },
      },
    });

    const validPayload = JSON.stringify({
      watchId: started.watchId,
      token,
      kind: "added",
      target: "div.msg",
      text: "msg super-secret-value-xyz",
    });

    // Main world (id 1), extension world (99), iframe world (100), bad token -> all dropped
    for (const ctxId of [1, 99, 100]) {
      fakeCdp.emitter.emit("Runtime.bindingCalled", {
        name: binding,
        payload: validPayload,
        executionContextId: ctxId,
      });
    }
    fakeCdp.emitter.emit("Runtime.bindingCalled", {
      name: binding,
      payload: JSON.stringify({
        watchId: started.watchId,
        token: "wrong",
        kind: "added",
        text: "nope",
      }),
      executionContextId: 42,
    });

    // Valid isolated world event accepted & masked
    fakeCdp.emitter.emit("Runtime.bindingCalled", {
      name: binding,
      payload: validPayload,
      executionContextId: 42,
    });

    // Cross-origin drift dropped even with valid token
    fakePage.setUrl("https://evil.example/steal");
    fakeCdp.emitter.emit("Runtime.bindingCalled", {
      name: binding,
      payload: validPayload,
      executionContextId: 42,
    });

    const read = await mgr.read({ watchId: started.watchId });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.events).toHaveLength(1);
    expect(read.events[0]?.text).toBe("msg <TOKEN>");
    expect(read.events[0]?.url).toBe("https://chat.example/room/:id");

    // Stop tears down init script, binding, and CDP session
    const stopped = await mgr.stop(started.watchId);
    expect(stopped).toEqual({ stopped: [started.watchId], activeCount: 0 });
    expect(fakeCdp.calls.some((c) => c.method === "Page.removeScriptToEvaluateOnNewDocument")).toBe(
      true,
    );
    expect(fakeCdp.calls.some((c) => c.method === "Runtime.removeBinding")).toBe(true);
    expect(fakeCdp.cdp.detach).toHaveBeenCalledTimes(1);
  });

  it("tracks rate-limit drops, navigation events, and cleans up on page close", async () => {
    let nowMs = 1_000;
    const fakePage = makeFakePage("https://app.example/a");
    const fakeCdp = makeFakeCdp();
    const mgr = new PersistentWatchManager({
      getPage: () => fakePage.page,
      secrets: null,
      now: () => nowMs,
      openCdpSession: async () => fakeCdp.cdp,
    });

    const started = await mgr.start({
      selector: ".row",
      originPolicy: resolveOriginPolicy({ BROWX_BLOCKED_ORIGINS: "https://blocked.example" }),
      rateLimitPerSec: 1,
    });
    if (!started.ok) throw new Error("expected start ok");
    const binding = fakeCdp.getBindingName();
    const token = extractToken(fakeCdp.getLastScript(), started.watchId);

    // Burst is max(10, rateLimitPerSec) = 10 -> sending 15 drops 5
    for (let i = 0; i < 15; i++) {
      fakeCdp.emitter.emit("Runtime.bindingCalled", {
        name: binding,
        payload: JSON.stringify({ watchId: started.watchId, token, kind: "added", target: "li" }),
        executionContextId: 42,
      });
    }

    nowMs += 2_000;
    // Blocked navigation redacts URL
    fakeCdp.emitter.emit("Page.frameNavigated", {
      frame: { id: "frame-main", url: "https://blocked.example/private?k=v" },
    });

    const read = await mgr.read({ watchId: started.watchId });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.rateDropped).toBe(5);
    expect(read.events.at(-1)?.kind).toBe("navigated");
    expect(read.events.at(-1)?.url).toBe("[blocked-origin]");

    // Page close stops all watches and detaches CDP
    fakePage.emitter.emit("close");
    await new Promise((r) => setTimeout(r, 10));
    expect(mgr.activeCount()).toBe(0);
    expect(fakeCdp.cdp.detach).toHaveBeenCalledTimes(1);
  });

  it("replaces a built-in token before the text and attribute cuts", async () => {
    const fakeCdp = makeFakeCdp();
    const mgr = new PersistentWatchManager({
      getPage: () => makeFakePage("https://app.example/").page,
      secrets: null,
      openCdpSession: async () => fakeCdp.cdp,
    });
    const started = await mgr.start({
      selector: ".m",
      events: ["attribute"],
      maxTextChars: 20,
      originPolicy: resolveOriginPolicy({}),
    });
    if (!started.ok) throw new Error("expected start ok");
    const token = `ghp_${"a1B2".repeat(9)}`;
    fakeCdp.emitter.emit("Runtime.bindingCalled", {
      name: fakeCdp.getBindingName(),
      payload: JSON.stringify({
        watchId: started.watchId,
        token: extractToken(fakeCdp.getLastScript(), started.watchId),
        kind: "attribute",
        target: "div",
        text: `key: ${token}`,
        attrName: `${"x".repeat(50)}:${token}`,
        attrValue: `${"v".repeat(500)} ${token}`,
      }),
      executionContextId: 42,
    });
    const read = await mgr.read({ watchId: started.watchId });
    if (!read.ok) throw new Error("expected read ok");
    expect(read.events).toHaveLength(1);
    expect(JSON.stringify(read.events)).not.toContain("ghp_");
    expect(read.events[0]?.text).toBe("key: [REDACTED:githu…");
    await mgr.dispose();
  });

  it("rolls back and detaches CDP if selector validation fails on first watch", async () => {
    const fakePage = makeFakePage("https://app.example/");
    const fakeCdp = makeFakeCdp();
    fakeCdp.setSelectorValid(false);
    const mgr = new PersistentWatchManager({
      getPage: () => fakePage.page,
      secrets: null,
      openCdpSession: async () => fakeCdp.cdp,
    });

    // Selector failure rolls back CDP
    const res = await mgr.start({ selector: "[[[bad", originPolicy: resolveOriginPolicy({}) });
    expect(res.ok).toBe(false);
    expect(mgr.activeCount()).toBe(0);
    expect(fakeCdp.cdp.detach).toHaveBeenCalledTimes(1);
  });

  it("reads Page.getFrameTree before Runtime.enable and fails closed on missing frameId", async () => {
    const fakePage = makeFakePage("https://app.example/");
    const fakeCdp = makeFakeCdp();
    const mgr = new PersistentWatchManager({
      getPage: () => fakePage.page,
      secrets: null,
      openCdpSession: async () => fakeCdp.cdp,
    });
    const started = await mgr.start({ selector: ".m", originPolicy: resolveOriginPolicy({}) });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const frameTreeIdx = fakeCdp.calls.findIndex((c) => c.method === "Page.getFrameTree");
    const runtimeEnableIdx = fakeCdp.calls.findIndex((c) => c.method === "Runtime.enable");
    expect(frameTreeIdx).toBeGreaterThanOrEqual(0);
    expect(runtimeEnableIdx).toBeGreaterThan(frameTreeIdx);

    const world = fakeCdp.getWorldName();
    const binding = fakeCdp.getBindingName();
    const token = extractToken(fakeCdp.getLastScript(), started.watchId);
    // Missing auxData.frameId must be rejected (fail closed)
    fakeCdp.emitter.emit("Runtime.executionContextCreated", {
      context: {
        id: 777,
        name: world,
        origin: "https://app.example",
        auxData: { type: "isolated" },
      },
    });
    fakeCdp.emitter.emit("Runtime.bindingCalled", {
      name: binding,
      payload: JSON.stringify({ watchId: started.watchId, token, kind: "added", target: "div" }),
      executionContextId: 777,
    });
    const read = await mgr.read({ watchId: started.watchId });
    expect(read.ok).toBe(true);
    if (read.ok) expect(read.events).toHaveLength(0);
    await mgr.dispose();
  });

  it("wakes watch_read waitMs on late closeSignal and per-call signal", async () => {
    const fakePage = makeFakePage("https://app.example/");
    const fakeCdp = makeFakeCdp();
    const closeAc = new AbortController();
    const mgr = new PersistentWatchManager({
      getPage: () => fakePage.page,
      secrets: null,
      openCdpSession: async () => fakeCdp.cdp,
      getCloseSignal: () => closeAc.signal,
    });
    const started = await mgr.start({ selector: ".m", originPolicy: resolveOriginPolicy({}) });
    if (!started.ok) throw new Error("expected ok");

    const callAc = new AbortController();
    const p1 = mgr.read({ watchId: started.watchId, waitMs: 5_000, signal: callAc.signal });
    callAc.abort();
    expect((await p1).ok).toBe(true);

    const p2 = mgr.read({ watchId: started.watchId, waitMs: 5_000 });
    closeAc.abort();
    expect((await p2).ok).toBe(true);
    await mgr.dispose();
  });

  it("re-syncs watch #1 init script if starting watch #2 fails during sync", async () => {
    const fakePage = makeFakePage("https://app.example/");
    const fakeCdp = makeFakeCdp();
    fakeCdp.setFailSyncEvalAt(2);
    const mgr = new PersistentWatchManager({
      getPage: () => fakePage.page,
      secrets: null,
      openCdpSession: async () => fakeCdp.cdp,
    });
    const w1 = await mgr.start({ selector: ".one", originPolicy: resolveOriginPolicy({}) });
    expect(w1.ok).toBe(true);
    const w2 = await mgr.start({ selector: ".two", originPolicy: resolveOriginPolicy({}) });
    expect(w2.ok).toBe(false);
    expect(mgr.activeCount()).toBe(1);
    expect(fakeCdp.getLastScript()).toContain(".one");
    expect(fakeCdp.getLastScript()).not.toContain(".two");
    await mgr.dispose();
  });
});
