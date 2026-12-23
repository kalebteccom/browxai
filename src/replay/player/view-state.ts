/// <reference lib="dom" />
// What the reviewer is looking at. The open tab, the playhead, the filter
// choices and the playback options are kept in the URL fragment. The player opens from `file://`, where a
// fragment is the one part of the URL that can change, so a reload or a copied
// link comes back to the same view.
//
// Text typed into a filter stays out of the URL. A sandboxed panel frame is a
// `srcdoc` document, which takes the player's URL, fragment included, as its
// base URL, so `document.baseURI` in a third-party panel would read it. The text
// is kept in `history.state`, which survives a reload and which a frame of
// another origin cannot reach.
//
// Only a choice the reviewer made is written. A player that was opened and left
// alone keeps the URL it was opened with. The fragment never leaves the machine
// in a request, and each value read back from it is used as text, a number or a
// lookup, never as markup.

const URL_KEYS = ["tab", "t", "status", "level", "speed", "idle"] as const;
/** Typed by the reviewer: see the top of this file. */
const TEXT_KEYS = ["net", "log"] as const;

export type ViewKey = (typeof URL_KEYS)[number] | (typeof TEXT_KEYS)[number];
export type ViewValues = Partial<Record<ViewKey, string>>;

/** A filter is typed by hand. A longer value is a pasted blob. */
const MAX_VALUE_CHARS = 200;
/** Chromium refuses more than 200 URL changes in 30 seconds. */
const WRITE_DELAY_MS = 200;

function pick(keys: readonly ViewKey[], read: (key: ViewKey) => unknown): ViewValues {
  const out: ViewValues = {};
  for (const key of keys) {
    const value = read(key);
    if (typeof value === "string" && value !== "") out[key] = value.slice(0, MAX_VALUE_CHARS);
  }
  return out;
}

export function parseView(hash: string): ViewValues {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  return pick(URL_KEYS, (key) => params.get(key));
}

/** The filter text a history entry carries. */
function storedText(state: unknown): ViewValues {
  const stored = (state ?? {}) as ViewValues;
  return pick(TEXT_KEYS, (key) => stored[key]);
}

/** The fragment without its `#`, empty when every value is at its default. */
export function formatView(values: ViewValues): string {
  const params = new URLSearchParams();
  for (const key of URL_KEYS) {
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
  let values: ViewValues = {
    ...parseView(win.location.hash),
    ...storedText(win.history.state),
  };
  let timer: number | undefined;
  const listeners = new Set<() => void>();
  const write = (): void => {
    timer = undefined;
    const hash = formatView(values);
    const base = win.location.href.split("#")[0] ?? "";
    try {
      const text = pick(TEXT_KEYS, (key) => values[key]);
      win.history.replaceState(text, "", hash === "" ? base : `${base}#${hash}`);
    } catch {
      // A browser that refuses the change leaves the view working, unsaved.
    }
  };
  win.addEventListener("hashchange", () => {
    win.clearTimeout(timer);
    timer = undefined;
    // The filters stay as typed. The new history entry has none of its own.
    const text = pick(TEXT_KEYS, (key) => values[key]);
    values = { ...parseView(win.location.hash), ...text };
    if (Object.keys(text).length > 0) timer = win.setTimeout(write, WRITE_DELAY_MS);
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
