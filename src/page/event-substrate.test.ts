import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { BrowserContext, Page } from "playwright-core";
import type { SafariSessionHandle } from "../engine/index.js";
import type { SubstrateDeps } from "../engine/registry.js";
import type { SessionEntry } from "../session/registry.js";
import { SecretRegistry } from "../util/secrets.js";
import { ConsoleBuffer } from "./console.js";
import {
  NoopEventSubstrate,
  PlaywrightEventSubstrate,
  SafariEventSubstrate,
  type TargetEvent,
} from "./event-substrate.js";
import { playwrightSubstrateBundle } from "./substrate-bundle.js";
import { safariSubstrateBundle } from "./substrate-bundle-safari.js";
import { desktopSubstrateBundle } from "./substrate-bundle-desktop.js";

function makeFakePage() {
  const ctxEmitter = new EventEmitter();
  const pageEmitter = new EventEmitter();
  const mainFrameObj = { url: () => "https://example.test/main" };
  const childFrameObj = { url: () => "https://example.test/child" };

  const context = {
    on: (ev: string, fn: (...a: unknown[]) => void) => ctxEmitter.on(ev, fn),
    off: (ev: string, fn: (...a: unknown[]) => void) => ctxEmitter.off(ev, fn),
  } as unknown as BrowserContext;

  const page = {
    context: () => context,
    mainFrame: () => mainFrameObj,
    on: (ev: string, fn: (...a: unknown[]) => void) => pageEmitter.on(ev, fn),
    off: (ev: string, fn: (...a: unknown[]) => void) => pageEmitter.off(ev, fn),
    once: (ev: string, fn: (...a: unknown[]) => void) => pageEmitter.once(ev, fn),
  } as unknown as Page;

  return { page, context, pageEmitter, ctxEmitter, mainFrameObj, childFrameObj };
}

describe("PlaywrightEventSubstrate", () => {
  it("normalizes all six TargetEvent kinds and detaches idempotently", () => {
    const { page, pageEmitter, ctxEmitter, mainFrameObj, childFrameObj } = makeFakePage();
    const sub = new PlaywrightEventSubstrate(page, "chromium", "context");
    expect(sub.engine).toBe("chromium");

    const seen: TargetEvent[] = [];
    const unsub = sub.subscribe((e) => seen.push(e));

    pageEmitter.emit("console", { type: () => "warning", text: () => "caution" });
    const err = new Error("boom");
    err.stack = "Error: boom\n  at app.js:1";
    pageEmitter.emit("pageerror", err);
    pageEmitter.emit("framenavigated", childFrameObj);
    pageEmitter.emit("framenavigated", mainFrameObj);
    ctxEmitter.emit("page", { url: () => "https://example.test/tab2" });
    pageEmitter.emit("dialog", { type: () => "confirm", message: () => "Proceed?" });
    pageEmitter.emit("close");

    expect(seen).toEqual([
      { kind: "console", level: "warning", text: "caution" },
      { kind: "error", message: "boom", stack: "Error: boom\n  at app.js:1" },
      { kind: "navigated", url: "https://example.test/main", frameId: "main" },
      { kind: "page-opened", url: "https://example.test/tab2" },
      { kind: "dialog", dialogType: "confirm", message: "Proceed?" },
      { kind: "closed" },
    ]);

    unsub();
    unsub();
    expect(pageEmitter.listenerCount("console")).toBe(0);
    expect(pageEmitter.listenerCount("pageerror")).toBe(0);
    expect(pageEmitter.listenerCount("framenavigated")).toBe(0);
    expect(pageEmitter.listenerCount("dialog")).toBe(0);
    expect(pageEmitter.listenerCount("close")).toBe(0);
    expect(ctxEmitter.listenerCount("page")).toBe(0);
  });

  it("attaches only listeners requested by opts.kinds (never attaches dialog when omitted)", () => {
    const { page, pageEmitter, ctxEmitter } = makeFakePage();
    const sub = new PlaywrightEventSubstrate(page, "firefox", "context");

    const seen: TargetEvent[] = [];
    const unsub = sub.subscribe((e) => seen.push(e), { kinds: ["console", "error"] });

    expect(pageEmitter.listenerCount("console")).toBe(1);
    expect(pageEmitter.listenerCount("pageerror")).toBe(1);
    expect(pageEmitter.listenerCount("dialog")).toBe(0);
    expect(pageEmitter.listenerCount("framenavigated")).toBe(0);
    expect(pageEmitter.listenerCount("close")).toBe(0);
    expect(ctxEmitter.listenerCount("page")).toBe(0);

    pageEmitter.emit("console", { type: () => "log", text: () => "hi" });
    expect(seen).toEqual([{ kind: "console", level: "log", text: "hi" }]);

    unsub();
    expect(pageEmitter.listenerCount("console")).toBe(0);
    expect(pageEmitter.listenerCount("pageerror")).toBe(0);
  });

  it("scopes page-opened to recursive popups in attached (page) mode and ignores sibling tabs", () => {
    const { page, pageEmitter, ctxEmitter } = makeFakePage();
    const sub = new PlaywrightEventSubstrate(page, "chromium", "page");

    const seen: TargetEvent[] = [];
    const unsub = sub.subscribe((e) => seen.push(e), { kinds: ["page-opened"] });

    expect(ctxEmitter.listenerCount("page")).toBe(0);
    ctxEmitter.emit("page", { url: () => "https://sibling.test/" });

    const popup1Emitter = new EventEmitter();
    const popup1 = {
      url: () => "https://owned.test/popup1",
      on: (ev: string, fn: (...a: unknown[]) => void) => popup1Emitter.on(ev, fn),
      off: (ev: string, fn: (...a: unknown[]) => void) => popup1Emitter.off(ev, fn),
      once: (ev: string, fn: (...a: unknown[]) => void) => popup1Emitter.once(ev, fn),
    };
    const popup2Emitter = new EventEmitter();
    const popup2 = {
      url: () => "https://owned.test/popup2",
      on: (ev: string, fn: (...a: unknown[]) => void) => popup2Emitter.on(ev, fn),
      off: (ev: string, fn: (...a: unknown[]) => void) => popup2Emitter.off(ev, fn),
      once: (ev: string, fn: (...a: unknown[]) => void) => popup2Emitter.once(ev, fn),
    };

    pageEmitter.emit("popup", popup1);
    popup1Emitter.emit("popup", popup2);
    popup1Emitter.emit("close");
    expect(popup1Emitter.listenerCount("popup")).toBe(0);

    expect(seen).toEqual([
      { kind: "page-opened", url: "https://owned.test/popup1" },
      { kind: "page-opened", url: "https://owned.test/popup2" },
    ]);

    unsub();
    expect(pageEmitter.listenerCount("popup")).toBe(0);
    expect(popup2Emitter.listenerCount("popup")).toBe(0);
  });
});

describe("SafariEventSubstrate", () => {
  it("maps BiDi log.entryAdded and browsingContext.load and detaches cleanly", () => {
    const bidiEmitter = new EventEmitter();
    const handle = {
      bidi: {
        on: (m: string, fn: (p: Record<string, unknown>) => void) => bidiEmitter.on(m, fn),
        off: (m: string, fn: (p: Record<string, unknown>) => void) => bidiEmitter.off(m, fn),
      },
    } as unknown as SafariSessionHandle;

    const sub = new SafariEventSubstrate(handle);
    expect(sub.engine).toBe("safari");

    const seen: TargetEvent[] = [];
    const unsub = sub.subscribe((e) => seen.push(e));

    bidiEmitter.emit("log.entryAdded", { level: "warn", text: "watch out" });
    bidiEmitter.emit("log.entryAdded", { text: "default-level" });
    bidiEmitter.emit("browsingContext.load", { url: "https://webkit.test/", context: "main-ctx" });
    bidiEmitter.emit("browsingContext.load", { context: "missing-url" });

    expect(seen).toEqual([
      { kind: "console", level: "warning", text: "watch out" },
      { kind: "console", level: "info", text: "default-level" },
      { kind: "navigated", url: "https://webkit.test/", frameId: "main-ctx" },
    ]);

    unsub();
    unsub();
    expect(bidiEmitter.listenerCount("log.entryAdded")).toBe(0);
    expect(bidiEmitter.listenerCount("browsingContext.load")).toBe(0);
  });

  it("filters BiDi listeners by opts.kinds and handles Classic-only sessions without BiDi", () => {
    const bidiEmitter = new EventEmitter();
    const withBidi = new SafariEventSubstrate({
      bidi: {
        on: (m: string, fn: (p: Record<string, unknown>) => void) => bidiEmitter.on(m, fn),
        off: (m: string, fn: (p: Record<string, unknown>) => void) => bidiEmitter.off(m, fn),
      },
    } as unknown as SafariSessionHandle);

    const unsub = withBidi.subscribe(() => undefined, { kinds: ["console"] });
    expect(bidiEmitter.listenerCount("log.entryAdded")).toBe(1);
    expect(bidiEmitter.listenerCount("browsingContext.load")).toBe(0);
    unsub();

    const classicOnly = new SafariEventSubstrate({} as SafariSessionHandle);
    const classicUnsub = classicOnly.subscribe(vi.fn());
    expect(() => classicUnsub()).not.toThrow();
  });
});

describe("NoopEventSubstrate and bundle factories", () => {
  it("returns a safe no-op unsubscribe and wires into engine bundles", () => {
    const noop = new NoopEventSubstrate("android-app");
    expect(noop.engine).toBe("android-app");
    const unsub = noop.subscribe(vi.fn());
    expect(() => unsub()).not.toThrow();

    const { page } = makeFakePage();
    const pwEvents = playwrightSubstrateBundle({} as SubstrateDeps).events({
      mode: "attached",
      session: { engine: "chromium", playwright: () => ({ page, context: page.context() }) },
    } as unknown as SessionEntry);
    expect(pwEvents).toBeInstanceOf(PlaywrightEventSubstrate);

    const safariEvents = safariSubstrateBundle({} as SubstrateDeps).events({
      session: { engine: "safari", safari: () => ({}) },
    } as unknown as SessionEntry);
    expect(safariEvents).toBeInstanceOf(SafariEventSubstrate);

    const desktopEvents = desktopSubstrateBundle("macos-app").events({} as SessionEntry);
    expect(desktopEvents).toBeInstanceOf(NoopEventSubstrate);
    expect(desktopEvents.engine).toBe("macos-app");
  });
});

describe("ConsoleBuffer.attachEvents", () => {
  it("ingests console and error events through EventSubstrate with secret masking", () => {
    const { page, pageEmitter } = makeFakePage();
    const sub = new PlaywrightEventSubstrate(page, "chromium", "context");
    const buf = new ConsoleBuffer();
    const secrets = new SecretRegistry();
    secrets.register({ name: "TOKEN", value: "top-secret-xyz" });
    buf.setSecrets(secrets);

    const unsub = buf.attachEvents(sub);
    expect(pageEmitter.listenerCount("dialog")).toBe(0);

    const before = Date.now() - 1;
    pageEmitter.emit("console", { type: () => "warn", text: () => "leaked top-secret-xyz" });
    pageEmitter.emit("pageerror", new Error("failed with top-secret-xyz"));
    pageEmitter.emit("framenavigated", { url: () => "https://ignored.test/" });

    expect(buf.recent(10).map((m) => ({ type: m.type, text: m.text }))).toEqual([
      { type: "warning", text: "leaked <TOKEN>" },
    ]);
    expect(buf.pageErrorsSince(before)).toEqual(["failed with <TOKEN>"]);

    unsub();
    pageEmitter.emit("console", { type: () => "log", text: () => "after-unsub" });
    expect(buf.recent(10)).toHaveLength(1);
  });
});
