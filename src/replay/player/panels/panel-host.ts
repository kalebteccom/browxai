/// <reference lib="dom" />
// The panel contract and the host that mounts them (RFC 0007 P3).
//
// This is the INTERNAL shape of the `registerPanel({id, title, eventTypes,
// mount(container, api)})` surface the RFC makes public in P4. The four panels
// browxai ships are written against it now so that P4 exposes this contract
// rather than inventing a second one, and so the constraint it exists to
// enforce is already load-bearing: a panel is a pure function of the event log
// and the playhead. It reads `api.events`, it renders into its own container,
// and it asks the host to move the playhead. It never touches the rrweb stage,
// the step list or the timeline strip, which is what keeps the host free to
// change them.
//
// Three host-side rules follow from the forward-compatibility rule in
// `../../schema.ts`:
//   - a panel over an event type the log does not contain still mounts, and
//     renders its own empty state. It is never dropped from the tab bar, because
//     "this artifact has no WebSockets" is information.
//   - a panel that throws, at mount or on a seek, is contained to its own tab.
//     "must never fail to open a log" outranks any one panel's output, and in P4
//     the code that throws will not even be ours.
//   - a seek reaches only the ACTIVE panel. A hidden panel catches up when it is
//     selected, so playback does not pay for four re-renders a frame.
//
// The one piece of coupling between a panel and the timeline: ANY element a
// panel renders carrying `data-t` seeks the playhead to that millisecond when
// clicked. The host listens once, delegated, for the whole panel body — a panel
// never holds a reference to the player.

import type { CaptureTier } from "../../schema.js";
import type { EventIndex, EventRange, EventSource } from "./event-index.js";
import { el, moveIndex } from "../dom.js";
import { emptyState } from "./panel-ui.js";

export interface PanelApi extends EventSource {
  /** The capture tier the manifest declares, when the host knows it. A panel
   *  uses it to say "not captured at this tier" about data a lower tier never
   *  records, and to tell that apart from data that was recorded and is
   *  absent. */
  readonly tier?: CaptureTier;
  /** Playhead in ms on the artifact clock. */
  playhead(): number;
  /** Move the timeline. What a row click calls. */
  seekTo(t: number): void;
  onSeek(handler: (t: number) => void): void;
}

export interface PanelDef {
  id: string;
  title: string;
  /** The types this panel consumes, and the whole of what `api.events` will
   *  hand it. Declaring them is what keeps a panel from reading the parts of
   *  the log that are none of its business. */
  eventTypes: readonly string[];
  mount(container: HTMLElement, api: PanelApi): void;
  /** Release what `mount` took outside the container, such as a window
   *  listener. The host calls it when the artifact the panel was mounted for is
   *  replaced. */
  dispose?(): void;
}

export interface PanelHost {
  /** Mount one more panel after the host opened, for a manifest panel the
   *  reviewer drops on the player. The tab bar keeps its order, new panels
   *  last. An id already mounted is ignored. */
  add(def: PanelDef): void;
  seek(t: number): void;
  /** Remove every panel and listener, calling each panel's `dispose`. For when
   *  a second artifact opens in the same page. */
  dispose(): void;
  select(id: string): void;
  activeId(): string;
}

export interface PanelHostOptions {
  tabs: HTMLElement;
  body: HTMLElement;
  index: EventIndex;
  panels: readonly PanelDef[];
  seekTo: (t: number) => void;
  tier?: CaptureTier;
  /** The tab to open. A panel with this id can also arrive later through `add`,
   *  and it opens then, unless the reviewer picked a tab first. */
  open?: string | undefined;
  /** The reviewer picked a tab. */
  onOpen?: (id: string) => void;
}

interface Mounted {
  def: PanelDef;
  tab: HTMLElement;
  section: HTMLElement;
  listeners: ((t: number) => void)[];
  /** The playhead the panel last rendered, so selecting it is a no-op when it
   *  is already current. */
  renderedAt: number | undefined;
}

/** A panel reads the log only through the types it declared. An undeclared type
 *  reads as absent rather than as an error: the panel renders its empty state,
 *  which is the same thing that happens when the log genuinely lacks it. */
function readerFor(index: EventIndex, types: readonly string[]): EventSource["events"] {
  const declared = new Set(types);
  return (type: string, range?: EventRange) =>
    declared.has(type) ? index.events(type, range) : [];
}

/** A panel that throws is contained to its own tab. */
function guard(entry: Mounted, what: string, run: () => void): void {
  try {
    run();
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    entry.section.dataset.failed = what;
    entry.section.replaceChildren(emptyState(`This panel could not ${what}.`, detail));
  }
}

/** An empty tab stays in the bar, dimmed, so a reviewer sees which ones hold
 *  something without opening each. */
function makeTab(def: PanelDef, empty: boolean): HTMLElement {
  const tab = el("button", "panel-tab", def.title);
  (tab as HTMLButtonElement).type = "button";
  tab.dataset.panelId = def.id;
  tab.dataset.empty = String(empty);
  if (empty) tab.title = "Nothing recorded";
  tab.id = `panel-tab-${def.id}`;
  tab.tabIndex = -1;
  tab.setAttribute("role", "tab");
  tab.setAttribute("aria-selected", "false");
  tab.setAttribute("aria-controls", `tabpanel-${def.id}`);
  return tab;
}

export function mountPanels(opts: PanelHostOptions): PanelHost {
  const mounted: Mounted[] = [];
  let current = 0;
  let playhead = 0;
  let wanted = opts.open;

  const notify = (entry: Mounted): void => {
    if (entry.renderedAt === playhead) return;
    entry.renderedAt = playhead;
    guard(entry, "render", () => {
      for (const fn of entry.listeners) fn(playhead);
    });
  };

  const select = (id: string): void => {
    const next = mounted.findIndex((m) => m.def.id === id);
    if (next < 0) return;
    current = next;
    for (const [i, entry] of mounted.entries()) {
      const active = i === current;
      entry.tab.setAttribute("aria-selected", String(active));
      // One stop in the tab order. The arrow keys move between tabs.
      entry.tab.tabIndex = active ? 0 : -1;
      entry.section.hidden = !active;
    }
    const entry = mounted[current];
    if (entry) notify(entry);
  };

  const add = (def: PanelDef): void => {
    if (mounted.some((m) => m.def.id === def.id)) return;
    const tab = makeTab(def, !def.eventTypes.some((type) => opts.index.count(type) > 0));
    const section = el("section", `panel panel-${def.id}`);
    section.dataset.panelId = def.id;
    // Not `panel-`: a manifest panel can be called "tabs" or "body".
    section.id = `tabpanel-${def.id}`;
    section.setAttribute("role", "tabpanel");
    section.setAttribute("aria-labelledby", tab.id);
    section.hidden = true;
    const entry: Mounted = { def, tab, section, listeners: [], renderedAt: undefined };
    mounted.push(entry);
    opts.tabs.append(tab);
    opts.body.append(section);
    guard(entry, "open", () =>
      def.mount(section, {
        duration: opts.index.duration,
        events: readerFor(opts.index, def.eventTypes),
        ...(opts.tier !== undefined ? { tier: opts.tier } : {}),
        playhead: () => playhead,
        seekTo: opts.seekTo,
        onSeek: (handler) => entry.listeners.push(handler),
      }),
    );
    if (mounted.length === 1 || def.id === wanted) select(def.id);
  };

  for (const def of opts.panels) add(def);

  const pick = (id: string): void => {
    wanted = undefined;
    select(id);
    opts.onOpen?.(id);
  };
  const onTabClick = (ev: Event): void => {
    const tab = (ev.target as HTMLElement | null)?.closest<HTMLElement>(".panel-tab");
    const id = tab?.dataset.panelId;
    if (id !== undefined) pick(id);
  };
  const onTabKey = (ev: KeyboardEvent): void => {
    const next = moveIndex(ev.key, current, mounted.length, "horizontal");
    const entry = next === undefined ? undefined : mounted[next];
    if (!entry) return;
    ev.preventDefault();
    pick(entry.def.id);
    entry.tab.focus();
  };
  const onBodyClick = (ev: Event): void => {
    const node = (ev.target as HTMLElement | null)?.closest<HTMLElement>("[data-t]");
    const t = node?.dataset.t;
    if (t === undefined) return;
    const ms = Number(t);
    if (Number.isFinite(ms)) opts.seekTo(ms);
  };
  opts.tabs.addEventListener("click", onTabClick);
  opts.tabs.addEventListener("keydown", onTabKey);
  opts.body.addEventListener("click", onBodyClick);

  const dispose = (): void => {
    opts.tabs.removeEventListener("click", onTabClick);
    opts.tabs.removeEventListener("keydown", onTabKey);
    opts.body.removeEventListener("click", onBodyClick);
    for (const entry of mounted) {
      try {
        entry.def.dispose?.();
      } catch {
        /* a panel that fails to clean up does not stop the others */
      }
      entry.tab.remove();
      entry.section.remove();
    }
    mounted.length = 0;
    current = 0;
  };

  return {
    add,
    dispose,
    seek: (t: number) => {
      playhead = t;
      const entry = mounted[current];
      if (entry) notify(entry);
    },
    select,
    activeId: () => mounted[current]?.def.id ?? "",
  };
}
