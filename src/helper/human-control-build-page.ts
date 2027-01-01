/// <reference lib="dom" />
// The nodes of the in-page `await_human` control (RFC 0029, pillar 1).
//
// `HUMAN_CONTROL_BUILD_FN` runs in the session's isolated world next to the
// guard and the control, and installs `__browxBuild` there. The control calls
// it to make a fresh host for each prompt: a host element with the prompt's
// random tag, a closed shadow root with a constructed stylesheet, and the
// panel inside it. Every node comes from `createElement` and every string goes
// in as an attribute shown through CSS generated content, so a strict
// `style-src` or Trusted Types page has nothing to block, the agent's text is
// never markup, and `window.find()` in the page cannot match it. The acknowledge row
// carries a hidden Not yet button for a detection countdown.
//
// Everything is declared inside the function; only its source crosses CDP.

import type { HumanControlSpec } from "./human-control-types.js";

/** The nodes the control keeps for one prompt. */
export interface HumanControlNodes {
  host: HTMLElement;
  root: ShadowRoot;
  panel: HTMLElement;
  announce: HTMLElement;
  status: HTMLElement;
  field: HTMLInputElement | null;
  select: HTMLSelectElement | null;
}

export type HumanControlBuild = (s: HumanControlSpec) => HumanControlNodes;

export const HUMAN_CONTROL_BUILD_FN = function (): HumanControlBuild {
  const g = globalThis as unknown as { __browxBuild?: HumanControlBuild };
  if (g.__browxBuild) return g.__browxBuild;
  g.__browxBuild = build;
  return build;

  /** Text goes in a `data-text` attribute that the stylesheet shows through
   *  `::before { content: attr(data-text) }`. Generated content is drawn and
   *  read by screen readers, but it is no text node, so the page's
   *  `window.find()`, which searches into closed shadow roots, cannot test a
   *  guess against the check phrase or the agent's prompt. */
  function el(tag: string, cls: string, text?: string): HTMLElement {
    const n = document.createElement(tag);
    n.className = cls;
    if (text !== undefined) n.setAttribute("data-text", text);
    return n;
  }

  function button(label: string, act: string, index: number, primary: boolean): HTMLElement {
    const b = el("button", primary ? "primary" : "", label);
    b.setAttribute("type", "button");
    b.setAttribute("data-act", act);
    b.setAttribute("data-index", String(index));
    if (act !== "choice") b.setAttribute("aria-label", label);
    return b;
  }

  function build(s: HumanControlSpec): HumanControlNodes {
    const host = document.createElement(s.tag);
    const root = host.attachShadow({ mode: "closed" });
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(s.css);
      root.adoptedStyleSheets = [sheet];
    } catch {
      // Without adoptedStyleSheets, `data-text` labels have no CSS `::before`
      // rendering, though the controls and checks still exist.
    }
    const panel = el("section", "panel");
    panel.setAttribute("role", "region");
    panel.setAttribute("aria-label", s.strings.region);
    const head = el("div", "head");
    head.append(el("p", "brand", s.strings.brand), el("h2", "title", s.strings.title));
    // Two live regions. `announce` is for screen readers alone: the title is
    // already on screen. `status` is the line above the buttons.
    const announce = live("announce");
    const status = live("status");
    panel.append(head, el("p", "cue", s.strings.cue), el("p", "prompt", s.prompt), announce);
    const nodes: HumanControlNodes = {
      host,
      root,
      panel,
      announce,
      status,
      field: null,
      select: null,
    };
    body(nodes, s);
    root.append(panel);
    return nodes;
  }

  function live(cls: string): HTMLElement {
    const n = el("p", cls);
    n.setAttribute("role", "status");
    n.setAttribute("aria-live", "polite");
    return n;
  }

  function body(nodes: HumanControlNodes, s: HumanControlSpec): void {
    const { panel } = nodes;
    const row = el("div", "row");
    const t = s.strings;
    if (s.kind === "acknowledge") {
      const notYet = button(t.notYet, "notyet", 0, false);
      notYet.hidden = true;
      row.append(notYet, button(t.done, "done", 0, true));
    }
    if (s.kind === "confirm")
      row.append(button(t.no, "no", 0, false), button(t.yes, "yes", 0, true));
    if (s.kind === "choose" && s.choices.length <= 3) {
      s.choices.forEach((c, i) => row.append(button(c, "choice", i, false)));
    } else if (s.kind === "choose") {
      panel.append(chooser(nodes, s));
      if (s.strings.omitted) panel.append(el("p", "notice", s.strings.omitted));
      const send = button(t.ok, "ok", 0, true);
      send.setAttribute("disabled", "");
      nodes.select!.addEventListener("change", () => send.removeAttribute("disabled"));
      row.append(send);
    }
    if (s.kind === "input" && !s.secret) {
      panel.append(field(nodes, t.field), el("p", "notice", t.notice));
      row.append(button(t.ok, "ok", 0, true));
    } else if (s.kind === "input") {
      panel.append(el("p", "notice", t.notice));
    }
    row.append(button(t.cancel, "cancel", 0, false));
    // The panel hangs from the bottom of the window, so what is above the
    // buttons can grow without moving them.
    panel.append(nodes.status, row);
  }

  function chooser(nodes: HumanControlNodes, s: HumanControlSpec): HTMLElement {
    const label = el("label", "label", s.strings.choice);
    const select = document.createElement("select");
    select.setAttribute("aria-label", s.strings.choice);
    // Nothing is chosen for the person: Send answer stays off until they pick.
    // The option has no value, and being disabled it cannot be picked again.
    const none = document.createElement("option");
    none.value = "";
    none.textContent = s.strings.pick;
    none.disabled = true;
    none.selected = true;
    select.append(none);
    s.choices.forEach((c, i) => {
      const o = document.createElement("option");
      o.value = String(i);
      o.textContent = c;
      select.append(o);
    });
    label.append(select);
    nodes.select = select;
    return label;
  }

  function field(nodes: HumanControlNodes, text: string): HTMLElement {
    const label = el("label", "label", text);
    const input = document.createElement("input");
    input.type = "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("aria-label", text);
    label.append(input);
    nodes.field = input;
    return label;
  }
};
