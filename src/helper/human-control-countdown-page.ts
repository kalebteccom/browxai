/// <reference lib="dom" />
// The detection countdown of the in-page `await_human` control (RFC 0029).
//
// When detection would end an `acknowledge` wait and the control is up, the
// server shows "Sign-in detected, continuing in 3 s" in the control's status
// line and unhides its Not yet button for the countdown. `HUMAN_CONTROL_FN`
// calls `start` and `stop`; it owns the closed root and passes the nodes in.
// The Not yet click itself goes through the control's own checks (trusted,
// armed, visible, aimed), the same as every other button. This only draws.
//
// `HUMAN_CONTROL_COUNTDOWN_FN` runs in the session's isolated world next to the
// guard and the control. Everything is declared inside it; only its source
// crosses CDP.

export interface HumanControlCountdown {
  /** Show `text` (with `{seconds}` filled) in `status`, counting down from
   *  `ms`, and unhide the Not yet button in `root`. */
  start(root: ShadowRoot, status: HTMLElement, text: string, ms: number): void;
  /** Show `text` after the running countdown, so the next tick does not write
   *  over it. False when none runs, and the caller writes the status itself. */
  note(text: string): boolean;
  /** Take a running countdown down. Safe to call when none runs. */
  stop(): void;
}

export const HUMAN_CONTROL_COUNTDOWN_FN = function (): HumanControlCountdown {
  const g = globalThis as unknown as { __browxCountdown?: HumanControlCountdown };
  if (g.__browxCountdown) return g.__browxCountdown;
  const st = {
    button: null as HTMLElement | null,
    status: null as HTMLElement | null,
    text: "",
    note: "",
    until: 0,
    timer: 0,
  };

  function render(): void {
    if (!st.status) return;
    const left = Math.max(0, Math.ceil((st.until - performance.now()) / 1000));
    const line = st.text.replace("{seconds}", String(left));
    const next = st.note ? `${line.replace(/\.$/, "")}. ${st.note}` : line;
    // The status is a live region: writing the same words again would have a
    // screen reader repeat them on every tick.
    if (st.status.textContent !== next) st.status.textContent = next;
    if (left === 0) window.clearInterval(st.timer);
  }

  const api: HumanControlCountdown = {
    start(root, status, text, ms) {
      api.stop();
      st.button = root.querySelector('[data-act="notyet"]');
      st.status = status;
      st.text = text;
      st.until = performance.now() + ms;
      if (st.button) st.button.hidden = false;
      render();
      if (Math.ceil(ms / 1000) > 0) st.timer = window.setInterval(render, 200);
    },
    note(text) {
      if (!st.status) return false;
      st.note = text;
      render();
      return true;
    },
    stop() {
      window.clearInterval(st.timer);
      if (st.button) st.button.hidden = true;
      if (st.status && st.until > 0) st.status.textContent = "";
      st.button = null;
      st.status = null;
      st.note = "";
      st.until = 0;
    },
  };
  g.__browxCountdown = api;
  return api;
};
