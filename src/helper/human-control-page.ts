/// <reference lib="dom" />
// The in-page control for `await_human` (RFC 0029, pillar 1).
//
// `HUMAN_CONTROL_FN` runs in the session's isolated world (`browxai-<random>`),
// never in the page's main world. The page shares the DOM with it and nothing
// else: not its listeners, not its state, not the `__browx` helper it answers
// through. It draws one host element with a random tag in the top layer
// (`popover="manual"`), holding a closed shadow root, and only while a prompt is
// pending. The server calls it with `Runtime.callFunctionOn` (`show`, `hide`,
// `suspend`, `resume`, `state`) right after `HUMAN_CONTROL_GUARD_FN`, and the
// bridge registers both at document start (`boot`), so their window capture
// listeners come before any page script's.
//
// A click answers only when all of these hold:
//
//   1. `isTrusted`. Page JS cannot make a trusted event: `host.click()`,
//      `dispatchEvent` and synthetic key events all arrive untrusted.
//   2. The control is armed: `armMs` passed since it was last shown, moved,
//      resized, re-added or seen again after being hidden, and since the guard
//      last saw the window change (focus, blur, visibility, a move).
//   3. Chromium's occlusion-aware IntersectionObserver (`trackVisibility`) last
//      reported the whole panel visible, a pointer click's hit test lands on
//      the host first, and the guard accepts the press: down, up and click on
//      the one button the pointer rested on for `armMs`, or a key on the button
//      focus reached `armMs` earlier.
//   4. After `settleMs` and two frames the observer has not reported the panel
//      hidden and the guard has not re-armed since the click, so a cover or a
//      window flashed in just before the click is caught once the observer's
//      own delay has passed.
//
// The page cannot restyle it: the stylesheet's `:host` rules are `!important`,
// and in the cascade an important rule from inside the shadow tree beats the
// page's. A page that fights it (20 changes in 10 s) makes it give up: it
// comes down and refuses every click for the rest of that prompt.
//
// Everything the function needs is declared inside it. Only its source crosses
// the CDP boundary, so a module-scope helper would be undefined in the page.
// The uppercase `*_FN` name carries the page-function lint exemptions.

import type { HumanControlGuard } from "./human-control-guard-page.js";
import type { HumanControlOp, HumanControlSpec, HumanControlState } from "./human-control-types.js";

/** The shown host element, for the server to resolve its node identity. */
export const HUMAN_CONTROL_HOST_FN = function (): Element | null {
  const g = globalThis as unknown as { __browxControlHost?: () => Element | null };
  return typeof g.__browxControlHost === "function" ? g.__browxControlHost() : null;
};

export const HUMAN_CONTROL_FN = function (
  op: HumanControlOp,
  spec?: HumanControlSpec,
): HumanControlState {
  interface Helper {
    proceed(ticket: string): void;
    confirm(yes: boolean, ticket: string): void;
    choose(index: number, ticket: string): void;
    input(text: string, ticket: string): void;
    abort(reason: string, ticket: string): void;
  }
  interface Act {
    act: string;
    index: number;
    text: string;
  }
  interface St {
    top: boolean;
    spec: HumanControlSpec | null;
    host: HTMLElement | null;
    root: ShadowRoot | null;
    panel: HTMLElement | null;
    status: HTMLElement | null;
    field: HTMLInputElement | null;
    select: HTMLSelectElement | null;
    armedAt: number;
    rect: string;
    visible: boolean;
    hiddenSeq: number;
    tamper: number[];
    gaveUp: boolean;
    gaveUpTicket: string;
    inert: boolean;
    sent: boolean;
    suspended: boolean;
    refused: number;
    notice: string;
    io: IntersectionObserver | null;
    mo: MutationObserver | null;
    timer: number;
    raisedAt: number;
    seen: WeakSet<Event>;
  }
  type Run = (op: HumanControlOp, spec?: HumanControlSpec) => HumanControlState;
  const g = globalThis as unknown as {
    __browxControl?: Run;
    __browxControlHost?: () => Element | null;
    __browx?: Helper;
    __browxGuard?: HumanControlGuard;
  };
  if (typeof g.__browxControl !== "function") g.__browxControl = makeController();
  return g.__browxControl(op, spec);

  function makeController(): Run {
    const st: St = {
      top: window.top === window,
      spec: null,
      host: null,
      root: null,
      panel: null,
      status: null,
      field: null,
      select: null,
      armedAt: Infinity,
      rect: "",
      visible: false,
      hiddenSeq: 0,
      tamper: [],
      gaveUp: false,
      gaveUpTicket: "",
      inert: false,
      sent: false,
      suspended: false,
      refused: 0,
      notice: "",
      io: null,
      mo: null,
      timer: 0,
      raisedAt: -Infinity,
      seen: new WeakSet(),
    };
    if (st.top) {
      window.addEventListener("click", (e) => onClick(st, e), true);
      window.addEventListener("keydown", (e) => onKey(st, e), true);
    }
    g.__browxControlHost = () => st.host;
    return (o, s) => {
      if (st.top) dispatch(st, o, s);
      return report(st);
    };
  }

  function dispatch(st: St, o: HumanControlOp, s: HumanControlSpec | undefined): void {
    if (o === "show" && s) show(st, s);
    else if (o === "hide") teardown(st);
    else if (o === "suspend") pause(st, true);
    else if (o === "resume") pause(st, false);
  }

  function report(st: St): HumanControlState {
    const dwell = g.__browxGuard ? g.__browxGuard.dwell() : { hover: "", hoverMs: 0, focusMs: 0 };
    return {
      top: st.top,
      shown: !!st.host && st.host.isConnected,
      armed: performance.now() >= armedUntil(st),
      visible: st.visible,
      sent: st.sent,
      gaveUp: st.gaveUp,
      tampered: st.tamper.length,
      refused: st.refused,
      notice: st.notice,
      hidden: st.hiddenSeq,
      tag: st.spec && st.host ? st.spec.tag : "",
      styled: !!st.panel && getComputedStyle(st.panel).display === "grid",
      inert: st.inert,
      ...dwell,
    };
  }

  function show(st: St, s: HumanControlSpec): void {
    if (st.gaveUpTicket === s.ticket) return;
    if (st.spec && st.spec.ticket === s.ticket && st.host) {
      ensure(st);
      return;
    }
    teardown(st);
    st.spec = s;
    st.sent = false;
    st.gaveUp = false;
    st.tamper = [];
    st.refused = 0;
    st.notice = "";
    st.visible = false;
    st.armedAt = Infinity;
    build(st, s);
    if (g.__browxGuard) g.__browxGuard.bind(st.host, st.root, s.armMs);
    ensure(st);
    watch(st);
    say(st, s.strings.title);
    moved(st);
  }

  function el(tag: string, cls: string, text?: string): HTMLElement {
    const n = document.createElement(tag);
    n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function button(label: string, act: string, index: number, primary: boolean): HTMLElement {
    const b = el("button", primary ? "primary" : "", label);
    b.setAttribute("type", "button");
    b.setAttribute("data-act", act);
    b.setAttribute("data-index", String(index));
    return b;
  }

  function build(st: St, s: HumanControlSpec): void {
    const host = document.createElement(s.tag);
    const root = host.attachShadow({ mode: "closed" });
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(s.css);
      root.adoptedStyleSheets = [sheet];
    } catch {
      // Unstyled still works: the buttons and the checks do not need the sheet.
    }
    const panel = el("section", "panel");
    panel.setAttribute("role", "region");
    panel.setAttribute("aria-label", s.strings.region);
    const head = el("div", "head");
    head.append(el("p", "brand", s.strings.brand), el("h2", "title", s.strings.title));
    panel.append(head, el("p", "cue", s.strings.cue), el("p", "prompt", s.prompt));
    const status = el("p", "status");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    st.host = host;
    st.root = root;
    st.panel = panel;
    st.status = status;
    st.field = null;
    st.select = null;
    body(st, panel, s);
    panel.append(status);
    root.append(panel);
  }

  function body(st: St, panel: HTMLElement, s: HumanControlSpec): void {
    const row = el("div", "row");
    const t = s.strings;
    if (s.kind === "acknowledge") row.append(button(t.done, "done", 0, true));
    if (s.kind === "confirm")
      row.append(button(t.no, "no", 0, false), button(t.yes, "yes", 0, true));
    if (s.kind === "choose" && s.choices.length <= 3) {
      s.choices.forEach((c, i) => row.append(button(c, "choice", i, i === 0)));
    } else if (s.kind === "choose") {
      panel.append(chooser(st, s));
      row.append(button(t.ok, "ok", 0, true));
    }
    if (s.kind === "input" && !s.secret) {
      panel.append(field(st, t.field), el("p", "notice", t.notice));
      row.append(button(t.ok, "ok", 0, true));
    } else if (s.kind === "input") {
      panel.append(el("p", "notice", t.notice));
    }
    row.append(button(t.cancel, "cancel", 0, false));
    panel.append(row);
  }

  function chooser(st: St, s: HumanControlSpec): HTMLElement {
    const label = el("label", "label", s.strings.choice);
    const select = document.createElement("select");
    s.choices.forEach((c, i) => {
      const o = document.createElement("option");
      o.value = String(i);
      o.textContent = c;
      select.append(o);
    });
    label.append(select);
    st.select = select;
    return label;
  }

  function field(st: St, text: string): HTMLElement {
    const label = el("label", "label", text);
    const input = document.createElement("input");
    input.type = "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    label.append(input);
    st.field = input;
    return label;
  }

  function say(st: St, text: string): void {
    if (st.status) st.status.textContent = text;
  }

  function rearm(st: St): void {
    if (st.spec) st.armedAt = performance.now() + st.spec.armMs;
  }

  /** The later of the control's own arming and the guard's window re-arm. */
  function armedUntil(st: St): number {
    const guard = g.__browxGuard;
    if (!guard || !st.spec) return Infinity;
    return Math.max(st.armedAt, guard.rearmedAt() + st.spec.armMs);
  }

  /** Put the host back as the server drew it: a child of `<html>`, carrying
   *  only `popover="manual"`, open in the top layer. True when anything had to
   *  change, which re-arms the control. */
  function ensure(st: St): boolean {
    const host = st.host;
    const html = document.documentElement;
    if (!st.spec || !host || !html || st.gaveUp) return false;
    let changed = false;
    if (host.parentNode !== html) {
      html.appendChild(host);
      changed = true;
    }
    for (const name of host.getAttributeNames()) {
      if (name === "popover") continue;
      host.removeAttribute(name);
      changed = true;
    }
    if (host.getAttribute("popover") !== "manual") {
      host.setAttribute("popover", "manual");
      changed = true;
    }
    if (!host.matches(":popover-open")) {
      try {
        host.showPopover();
      } catch {
        // Not connected yet, or the page cancelled `beforetoggle`: the next
        // mutation or tick tries again.
      }
      changed = true;
    }
    if (changed) rearm(st);
    return changed;
  }

  /** The page changed the host. Put it back, and after 20 changes in 10 s give
   *  up: take the control down and refuse every click until the prompt ends,
   *  so a page that fights it gets nothing it can steer. */
  function tampered(st: St): void {
    if (!ensure(st)) return;
    const now = performance.now();
    st.tamper = st.tamper.filter((t) => now - t < 10_000);
    st.tamper.push(now);
    if (st.tamper.length < 20 || !st.spec) return;
    st.gaveUpTicket = st.spec.ticket;
    teardown(st);
    st.gaveUp = true;
  }

  function watch(st: St): void {
    const host = st.host!;
    const mo = new MutationObserver(() => tampered(st));
    mo.observe(document, { childList: true });
    if (document.documentElement) mo.observe(document.documentElement, { childList: true });
    mo.observe(host, { attributes: true });
    host.addEventListener("toggle", () => tampered(st));
    st.mo = mo;
    const init = { threshold: [0, 0.99, 1], trackVisibility: true, delay: 100 };
    const io = new IntersectionObserver((list) => sight(st, list), init);
    io.observe(st.panel!);
    st.io = io;
    st.timer = window.setInterval(() => tick(st), 100);
  }

  function tick(st: St): void {
    moved(st);
    if (g.__browxGuard) g.__browxGuard.poll();
    if (st.mo && document.documentElement && st.host && !st.host.isConnected) tampered(st);
    const inert = isInert(st);
    if (inert !== st.inert && st.spec) say(st, inert ? st.spec.strings.inert : "");
    if (inert && !st.inert) rearm(st);
    st.inert = inert;
  }

  /** A page modal dialog, or `inert` above the host, swallows clicks before
   *  they reach the control. Say so instead of failing silently. */
  function isInert(st: St): boolean {
    try {
      return !!document.querySelector(":modal") || !!st.host?.parentElement?.closest("[inert]");
    } catch {
      return false;
    }
  }

  function sight(st: St, list: IntersectionObserverEntry[]): void {
    for (const entry of list) {
      const whole = entry.isIntersecting && entry.intersectionRatio >= 0.99;
      const visible = (entry as { isVisible?: boolean }).isVisible === true && whole;
      if (!visible) {
        st.visible = false;
        st.hiddenSeq++;
        raise(st);
      } else if (!st.visible) {
        st.visible = true;
        rearm(st);
      }
    }
  }

  /** Something covers the control, or it is styled or cropped out of sight.
   *  Move it back to the top of the top layer, at most once a second: a page
   *  popover shown after it is then under it again, and the person sees what
   *  they click. Each raise re-arms, so a page that keeps covering it keeps it
   *  unarmed. */
  function raise(st: St): void {
    const now = performance.now();
    if (!st.host || st.suspended || st.gaveUp || now - st.raisedAt < 1_000) return;
    st.raisedAt = now;
    try {
      st.host.hidePopover();
      st.host.showPopover();
    } catch {
      // The page cancelled the toggle; the mutation and toggle watchers retry.
    }
    rearm(st);
  }

  /** True, and re-armed, when the panel's box changed since the last look. */
  function moved(st: St): boolean {
    if (!st.panel) return false;
    const r = st.panel.getBoundingClientRect();
    const key = [r.x, r.y, r.width, r.height].join(",");
    if (key === st.rect) return false;
    st.rect = key;
    rearm(st);
    return true;
  }

  function teardown(st: St): void {
    if (st.io) st.io.disconnect();
    if (st.mo) st.mo.disconnect();
    if (st.timer) window.clearInterval(st.timer);
    if (st.host) st.host.remove();
    if (g.__browxGuard) g.__browxGuard.bind(null, null, 0);
    st.io = null;
    st.mo = null;
    st.timer = 0;
    st.spec = null;
    st.host = null;
    st.root = null;
    st.panel = null;
    st.status = null;
    st.field = null;
    st.select = null;
    st.suspended = false;
    st.inert = false;
  }

  function pause(st: St, on: boolean): void {
    if (!st.panel) return;
    st.suspended = on;
    if (on) st.panel.style.setProperty("display", "none", "important");
    else st.panel.style.removeProperty("display");
    rearm(st);
  }

  function onClick(st: St, e: MouseEvent): void {
    if (!st.spec || !st.root || e.target !== st.host || st.seen.has(e)) return;
    st.seen.add(e);
    if (!e.isTrusted) return refuse(st, "untrusted", false);
    if (st.sent || st.suspended || st.gaveUp) return;
    // A keyboard activation (Enter or Space on a focused button) is a click
    // with detail 0 and no pointer position; it targets the focused button.
    const keyboard = e.detail === 0;
    const at = keyboard ? st.root.activeElement : st.root.elementFromPoint(e.clientX, e.clientY);
    const target = at ? at.closest("[data-act]") : null;
    if (target && at) attempt(st, target, keyboard ? at : e);
  }

  function onKey(st: St, e: KeyboardEvent): void {
    if (!st.spec || !st.root || e.target !== st.host || st.seen.has(e)) return;
    st.seen.add(e);
    const focused = st.root.activeElement;
    if (!e.isTrusted || st.sent || st.suspended || st.gaveUp || !focused) return;
    if (e.key === "Escape") attempt(st, st.root.querySelector('[data-act="cancel"]'), focused);
    else if (e.key === "Enter" && focused === st.field) {
      attempt(st, st.root.querySelector('[data-act="ok"]'), focused);
    }
  }

  function refuse(st: St, why: string, tell: boolean): void {
    st.refused++;
    st.notice = why;
    if (tell && st.spec) say(st, st.spec.strings.clickAgain);
  }

  /** Why an activation of `target` does not count now, or "" when it does.
   *  `via` is the click for a pointer, or the focused element for a key. */
  function refusal(st: St, target: Element, via: MouseEvent | Element): string {
    const guard = g.__browxGuard;
    if (!guard) return "no-guard";
    if (st.inert) return "inert";
    if (moved(st)) return "moved";
    if (!st.visible) return "hidden";
    if (performance.now() < armedUntil(st)) return "arming";
    if (!(via instanceof MouseEvent)) return guard.keyboard(via);
    if (document.elementsFromPoint(via.clientX, via.clientY)[0] !== st.host) return "covered";
    return guard.pointer(target, via);
  }

  function attempt(st: St, target: Element | null, via: MouseEvent | Element): void {
    if (!target || !st.spec) return;
    const why = refusal(st, target, via);
    if (why) return refuse(st, why, true);
    const act: Act = {
      act: target.getAttribute("data-act") ?? "",
      index: Number(target.getAttribute("data-index") ?? "0"),
      text: st.field ? st.field.value : "",
    };
    if (act.act === "ok" && st.select) act.index = Number(st.select.value);
    st.sent = true;
    const seq = st.hiddenSeq;
    const rearmed = g.__browxGuard!.rearmedAt();
    const ticket = st.spec.ticket;
    window.setTimeout(() => {
      requestAnimationFrame(() =>
        requestAnimationFrame(() => settle(st, act, { seq, rearmed, ticket })),
      );
    }, st.spec.settleMs);
  }

  function settle(st: St, act: Act, at: { seq: number; rearmed: number; ticket: string }): void {
    if (!st.spec || st.spec.ticket !== at.ticket) return;
    if (st.io) sight(st, st.io.takeRecords());
    const guard = g.__browxGuard;
    const steady = !!guard && guard.rearmedAt() === at.rearmed && at.seq === st.hiddenSeq;
    if (!steady || !st.visible || moved(st) || st.gaveUp || !st.host || !st.host.isConnected) {
      st.sent = false;
      return refuse(st, "hidden", true);
    }
    emit(st.spec, act);
    say(st, st.spec.strings.sent);
    st.root!.querySelectorAll("button, input, select").forEach((n) => {
      (n as HTMLButtonElement).disabled = true;
    });
  }

  function emit(s: HumanControlSpec, a: Act): void {
    const b = g.__browx;
    if (!b) return;
    if (a.act === "done") b.proceed(s.ticket);
    else if (a.act === "yes" || a.act === "no") b.confirm(a.act === "yes", s.ticket);
    else if (a.act === "choice") b.choose(a.index, s.ticket);
    else if (a.act === "ok" && s.kind === "choose") b.choose(a.index, s.ticket);
    else if (a.act === "ok") b.input(a.text, s.ticket);
    else if (a.act === "cancel") b.abort("cancelled in the page control", s.ticket);
  }
};
