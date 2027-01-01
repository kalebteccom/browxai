/// <reference lib="dom" />
// Input tracking for the in-page `await_human` control (RFC 0029, pillar 1).
//
// `HUMAN_CONTROL_GUARD_FN` runs in the session's isolated world, at document
// start and before `HUMAN_CONTROL_FN`, so its window capture listeners come
// before any page script's. It answers one question for the control: did this
// activation come from a person who had the button in front of them?
//
//   - A pointer click counts only when the pointer went down and up on the same
//     button it was resting over for `armMs` first, and the click resolves to
//     that button too. A page that swaps or moves buttons under the cursor, or
//     a window that sat over the tab until the first click of a double-click
//     (the page sees no pointer movement while another window covers it), gets
//     a click that does not count.
//   - A keyboard activation counts only when the key went down on the focused
//     button, `armMs` after focus reached it.
//   - Anything that changes what the person sees outside the document, which
//     IntersectionObserver cannot report, re-arms: window focus and blur,
//     `visibilitychange`, `pageshow`, `resize`, and a move of the window on the
//     screen (polled by the control). Focus moving inside the control re-arms
//     the keyboard path.
//
// Everything is declared inside the function; only its source crosses CDP.

export interface HumanControlGuard {
  /** Point the guard at the control drawn now, or at nothing. */
  bind(host: HTMLElement | null, root: ShadowRoot | null, armMs: number): void;
  /** When something outside the document last changed. */
  rearmedAt(): number;
  /** Look for a window move or resize the events did not report. */
  poll(): void;
  /** Why this pointer click on `button` does not count, or "". */
  pointer(button: Element, e: MouseEvent): string;
  /** Why a key on the focused `el` does not count, or "". */
  keyboard(el: Element | null): string;
  /** What the pointer rests on and for how long, and how long focus has been
   *  where it is, for logs and tests. */
  dwell(): { hover: string; hoverMs: number; focusMs: number };
}

export const HUMAN_CONTROL_GUARD_FN = function (): HumanControlGuard {
  interface Mark {
    el: Element | null;
    at: number;
  }
  const g = globalThis as unknown as { __browxGuard?: HumanControlGuard };
  if (g.__browxGuard) return g.__browxGuard;
  const none = (): Mark => ({ el: null, at: -Infinity });
  const st = {
    host: null as HTMLElement | null,
    root: null as ShadowRoot | null,
    armMs: 600,
    rearmed: -Infinity,
    screen: "",
    hover: none(),
    down: none(),
    dwelt: false,
    up: none(),
    focus: none(),
    key: none(),
  };
  const now = (): number => performance.now();
  const rearm = (): void => {
    st.rearmed = now();
  };

  function buttonAt(e: MouseEvent): Element | null {
    if (!st.root || e.target !== st.host) return null;
    const at = st.root.elementFromPoint(e.clientX, e.clientY);
    return at ? at.closest("[data-act]") : null;
  }

  function onMove(e: MouseEvent): void {
    const b = e.isTrusted ? buttonAt(e) : null;
    if (b !== st.hover.el) st.hover = { el: b, at: now() };
  }

  function onDown(e: MouseEvent): void {
    const b = e.isTrusted ? buttonAt(e) : null;
    st.down = { el: b, at: now() };
    st.dwelt = !!b && b === st.hover.el && st.down.at - st.hover.at >= st.armMs;
    st.up = none();
  }

  function onUp(e: MouseEvent): void {
    st.up = { el: e.isTrusted ? buttonAt(e) : null, at: now() };
  }

  function onKey(e: KeyboardEvent): void {
    const ours = e.isTrusted && !!st.root && e.target === st.host;
    st.key = ours ? { el: st.root!.activeElement, at: now() } : none();
  }

  // Focus moving inside the control re-arms the keyboard path only: a key
  // counts once focus has rested on its button for `armMs`. A pointer press
  // also moves focus to the button it presses, and the pointer path has its
  // own rest rule.
  function onFocusIn(e: Event): void {
    st.focus = { el: e.target as Element, at: now() };
  }

  if (window.top === window) {
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerover", onMove, true);
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("keydown", onKey, true);
    for (const t of ["focus", "blur", "pageshow", "resize"]) {
      window.addEventListener(
        t,
        (e) => {
          if (e.target === window || e.target === document) rearm();
        },
        true,
      );
    }
    document.addEventListener("visibilitychange", rearm, true);
  }

  const guard: HumanControlGuard = {
    bind(host, root, armMs) {
      if (st.root) st.root.removeEventListener("focusin", onFocusIn);
      st.host = host;
      st.root = root;
      st.armMs = armMs;
      st.hover = none();
      st.down = none();
      st.up = none();
      st.focus = none();
      st.key = none();
      if (root) root.addEventListener("focusin", onFocusIn);
    },
    rearmedAt: () => st.rearmed,
    poll() {
      const key = [window.screenX, window.screenY, window.innerWidth, window.innerHeight].join(",");
      if (st.screen && key !== st.screen) rearm();
      st.screen = key;
    },
    pointer(button, e) {
      if (st.down.el !== button) return "pressed-elsewhere";
      if (!st.dwelt) return "hover";
      if (st.up.el !== button || buttonAt(e) !== button) return "released-elsewhere";
      if (st.down.at < st.rearmed + st.armMs) return "arming";
      return "";
    },
    keyboard(el) {
      if (!el || !st.root || st.root.activeElement !== el) return "focus";
      if (st.focus.el !== el || st.key.el !== el) return "focus";
      if (st.key.at - st.focus.at < st.armMs || st.key.at < st.rearmed + st.armMs) {
        return "arming";
      }
      return "";
    },
    dwell() {
      const t = now();
      return {
        hover: st.hover.el ? (st.hover.el.getAttribute("data-act") ?? "") : "",
        hoverMs: st.hover.el ? t - st.hover.at : 0,
        focusMs: st.focus.el ? t - st.focus.at : 0,
      };
    },
  };
  g.__browxGuard = guard;
  return guard;
};
