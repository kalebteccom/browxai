import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { CDPSession, Page } from "playwright-core";
import { BROWX_PAGE_STUB } from "./browx-page.js";
import { HUMAN_CONTROL_BUILD_FN } from "./human-control-build-page.js";
import { HUMAN_CONTROL_COUNTDOWN_FN } from "./human-control-countdown-page.js";
import { HUMAN_CONTROL_GUARD_FN } from "./human-control-guard-page.js";
import { HUMAN_CONTROL_FN } from "./human-control-page.js";
import { HUMAN_CONTROL_CSS } from "./human-control-style.js";
import { controlShown, mintControlTag } from "./human-control-filter.js";
import { HumanControl, withHumanControlHidden } from "./human-control.js";
import type { HumanControlSpec, HumanControlState } from "./human-control-types.js";
import type { DetectionOutcome, PendingDetection } from "./human-detection.js";

function makeSpec(ticket: string, overrides: Partial<HumanControlSpec> = {}): HumanControlSpec {
  return {
    tag: mintControlTag(),
    kind: "acknowledge",
    prompt: "Secret prompt text",
    choices: ["A", "B"],
    secret: false,
    ticket,
    token: `tok-${ticket}`,
    strings: {
      region: "Human control",
      brand: "browxai",
      cue: "maple 🦊 42",
      title: "Action needed",
      done: "Done",
      cancel: "Cancel",
      yes: "Yes",
      no: "No",
      ok: "Send answer",
      choice: "Choose one",
      pick: "Pick an option",
      omitted: "",
      field: "Answer",
      notice: "Notice",
      clickAgain: "Click again",
      sent: "Sent",
      inert: "Blocked by page dialog",
      notYet: "Not yet",
      countdown: "Continuing in {seconds} s.",
    },
    css: HUMAN_CONTROL_CSS,
    armMs: 0,
    settleMs: 0,
    countdownMs: 3000,
    ...overrides,
  };
}

class FakeCdp extends EventEmitter {
  calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
  handler: (
    method: string,
    params: Record<string, unknown> | undefined,
  ) => Promise<Record<string, unknown>> | Record<string, unknown> = () => ({});

  async send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.calls.push({ method, params });
    return await this.handler(method, params);
  }
}

class FakePage extends EventEmitter {}

interface FakeElement {
  tagName: string;
  className: string;
  attrs: Map<string, string>;
  children: FakeElement[];
  parentNode: FakeElement | null;
  parentElement: FakeElement | null;
  hidden: boolean;
  disabled: boolean;
  value: string;
  textContent: string;
  isConnected: boolean;
  listeners: Map<string, Array<(e: unknown) => void>>;
  style: { setProperty: () => void; removeProperty: () => void };
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  getAttributeNames: () => string[];
  removeAttribute: (k: string) => void;
  append: (...nodes: FakeElement[]) => void;
  appendChild: (node: FakeElement) => void;
  remove: () => void;
  matches: (sel: string) => boolean;
  showPopover: () => void;
  hidePopover: () => void;
  closest: (sel: string) => FakeElement | null;
  querySelector: (sel: string) => FakeElement | null;
  querySelectorAll: (sel: string) => FakeElement[];
  getBoundingClientRect: () => { x: number; y: number; width: number; height: number };
  addEventListener: (type: string, fn: (e: unknown) => void) => void;
  removeEventListener: (type: string, fn: (e: unknown) => void) => void;
  attachShadow: () => FakeShadowRoot;
  shadowRootRef: FakeShadowRoot | null;
}

interface FakeShadowRoot {
  children: FakeElement[];
  adoptedStyleSheets: unknown[];
  activeElement: FakeElement | null;
  append: (...nodes: FakeElement[]) => void;
  querySelector: (sel: string) => FakeElement | null;
  querySelectorAll: (sel: string) => FakeElement[];
  elementFromPoint: () => FakeElement | null;
  addEventListener: (type: string, fn: (e: unknown) => void) => void;
  removeEventListener: (type: string, fn: (e: unknown) => void) => void;
}

function makeFakeEl(tagName: string): FakeElement {
  let open = false;
  const el: FakeElement = {
    tagName: tagName.toLowerCase(),
    className: "",
    attrs: new Map(),
    children: [],
    parentNode: null,
    parentElement: null,
    hidden: false,
    disabled: false,
    value: "",
    textContent: "",
    isConnected: true,
    listeners: new Map(),
    style: {
      setProperty() {
        throw new Error("inline style mutation should not be used");
      },
      removeProperty() {
        throw new Error("inline style mutation should not be used");
      },
    },
    setAttribute(k, v) {
      el.attrs.set(k, v);
      if (k === "disabled") el.disabled = true;
    },
    getAttribute(k) {
      return el.attrs.has(k) ? el.attrs.get(k)! : null;
    },
    getAttributeNames() {
      return [...el.attrs.keys()];
    },
    removeAttribute(k) {
      el.attrs.delete(k);
      if (k === "disabled") el.disabled = false;
    },
    append(...nodes) {
      for (const n of nodes) el.appendChild(n);
    },
    appendChild(node) {
      node.parentNode = el;
      node.parentElement = el;
      el.children.push(node);
    },
    remove() {
      el.isConnected = false;
      if (el.parentNode) {
        el.parentNode.children = el.parentNode.children.filter((c) => c !== el);
        el.parentNode = null;
        el.parentElement = null;
      }
    },
    matches(sel) {
      return sel === ":popover-open" && open;
    },
    showPopover() {
      open = true;
    },
    hidePopover() {
      open = false;
    },
    closest(sel) {
      let cur: FakeElement | null = el;
      while (cur) {
        if (matchesSel(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelector(sel) {
      return walk(el.children).find((n) => matchesSel(n, sel)) ?? null;
    },
    querySelectorAll(sel) {
      return walk(el.children).filter((n) => matchesSel(n, sel));
    },
    getBoundingClientRect: () => ({ x: 10, y: 10, width: 320, height: 200 }),
    addEventListener(type, fn) {
      const list = el.listeners.get(type) ?? [];
      list.push(fn);
      el.listeners.set(type, list);
    },
    removeEventListener(type, fn) {
      el.listeners.set(
        type,
        (el.listeners.get(type) ?? []).filter((f) => f !== fn),
      );
    },
    shadowRootRef: null,
    attachShadow() {
      const root: FakeShadowRoot = {
        children: [],
        adoptedStyleSheets: [],
        activeElement: null,
        append(...nodes) {
          root.children.push(...nodes);
        },
        querySelector(sel) {
          return walk(root.children).find((n) => matchesSel(n, sel)) ?? null;
        },
        querySelectorAll(sel) {
          return walk(root.children).filter((n) => matchesSel(n, sel));
        },
        elementFromPoint: () => null,
        addEventListener() {},
        removeEventListener() {},
      };
      el.shadowRootRef = root;
      return root;
    },
  };
  return el;
}

function walk(nodes: FakeElement[]): FakeElement[] {
  const out: FakeElement[] = [];
  for (const n of nodes) {
    out.push(n);
    out.push(...walk(n.children));
  }
  return out;
}

function matchesSel(el: FakeElement, sel: string): boolean {
  if (sel === "button, input, select") {
    return el.tagName === "button" || el.tagName === "input" || el.tagName === "select";
  }
  if (sel.startsWith(".")) {
    return el.className.split(/\s+/).includes(sel.slice(1));
  }
  const attr = /^\[([a-z-]+)(?:="([^"]*)")?\]$/.exec(sel);
  if (attr) {
    if (!el.attrs.has(attr[1]!)) return false;
    return attr[2] === undefined || el.attrs.get(attr[1]!) === attr[2];
  }
  return el.tagName === sel;
}

describe("browx-page stub hint", () => {
  it("documents exact ticket parameters and order", () => {
    expect(BROWX_PAGE_STUB).toContain("__browx.proceed(ticket)");
    expect(BROWX_PAGE_STUB).toContain("confirm(true|false, ticket)");
    expect(BROWX_PAGE_STUB).toContain("choose(idx, ticket)");
    expect(BROWX_PAGE_STUB).toContain("input(text, ticket)");
    expect(BROWX_PAGE_STUB).toContain("abort(reason, ticket)");
    expect(BROWX_PAGE_STUB).not.toContain("does not answer anything");
    expect(BROWX_PAGE_STUB).not.toContain('from \\"top\\"');
  });
});

describe("human-control-style", () => {
  it("reserves 2 lines for status and defines data-suspended, safe areas, dvh, forced-colors", () => {
    expect(HUMAN_CONTROL_CSS).toContain("min-height: 2.8em;");
    expect(HUMAN_CONTROL_CSS).toContain(".panel[data-suspended] { display: none !important; }");
    expect(HUMAN_CONTROL_CSS).toContain("env(safe-area-inset-left)");
    expect(HUMAN_CONTROL_CSS).toContain("env(safe-area-inset-right)");
    expect(HUMAN_CONTROL_CSS).toContain("calc(100dvh - 32px)");
    expect(HUMAN_CONTROL_CSS).toContain("@media (forced-colors: active)");
    expect(HUMAN_CONTROL_CSS).toContain("font-variant-numeric: tabular-nums;");
    expect(HUMAN_CONTROL_CSS).toContain("border-radius: 12px;");
    expect(HUMAN_CONTROL_CSS).toContain("border-radius: 11px 11px 0 0;");
    expect(HUMAN_CONTROL_CSS).toContain("background-clip: padding-box;");
    expect(HUMAN_CONTROL_CSS).toContain("background-color: #ffffff;");
    expect(HUMAN_CONTROL_CSS).toContain("background-color: #1f1f1f;");
    expect(HUMAN_CONTROL_CSS).toContain("padding: 0 12px;");
    expect(HUMAN_CONTROL_CSS).toContain(".brand, .notice { color: #4d4d4d; }");
    expect(HUMAN_CONTROL_CSS).toContain(".brand, .notice { color: #c4c4c4; }");
    expect(HUMAN_CONTROL_CSS).toContain("gap: 12px;");
  });
});

describe("human-control-guard-page", () => {
  it("registers focus/blur/pageshow/resize in capture phase and qualifies window metrics", () => {
    const src = HUMAN_CONTROL_GUARD_FN.toString();
    expect(src).toContain("window.screenX");
    expect(src).toContain("window.screenY");
    expect(src).toContain("window.innerWidth");
    expect(src).toContain("window.innerHeight");
    const added: Array<{ type: string; capture: boolean | undefined }> = [];
    const saved = {
      window: (globalThis as Record<string, unknown>).window,
      document: (globalThis as Record<string, unknown>).document,
      guard: (globalThis as Record<string, unknown>).__browxGuard,
    };
    const fakeWin: Record<string, unknown> = {
      addEventListener(type: string, _fn: unknown, capture?: boolean) {
        added.push({ type, capture });
      },
      screenX: 1,
      screenY: 2,
      innerWidth: 800,
      innerHeight: 600,
    };
    fakeWin.top = fakeWin;
    (globalThis as Record<string, unknown>).window = fakeWin;
    (globalThis as Record<string, unknown>).document = { addEventListener() {} };
    delete (globalThis as Record<string, unknown>).__browxGuard;
    try {
      const g = HUMAN_CONTROL_GUARD_FN();
      for (const t of ["focus", "blur", "pageshow", "resize"]) {
        expect(added.find((a) => a.type === t)?.capture).toBe(true);
      }
      g.poll();
      expect(g.rearmedAt()).toBe(-Infinity);
    } finally {
      (globalThis as Record<string, unknown>).window = saved.window;
      (globalThis as Record<string, unknown>).document = saved.document;
      (globalThis as Record<string, unknown>).__browxGuard = saved.guard;
    }
  });
});

describe("human-control-countdown-page", () => {
  it("avoids double period and skips setInterval when ms <= 0", () => {
    let intervals = 0;
    const saved = {
      window: (globalThis as Record<string, unknown>).window,
      cd: (globalThis as Record<string, unknown>).__browxCountdown,
    };
    (globalThis as Record<string, unknown>).window = {
      setInterval() {
        intervals++;
        return 1;
      },
      clearInterval() {},
    };
    delete (globalThis as Record<string, unknown>).__browxCountdown;
    try {
      const cd = HUMAN_CONTROL_COUNTDOWN_FN();
      const status = makeFakeEl("p");
      const notyet = makeFakeEl("button");
      const root = { querySelector: () => notyet } as unknown as ShadowRoot;
      cd.start(root, status as unknown as HTMLElement, "Continuing in {seconds} s.", 0);
      expect(intervals).toBe(0);
      cd.note("Blocked");
      expect(status.textContent).toBe("Continuing in 0 s. Blocked");
    } finally {
      (globalThis as Record<string, unknown>).window = saved.window;
      (globalThis as Record<string, unknown>).__browxCountdown = saved.cd;
    }
  });
});

describe("human-control-build-page", () => {
  it("sets aria-label on chrome controls only, never on cue, prompt, or choice buttons", () => {
    const saved = {
      document: (globalThis as Record<string, unknown>).document,
      build: (globalThis as Record<string, unknown>).__browxBuild,
      sheet: (globalThis as Record<string, unknown>).CSSStyleSheet,
    };
    (globalThis as Record<string, unknown>).document = { createElement: makeFakeEl };
    delete (globalThis as Record<string, unknown>).__browxBuild;
    delete (globalThis as Record<string, unknown>).CSSStyleSheet;
    try {
      const build = HUMAN_CONTROL_BUILD_FN();
      const nodes = build(makeSpec("t1", { kind: "choose", choices: ["First", "Second"] }));
      const root = nodes.root as unknown as FakeShadowRoot;
      const all = walk(root.children);
      expect(all.find((e) => e.className === "cue")?.getAttribute("aria-label")).toBeNull();
      expect(all.find((e) => e.className === "prompt")?.getAttribute("aria-label")).toBeNull();
      expect(
        all.find((e) => e.getAttribute("data-act") === "choice")?.getAttribute("aria-label"),
      ).toBeNull();
      expect(
        all.find((e) => e.getAttribute("data-act") === "cancel")?.getAttribute("aria-label"),
      ).toBe("Cancel");
      const nodesLong = build(makeSpec("t2", { kind: "choose", choices: ["A", "B", "C", "D"] }));
      expect((nodesLong.select as unknown as FakeElement).getAttribute("aria-label")).toBe(
        "Choose one",
      );
    } finally {
      (globalThis as Record<string, unknown>).document = saved.document;
      (globalThis as Record<string, unknown>).__browxBuild = saved.build;
      (globalThis as Record<string, unknown>).CSSStyleSheet = saved.sheet;
    }
  });
});

describe("human-control-page", () => {
  it("guards foreign countdown-end, missing __browx, empty select, inert copy, and data-suspended", () => {
    const g = globalThis as Record<string, unknown>;
    const saved = {
      window: g.window,
      document: g.document,
      MutationObserver: g.MutationObserver,
      IntersectionObserver: g.IntersectionObserver,
      MouseEvent: g.MouseEvent,
      requestAnimationFrame: g.requestAnimationFrame,
      getComputedStyle: g.getComputedStyle,
      __browxControl: g.__browxControl,
      __browxControlHost: g.__browxControlHost,
      __browxBuild: g.__browxBuild,
      __browxCountdown: g.__browxCountdown,
      __browxGuard: g.__browxGuard,
      __browx: g.__browx,
    };
    const winListeners = new Map<string, Array<(e: unknown) => void>>();
    const timers: Array<() => void> = [];
    const html = makeFakeEl("html");
    let currentHost: FakeElement | null = null;
    let cdStops = 0;
    let cdStarts = 0;
    let inertNow = false;
    class FakeMouseEvent {
      target: unknown;
      isTrusted = true;
      detail = 1;
      clientX = 1;
      clientY = 1;
      constructor(target: unknown) {
        this.target = target;
      }
    }
    const refs: { lastTick?: () => void; ioCb?: (entries: unknown[]) => void } = {};
    const fakeWin: Record<string, unknown> = {
      addEventListener(type: string, fn: (e: unknown) => void) {
        const list = winListeners.get(type) ?? [];
        list.push(fn);
        winListeners.set(type, list);
      },
      setInterval: (fn: () => void) => {
        refs.lastTick = fn;
        return 1;
      },
      clearInterval: () => {},
      setTimeout(fn: () => void) {
        timers.push(fn);
        return timers.length;
      },
    };
    fakeWin.top = fakeWin;
    g.window = fakeWin;
    g.document = {
      documentElement: html,
      createElement: makeFakeEl,
      querySelector: (s: string) => (s === ":modal" && inertNow ? {} : null),
      elementsFromPoint: () => (currentHost ? [currentHost] : []),
    };
    g.MutationObserver = class {
      observe() {}
      disconnect() {}
    };
    g.IntersectionObserver = class {
      constructor(cb: (entries: unknown[]) => void) {
        refs.ioCb = cb;
      }
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    };
    g.MouseEvent = FakeMouseEvent;
    g.requestAnimationFrame = (cb: () => void) => cb();
    g.getComputedStyle = () => ({ display: "grid" });
    delete g.__browxControl;
    delete g.__browxControlHost;
    delete g.__browxBuild;
    delete g.__browx;
    g.__browxCountdown = {
      start() {
        cdStarts++;
      },
      note() {
        return false;
      },
      stop() {
        cdStops++;
      },
    };
    g.__browxGuard = {
      bind() {},
      rearmedAt: () => -Infinity,
      poll() {},
      pointer: () => "",
      keyboard: () => "",
      dwell: () => ({ hover: "", hoverMs: 0, focusMs: 0 }),
    };
    try {
      HUMAN_CONTROL_BUILD_FN();
      const spec = makeSpec("ticket-1", { kind: "acknowledge" });
      HUMAN_CONTROL_FN("show", spec);
      currentHost = (g.__browxControlHost as () => FakeElement)();
      const root = currentHost.shadowRootRef!;
      const panel = root.querySelector(".panel")!;
      const status = root.querySelector(".status")!;
      const doneBtn = root.querySelector('[data-act="done"]')!;

      // pause() toggles data-suspended without touching inline style
      HUMAN_CONTROL_FN("suspend");
      expect(panel.getAttribute("data-suspended")).toBe("");
      HUMAN_CONTROL_FN("resume");
      expect(panel.getAttribute("data-suspended")).toBeNull();

      // Foreign ticket countdown-end must not call stop()
      cdStops = 0;
      HUMAN_CONTROL_FN("countdown-end", makeSpec("foreign-ticket"));
      expect(cdStops).toBe(0);

      // Own countdown starts normally
      HUMAN_CONTROL_FN("countdown", spec);
      expect(cdStarts).toBe(1);

      // Mark visible, then test missing __browx in settle()
      refs.ioCb!([{ isIntersecting: true, intersectionRatio: 1, isVisible: true }]);
      root.elementFromPoint = () => doneBtn;
      for (const fn of winListeners.get("click") ?? []) fn(new FakeMouseEvent(currentHost));
      timers.pop()!();
      const afterMissing = HUMAN_CONTROL_FN("state");
      expect(afterMissing.sent).toBe(false);
      expect(afterMissing.refused).toBe(1);
      expect(afterMissing.notice).toBe("no-channel");
      expect(doneBtn.disabled).toBe(false);
      expect(status.textContent).toBe(spec.strings.clickAgain);

      // Inert refusal shows strings.inert
      inertNow = true;
      const inertSpec = makeSpec("ticket-inert");
      HUMAN_CONTROL_FN("show", inertSpec);
      currentHost = (g.__browxControlHost as () => FakeElement)();
      const inertRoot = currentHost.shadowRootRef!;
      const inertBtn = inertRoot.querySelector('[data-act="done"]')!;
      const inertStatus = inertRoot.querySelector(".status")!;
      inertRoot.elementFromPoint = () => inertBtn;
      refs.ioCb!([{ isIntersecting: true, intersectionRatio: 1, isVisible: true }]);
      // Run captured setInterval tick so st.inert becomes true
      refs.lastTick!();
      for (const fn of winListeners.get("click") ?? []) fn(new FakeMouseEvent(currentHost));
      expect(inertStatus.textContent).toBe(inertSpec.strings.inert);
      expect(HUMAN_CONTROL_FN("state").notice).toBe("inert");
      inertNow = false;

      // Empty <select> value does not emit index 0
      const chooseSpec = makeSpec("ticket-choose", {
        kind: "choose",
        choices: ["A", "B", "C", "D"],
      });
      HUMAN_CONTROL_FN("show", chooseSpec);
      currentHost = (g.__browxControlHost as () => FakeElement)();
      const chooseRoot = currentHost.shadowRootRef!;
      const okBtn = chooseRoot.querySelector('[data-act="ok"]')!;
      const select = chooseRoot.querySelector("select")!;
      okBtn.removeAttribute("disabled");
      select.value = "";
      refs.ioCb!([{ isIntersecting: true, intersectionRatio: 1, isVisible: true }]);
      chooseRoot.elementFromPoint = () => okBtn;
      for (const fn of winListeners.get("click") ?? []) fn(new FakeMouseEvent(currentHost));
      expect(HUMAN_CONTROL_FN("state").sent).toBe(false);
    } finally {
      Object.assign(g, saved);
    }
  });
});

describe("HumanControl server side", () => {
  it("unwatch is idempotent, checks cdp identity, and removes listeners and doc script", async () => {
    const hc = new HumanControl("browxai-test");
    const page = new FakePage();
    const cdp = new FakeCdp();
    const wrongCdp = new FakeCdp();
    let resolveAdd!: (v: Record<string, unknown>) => void;
    cdp.handler = (method) => {
      if (method === "Page.addScriptToEvaluateOnNewDocument") {
        return new Promise((r) => {
          resolveAdd = r;
        });
      }
      return {};
    };
    hc.watch(page as unknown as Page, cdp as unknown as CDPSession);
    expect(cdp.listenerCount("Runtime.executionContextCreated")).toBe(1);
    expect(page.listenerCount("close")).toBe(1);

    hc.unwatch(page as unknown as Page, wrongCdp as unknown as CDPSession);
    expect(cdp.listenerCount("Runtime.executionContextCreated")).toBe(1);

    hc.unwatch(page as unknown as Page, cdp as unknown as CDPSession);
    hc.unwatch(page as unknown as Page, cdp as unknown as CDPSession);
    expect(cdp.listenerCount("Runtime.executionContextCreated")).toBe(0);
    expect(cdp.listenerCount("Runtime.executionContextDestroyed")).toBe(0);
    expect(cdp.listenerCount("Runtime.executionContextsCleared")).toBe(0);
    expect(cdp.listenerCount("Page.frameNavigated")).toBe(0);
    expect(page.listenerCount("close")).toBe(0);

    // Script resolving after unwatch is removed immediately
    resolveAdd({ identifier: "doc-1" });
    await Promise.resolve();
    await Promise.resolve();
    expect(
      cdp.calls.some(
        (c) =>
          c.method === "Page.removeScriptToEvaluateOnNewDocument" &&
          c.params?.identifier === "doc-1",
      ),
    ).toBe(true);
    await hc.dispose();
  });

  it("aborts draw registration if spec changes during await and cleans up hide/dispose", async () => {
    const hc = new HumanControl("browxai-test");
    const page = new FakePage();
    const cdp = new FakeCdp();
    const spec1 = makeSpec("s1");
    let resolveDesc!: (v: Record<string, unknown>) => void;
    cdp.handler = (method, params) => {
      if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: "s-id" };
      if (method === "Runtime.callFunctionOn") {
        if (params?.arguments) {
          return {
            result: {
              value: {
                top: true,
                shown: true,
                armed: true,
                visible: true,
                sent: false,
                gaveUp: false,
                tampered: 0,
                refused: 0,
                notice: "",
                hidden: 0,
                tag: spec1.tag,
                styled: true,
                inert: false,
                hover: "",
                hoverMs: 0,
                focusMs: 0,
              } satisfies HumanControlState,
            },
          };
        }
        return { result: { objectId: "obj-1" } };
      }
      if (method === "DOM.describeNode") {
        return new Promise((r) => {
          resolveDesc = r;
        });
      }
      return {};
    };
    hc.watch(page as unknown as Page, cdp as unknown as CDPSession);
    cdp.emit("Runtime.executionContextCreated", {
      context: { id: 1, name: "browxai-test", auxData: { type: "isolated", frameId: "f1" } },
    });
    const shown = hc.show(spec1);
    for (let i = 0; i < 20 && !resolveDesc; i++) await Promise.resolve();
    expect(Boolean(resolveDesc)).toBe(true);
    await shown.hide();
    resolveDesc({ node: { backendNodeId: 99, localName: spec1.tag } });
    await new Promise((r) => setTimeout(r, 10));
    expect(controlShown()).toBe(false);
    await hc.dispose();
  });

  it("countdown keeps a replacement entry when the earlier outcome resolves", async () => {
    const hc = new HumanControl("browxai-test");
    const page = new FakePage();
    const cdp = new FakeCdp();
    const spec = makeSpec("cd-ticket");
    cdp.handler = (method, params) => {
      if (method === "Runtime.callFunctionOn") {
        if (params?.arguments) {
          return { result: { value: { top: true, shown: true } } };
        }
        return { result: { objectId: "obj-cd" } };
      }
      if (method === "DOM.describeNode")
        return { node: { backendNodeId: 55, localName: spec.tag } };
      return {};
    };
    hc.watch(page as unknown as Page, cdp as unknown as CDPSession);
    cdp.emit("Runtime.executionContextCreated", {
      context: { id: 1, name: "browxai-test", auxData: { type: "isolated", frameId: "f1" } },
    });
    hc.show(spec);
    await new Promise((r) => setTimeout(r, 10));

    let resolve1!: (o: DetectionOutcome) => void;
    let resolve2!: (o: DetectionOutcome) => void;
    let veto1 = 0;
    let veto2 = 0;
    const p1: PendingDetection = {
      ticket: spec.ticket,
      detected: { rule: "auto", url: "https://example.test/" },
      countdownMs: 3000,
      veto: () => {
        veto1++;
      },
      outcome: new Promise<DetectionOutcome>((r) => {
        resolve1 = r;
      }),
    };
    const p2: PendingDetection = {
      ticket: spec.ticket,
      detected: { rule: "auto", url: "https://example.test/" },
      countdownMs: 3000,
      veto: () => {
        veto2++;
      },
      outcome: new Promise<DetectionOutcome>((r) => {
        resolve2 = r;
      }),
    };
    expect(hc.countdown(p1)).toBe(true);
    expect(hc.countdown(p2)).toBe(true);
    resolve1("completed");
    await Promise.resolve();
    hc.veto(spec.ticket);
    expect(veto1).toBe(0);
    expect(veto2).toBe(1);
    resolve2("completed");
    await hc.dispose();
  });

  it("withHumanControlHidden awaits in-flight suspend and resets on suspend error", async () => {
    const hc = new HumanControl("browxai-test");
    const page = new FakePage();
    const cdp = new FakeCdp();
    const spec = makeSpec("hid-ticket");
    const order: string[] = [];
    let releaseSuspend!: () => void;
    let failSuspend = true;
    cdp.handler = (method, params) => {
      const args = params?.arguments;
      if (method === "Runtime.callFunctionOn" && Array.isArray(args)) {
        const op = (args[0] as { value: string }).value;
        if (op === "suspend") {
          order.push("suspend-start");
          if (failSuspend) {
            failSuspend = false;
            return new Promise((_r, rej) => setTimeout(() => rej(new Error("boom")), 5));
          }
          return new Promise((r) => {
            releaseSuspend = () => {
              order.push("suspend-end");
              r({});
            };
          });
        }
        if (op === "resume") order.push("resume");
      }
      return {};
    };
    hc.watch(page as unknown as Page, cdp as unknown as CDPSession);
    cdp.emit("Runtime.executionContextCreated", {
      context: { id: 1, name: "browxai-test", auxData: { type: "isolated", frameId: "f1" } },
    });
    hc.show(spec);

    // First, verify a failing run() still decrements hiddenFor and resumes cleanly
    const origRun = hc.run.bind(hc);
    let throwOnce = true;
    hc.run = async (p, op) => {
      if (op === "suspend" && throwOnce) {
        throwOnce = false;
        throw new Error("suspend-fail");
      }
      return origRun(p, op);
    };
    await expect(withHumanControlHidden(page as unknown as Page, async () => "x")).rejects.toThrow(
      "suspend-fail",
    );
    expect(order).toContain("resume");

    order.length = 0;
    failSuspend = false;
    const c1 = withHumanControlHidden(page as unknown as Page, async () => {
      order.push("cap1");
      return 1;
    });
    const c2 = withHumanControlHidden(page as unknown as Page, async () => {
      order.push("cap2");
      return 2;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual(["suspend-start"]);
    releaseSuspend();
    expect(await Promise.all([c1, c2])).toEqual([1, 2]);
    expect(order.indexOf("suspend-end")).toBeLessThan(order.indexOf("cap1"));
    expect(order.indexOf("suspend-end")).toBeLessThan(order.indexOf("cap2"));
    expect(order[order.length - 1]).toBe("resume");
    await hc.dispose();
  });

  it("hide ignores missing stack entry and pollAll stays single-flight and forgets gaveUp host", async () => {
    const hc = new HumanControl("browxai-test");
    const page = new FakePage();
    const cdp = new FakeCdp();
    const spec1 = makeSpec("h1");
    const spec2 = makeSpec("h2");
    let stateCalls = 0;
    let releaseState!: () => void;
    cdp.handler = (method, params) => {
      if (method === "Runtime.callFunctionOn") {
        const args = params?.arguments;
        if (Array.isArray(args)) {
          const op = (args[0] as { value: string }).value;
          if (op === "state") {
            stateCalls++;
            return new Promise((r) => {
              releaseState = () => r({ result: { value: { top: true, gaveUp: true } } });
            });
          }
          return { result: { value: { top: true, shown: true } } };
        }
        return { result: { objectId: "obj-p" } };
      }
      if (method === "DOM.describeNode")
        return { node: { backendNodeId: 88, localName: spec2.tag } };
      return {};
    };
    hc.watch(page as unknown as Page, cdp as unknown as CDPSession);
    cdp.emit("Runtime.executionContextCreated", {
      context: { id: 1, name: "browxai-test", auxData: { type: "isolated", frameId: "f1" } },
    });

    const s1 = hc.show(spec1);
    await hc.dispose();
    // After dispose cleared stack, show spec2 and call stale s1.hide() — must not touch spec2
    hc.watch(page as unknown as Page, cdp as unknown as CDPSession);
    cdp.emit("Runtime.executionContextCreated", {
      context: { id: 1, name: "browxai-test", auxData: { type: "isolated", frameId: "f1" } },
    });
    hc.show(spec2);
    await s1.hide();
    expect(hc.vouches(spec2.token, spec2.ticket)).toBe(true);

    // Wait for draw to register host 88
    await new Promise((r) => setTimeout(r, 10));
    expect(controlShown()).toBe(true);

    // Invoke private pollAll twice concurrently — only one state call should run
    const pollAll = (hc as unknown as { pollAll: () => Promise<void> }).pollAll.bind(hc);
    const p1 = pollAll();
    const p2 = pollAll();
    expect(stateCalls).toBe(1);
    releaseState();
    await Promise.all([p1, p2]);
    expect(controlShown()).toBe(false);
    await hc.dispose();
  });

  it("stale pollAll state response for spec1 does not forget spec2 host", async () => {
    const hc = new HumanControl("browxai-test");
    const page = new FakePage();
    const cdp = new FakeCdp();
    const spec1 = makeSpec("stale-1");
    const spec2 = makeSpec("live-2");
    let activeTag = spec1.tag;
    let stateCalls = 0;
    let releaseStaleState!: () => void;
    cdp.handler = (method, params) => {
      if (method === "Runtime.callFunctionOn") {
        const args = params?.arguments;
        if (Array.isArray(args)) {
          const op = (args[0] as { value: string }).value;
          if (op === "state") {
            stateCalls++;
            return new Promise((r) => {
              releaseStaleState = () => r({ result: { value: { top: true, gaveUp: true } } });
            });
          }
          return { result: { value: { top: true, shown: true } } };
        }
        return { result: { objectId: "obj-live" } };
      }
      if (method === "DOM.describeNode") {
        return { node: { backendNodeId: 77, localName: activeTag } };
      }
      return {};
    };
    hc.watch(page as unknown as Page, cdp as unknown as CDPSession);
    cdp.emit("Runtime.executionContextCreated", {
      context: { id: 1, name: "browxai-test", auxData: { type: "isolated", frameId: "f1" } },
    });

    const s1 = hc.show(spec1);
    await new Promise((r) => setTimeout(r, 10));
    expect(controlShown()).toBe(true);

    const pollAll = (hc as unknown as { pollAll: () => Promise<void> }).pollAll.bind(hc);
    const stalePoll = pollAll();
    expect(stateCalls).toBe(1);

    // Transition to spec2 so spec2's host is registered on the same context/backendNodeId
    activeTag = spec2.tag;
    hc.show(spec2);
    await s1.hide();
    await new Promise((r) => setTimeout(r, 10));
    expect(controlShown()).toBe(true);
    expect(hc.vouches(spec2.token, spec2.ticket)).toBe(true);

    // Resolving spec1's stale gaveUp state must not unfilter or disturb spec2
    releaseStaleState();
    await stalePoll;
    expect(controlShown()).toBe(true);
    expect(hc.vouches(spec2.token, spec2.ticket)).toBe(true);
    const pending2: PendingDetection = {
      ticket: spec2.ticket,
      detected: { rule: "auto", url: "https://example.test/" },
      countdownMs: 3000,
      veto: () => {},
      outcome: new Promise<DetectionOutcome>(() => {}),
    };
    expect(hc.countdown(pending2)).toBe(true);

    await hc.dispose();
    expect(controlShown()).toBe(false);
  });
});
