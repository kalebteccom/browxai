/// <reference lib="dom" />
// The in-page control for `await_human` (RFC 0029, pillar 1).
//
// `HUMAN_CONTROL_FN` runs in the session's isolated world (`browxai-<random>`),
// never in the page's main world. The page shares the DOM with it and nothing
// else: not its listeners, not its state, not the `__browx` helper it answers
// through. It draws one host element with a random tag in the top layer
// (`popover="manual"`), holding a closed shadow root, and only while a prompt is
// pending. The server calls it with `Runtime.callFunctionOn` (`show`, `hide`,
// `suspend`, `resume`, `state`), and the bridge registers it at document start
// (`boot`) so its window capture listeners come before any page script's.
//
// A click answers only when all of these hold:
//
//   1. `isTrusted`. Page JS cannot make a trusted event: `host.click()`,
//      `dispatchEvent` and synthetic key events all arrive untrusted.
//   2. The control is armed: `armMs` passed since it was last shown, moved,
//      resized, re-added or seen again after being hidden.
//   3. Chromium's occlusion-aware IntersectionObserver (`trackVisibility`) last
//      reported the panel visible, and a pointer click's hit test lands on the
//      host first.
//   4. After `settleMs` and two frames the observer still has not reported the
//      panel hidden since the click, so an overlay flashed in just before the
//      click is caught once the observer's own delay has passed.
//
// The answer goes through `__browx.proceed/confirm/choose/input/abort` in the
// same world, with the prompt's ticket: the same binding the DevTools call uses.
//
// Everything the function needs is declared inside it. Only its source crosses
// the CDP boundary, so a module-scope helper would be undefined in the page.
// The uppercase `*_FN` name carries the page-function lint exemptions.

export type HumanControlKind = "acknowledge" | "confirm" | "choose" | "input";

/** Copy for one prompt, already in the person's language. */
export interface HumanControlStrings {
  region: string;
  brand: string;
  title: string;
  done: string;
  cancel: string;
  yes: string;
  no: string;
  ok: string;
  choice: string;
  field: string;
  notice: string;
  clickAgain: string;
  sent: string;
}

export interface HumanControlSpec {
  /** The host's tag name, random per prompt. */
  tag: string;
  kind: HumanControlKind;
  /** The agent's prompt, cleaned to one line. Shown as text, never as markup. */
  prompt: string;
  choices: string[];
  secret: boolean;
  ticket: string;
  strings: HumanControlStrings;
  css: string;
  armMs: number;
  settleMs: number;
}

export type HumanControlOp = "boot" | "show" | "hide" | "suspend" | "resume" | "state";

/** What the control reports back. `refused` counts clicks that did not count,
 *  and `notice` names the last reason, for logs and tests. */
export interface HumanControlState {
  top: boolean;
  shown: boolean;
  armed: boolean;
  visible: boolean;
  sent: boolean;
  gaveUp: boolean;
  tampered: number;
  refused: number;
  notice: string;
  /** How many times the visibility observer reported the panel not visible. */
  hidden: number;
  /** The shown host's tag, or "" when nothing is shown. */
  tag: string;
  /** True when the constructed stylesheet applied (the panel lays out as a grid). */
  styled: boolean;
}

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
  const g = globalThis as unknown as { __browxControl?: Run; __browx?: Helper };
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
    return {
      top: st.top,
      shown: !!st.host && st.host.isConnected,
      armed: performance.now() >= st.armedAt,
      visible: st.visible,
      sent: st.sent,
      gaveUp: st.gaveUp,
      tampered: st.tamper.length,
      refused: st.refused,
      notice: st.notice,
      hidden: st.hiddenSeq,
      tag: st.spec && st.host ? st.spec.tag : "",
      styled: !!st.panel && getComputedStyle(st.panel).display === "grid",
    };
  }

  function show(st: St, s: HumanControlSpec): void {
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
    panel.append(el("p", "brand", s.strings.brand), el("h2", "title", s.strings.title));
    panel.append(el("p", "prompt", s.prompt));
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

  /** The page changed the host. Put it back, and give up after 20 changes in
   *  10 s so a page that fights the control cannot spin this world. */
  function tampered(st: St): void {
    if (!ensure(st)) return;
    const now = performance.now();
    st.tamper = st.tamper.filter((t) => now - t < 10_000);
    st.tamper.push(now);
    if (st.tamper.length >= 20) {
      st.gaveUp = true;
      if (st.mo) st.mo.disconnect();
    }
  }

  function watch(st: St): void {
    const host = st.host!;
    const mo = new MutationObserver(() => tampered(st));
    mo.observe(document, { childList: true });
    if (document.documentElement) mo.observe(document.documentElement, { childList: true });
    mo.observe(host, { attributes: true });
    host.addEventListener("toggle", () => tampered(st));
    st.mo = mo;
    const init = { threshold: [0, 1], trackVisibility: true, delay: 100 };
    const io = new IntersectionObserver((list) => sight(st, list), init);
    io.observe(st.panel!);
    st.io = io;
    st.timer = window.setInterval(() => {
      moved(st);
      if (st.mo && document.documentElement && st.host && !st.host.isConnected) tampered(st);
    }, 100);
  }

  function sight(st: St, list: IntersectionObserverEntry[]): void {
    for (const entry of list) {
      const visible = (entry as { isVisible?: boolean }).isVisible === true && entry.isIntersecting;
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

  /** Something covers the control, or it is styled out of sight. Move it back
   *  to the top of the top layer, at most once a second: a page popover shown
   *  after it (a consent banner, or a cover meant to steal the click) is then
   *  under it again, and the person sees what they click. Each raise re-arms,
   *  so a page that keeps covering it keeps it unarmed. */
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
    if (st.sent || st.suspended) return;
    // A keyboard activation (Enter or Space on a focused button) is a click
    // with detail 0 and no pointer position; it targets the focused button.
    const keyboard = e.detail === 0;
    const at = keyboard ? st.root.activeElement : st.root.elementFromPoint(e.clientX, e.clientY);
    const target = at ? at.closest("[data-act]") : null;
    if (target) attempt(st, target, keyboard ? null : e);
  }

  function onKey(st: St, e: KeyboardEvent): void {
    if (!st.spec || !st.root || e.target !== st.host || st.seen.has(e)) return;
    st.seen.add(e);
    if (!e.isTrusted || st.sent || st.suspended || !st.root.activeElement) return;
    if (e.key === "Escape") attempt(st, st.root.querySelector('[data-act="cancel"]'), null);
    else if (e.key === "Enter" && st.root.activeElement === st.field) {
      attempt(st, st.root.querySelector('[data-act="ok"]'), null);
    }
  }

  function refuse(st: St, why: string, tell: boolean): void {
    st.refused++;
    st.notice = why;
    if (tell && st.spec) say(st, st.spec.strings.clickAgain);
  }

  /** Why a click does not count now, or "" when it does. */
  function refusal(st: St, pointer: MouseEvent | null): string {
    if (moved(st)) return "moved";
    if (!st.visible) return "hidden";
    if (performance.now() < st.armedAt) return "arming";
    if (pointer && document.elementsFromPoint(pointer.clientX, pointer.clientY)[0] !== st.host) {
      return "covered";
    }
    return "";
  }

  function attempt(st: St, target: Element | null, pointer: MouseEvent | null): void {
    if (!target || !st.spec) return;
    const why = refusal(st, pointer);
    if (why) return refuse(st, why, true);
    const act: Act = {
      act: target.getAttribute("data-act") ?? "",
      index: Number(target.getAttribute("data-index") ?? "0"),
      text: st.field ? st.field.value : "",
    };
    if (act.act === "ok" && st.select) act.index = Number(st.select.value);
    st.sent = true;
    const seq = st.hiddenSeq;
    const ticket = st.spec.ticket;
    window.setTimeout(() => {
      requestAnimationFrame(() => requestAnimationFrame(() => settle(st, act, seq, ticket)));
    }, st.spec.settleMs);
  }

  function settle(st: St, act: Act, seq: number, ticket: string): void {
    if (!st.spec || st.spec.ticket !== ticket) return;
    if (st.io) sight(st, st.io.takeRecords());
    if (seq !== st.hiddenSeq || !st.visible || moved(st) || !st.host || !st.host.isConnected) {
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
