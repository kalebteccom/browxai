/// <reference lib="dom" />
// What the reviewer is looking at, kept in the URL fragment: the open tab, the
// playhead and the panel filters. The player opens from `file://`, where a
// fragment is the one part of the URL that can change, so a reload or a copied
// link comes back to the same view.
//
// Only a choice the reviewer made is written. A player that was opened and left
// alone keeps the URL it was opened with. The fragment never leaves the machine
// in a request, and each value read back from it is used as text, a number or a
// lookup, never as markup.

const VIEW_KEYS = ["tab", "t", "net", "status", "log", "level"] as const;

export type ViewKey = (typeof VIEW_KEYS)[number];
export type ViewValues = Partial<Record<ViewKey, string>>;

/** A filter is typed by hand. A longer value is a pasted blob. */
const MAX_VALUE_CHARS = 200;
/** Chromium refuses more than 200 URL changes in 30 seconds. */
const WRITE_DELAY_MS = 200;

export function parseView(hash: string): ViewValues {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const out: ViewValues = {};
  for (const key of VIEW_KEYS) {
    const value = params.get(key)?.slice(0, MAX_VALUE_CHARS);
    if (value) out[key] = value;
  }
  return out;
}

/** The fragment without its `#`, empty when every value is at its default. */
export function formatView(values: ViewValues): string {
  const params = new URLSearchParams();
  for (const key of VIEW_KEYS) {
    const value = values[key];
    if (value) params.set(key, value.slice(0, MAX_VALUE_CHARS));
  }
  return params.toString();
}

export interface ViewState {
  /** The value, or `""` when it is at its default. */
  get(key: ViewKey): string;
  set(key: ViewKey, value: string): void;
  /** Call `fn` when the person edits the fragment or follows a link to another
   *  view of this file. Returns what removes it. */
  onNavigate(fn: () => void): () => void;
}

export function createViewState(win: Window = window): ViewState {
  let values = parseView(win.location.hash);
  let timer: number | undefined;
  const listeners = new Set<() => void>();
  const write = (): void => {
    timer = undefined;
    const hash = formatView(values);
    const base = win.location.href.split("#")[0] ?? "";
    try {
      win.history.replaceState(null, "", hash === "" ? base : `${base}#${hash}`);
    } catch {
      // A browser that refuses the change leaves the view working, unsaved.
    }
  };
  win.addEventListener("hashchange", () => {
    win.clearTimeout(timer);
    timer = undefined;
    values = parseView(win.location.hash);
    for (const fn of [...listeners]) fn();
  });
  return {
    get: (key) => values[key] ?? "",
    set(key, value) {
      if ((values[key] ?? "") === value) return;
      values = { ...values, [key]: value };
      timer ??= win.setTimeout(write, WRITE_DELAY_MS);
    },
    onNavigate(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
