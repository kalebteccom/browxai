/// <reference lib="dom" />
// The DOM and formatting helpers the shell and every panel share. Text always
// goes in through `textContent`: what the player shows is recorded page content.

export function el(tag: string, className?: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function formatMs(ms: number): string {
  return `${(Math.max(0, Math.round(ms / 100)) / 10).toFixed(1)}s`;
}

/** Where `value` sits on a track `duration` long, as a percentage. */
export function pct(value: number, duration: number): number {
  return duration <= 0 ? 0 : Math.min(100, Math.max(0, (value / duration) * 100));
}

export function plural(n: number, noun: string): string {
  return `${n.toLocaleString()} ${noun}${n === 1 ? "" : "s"}`;
}

/** Bring `node` into view by scrolling `list` alone. `scrollIntoView` also
 *  scrolls the page, which on a narrow screen would pull it away from the replay
 *  on every step of playback. `inset` is the height of a sticky head row. */
export function scrollWithin(list: HTMLElement, node: HTMLElement, inset = 0): void {
  const box = list.getBoundingClientRect();
  const at = node.getBoundingClientRect();
  if (at.top < box.top + inset) list.scrollTop -= box.top + inset - at.top;
  else if (at.bottom > box.bottom) list.scrollTop += at.bottom - box.bottom;
}

/** Up, Down, Home and End move focus between the rows of a list, on top of Tab.
 *  Rows are found on each key press, because a panel replaces them as the
 *  playhead moves. */
export function arrowKeysBetween(list: HTMLElement, rowSelector: string): void {
  list.addEventListener("keydown", (ev) => {
    const from = (ev.target as HTMLElement | null)?.closest<HTMLElement>(rowSelector);
    if (!from) return;
    const rows = Array.from(list.querySelectorAll<HTMLElement>(rowSelector));
    const next = moveIndex(ev.key, rows.indexOf(from), rows.length, "vertical");
    if (next === undefined) return;
    ev.preventDefault();
    rows[next]?.focus();
  });
}

/** The index a navigation key moves to, or undefined for any other key. */
export function moveIndex(
  key: string,
  index: number,
  count: number,
  axis: "vertical" | "horizontal",
): number | undefined {
  const [back, forward] =
    axis === "vertical" ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
  if (count === 0) return undefined;
  if (key === back) return Math.max(0, index - 1);
  if (key === forward) return Math.min(count - 1, index + 1);
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return undefined;
}
