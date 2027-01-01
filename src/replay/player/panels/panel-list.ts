/// <reference lib="dom" />
// The list-with-details view the network and console panels share: a toolbar
// with a text filter and one choice, the rows up to the playhead, and a pane
// with the selected row in full. A panel supplies what its rows are and how one
// is drawn. The filters are kept through `ViewState`: the choice in the URL, typed text in `history.state`.

import { arrowKeysBetween, el, scrollWithin } from "../dom.js";
import type { ViewKey, ViewState } from "../view-state.js";
import { clearDetail, detailPane, renderDetail, type DetailSection } from "./panel-detail.js";
import type { PanelApi } from "./panel-host.js";
import {
  choiceFilter,
  drawIfChanged,
  emptyState,
  headRow,
  setCurrent,
  setSelected,
  textFilter,
} from "./panel-ui.js";

export interface ListFilter {
  text: string;
  /** The value of the chosen option. */
  choice: string;
}

/** The rows at one playhead position, under one filter. */
export interface ListWindow<Row> {
  rows: readonly Row[];
  /** A line above the rows saying what the window left out. */
  note?: HTMLElement;
  /** The count line in the toolbar. */
  status: string;
  /** What to say when there are no rows. */
  empty: string;
}

export interface ListPanelOptions<Row extends { key: string }> {
  text: { id: string; placeholder: string; key: ViewKey };
  choice: {
    id: string;
    label: string;
    key: ViewKey;
    /** The first option is the default. */
    options: readonly (readonly [value: string, label: string])[];
  };
  rowClass: string;
  columns: readonly string[];
  detailLabel: string;
  resolve(t: number, filter: ListFilter): ListWindow<Row>;
  renderRow(row: Row): HTMLElement;
  /** What can change about a row that keeps its key. */
  stateOf(row: Row): string;
  detail(key: string): { heading: string; sections: readonly DetailSection[] } | undefined;
}

const ROW = ".prow[data-key]";

/** Build the view in `container`. Returns what releases it. */
export function mountListPanel<Row extends { key: string }>(
  container: HTMLElement,
  api: PanelApi,
  view: ViewState | undefined,
  opts: ListPanelOptions<Row>,
): () => void {
  const text = textFilter(opts.text.id, "Filter", opts.text.placeholder);
  const choice = choiceFilter(opts.choice.id, opts.choice.label, opts.choice.options);
  const status = el("span", "panel-status");
  status.setAttribute("role", "status");
  const toolbar = el("div", "panel-toolbar");
  toolbar.append(text.label, choice.label, status);
  const table = el("div", "panel-table");
  const detail = detailPane(opts.detailLabel);
  const split = el("div", "panel-split");
  split.append(detail, table);
  container.classList.add("panel-list");
  container.replaceChildren(toolbar, split);

  let selected: string | undefined;
  let scrolledTo: string | undefined;

  const draw = (): void => {
    const shown = opts.resolve(api.playhead(), {
      text: text.input.value,
      choice: choice.select.value,
    });
    status.textContent = shown.status;
    const currentKey = shown.rows[shown.rows.length - 1]?.key;
    drawIfChanged(table, signatureOf(shown, opts), () =>
      rowNodes(shown, opts, { selected, current: currentKey }),
    );
    // Playback scrolls when the current row changes. A redraw at the same place
    // leaves the reviewer's scroll alone.
    if (currentKey === scrolledTo) return;
    scrolledTo = currentKey;
    const node = table.querySelector<HTMLElement>('[data-current="true"]');
    const head = table.querySelector<HTMLElement>(".prow-head");
    if (node) scrollWithin(table, node, head?.offsetHeight);
  };

  const readView = (): void => {
    text.input.value = view?.get(opts.text.key) ?? "";
    choice.select.value = view?.get(opts.choice.key) ?? "";
    // A value that is not an option, "" included, selects nothing.
    if (choice.select.selectedIndex < 0) choice.select.selectedIndex = 0;
  };
  const refilter = (): void => {
    view?.set(opts.text.key, text.input.value.trim());
    view?.set(opts.choice.key, choice.select.selectedIndex > 0 ? choice.select.value : "");
    draw();
  };
  text.input.addEventListener("input", refilter);
  choice.select.addEventListener("change", refilter);

  table.addEventListener("click", (ev) => {
    const key = (ev.target as HTMLElement | null)?.closest<HTMLElement>(ROW)?.dataset.key;
    if (key === undefined) return;
    selected = key;
    for (const node of Array.from(table.querySelectorAll<HTMLElement>(ROW))) {
      setSelected(node, node.dataset.key === key);
    }
    const found = opts.detail(key);
    if (found) renderDetail(detail, found.heading, found.sections);
    else clearDetail(detail);
  });
  arrowKeysBetween(table, ROW);

  readView();
  api.onSeek(draw);
  draw();
  const stop = view?.onNavigate(() => {
    readView();
    draw();
  });
  return () => stop?.();
}

function signatureOf<Row extends { key: string }>(
  shown: ListWindow<Row>,
  opts: ListPanelOptions<Row>,
): string {
  if (shown.rows.length === 0) return shown.empty;
  const rows = shown.rows.map((row) => `${row.key} ${opts.stateOf(row)}`);
  return [shown.note?.textContent ?? "", ...rows].join("\n");
}

function rowNodes<Row extends { key: string }>(
  shown: ListWindow<Row>,
  opts: ListPanelOptions<Row>,
  marks: { selected: string | undefined; current: string | undefined },
): HTMLElement[] {
  if (shown.rows.length === 0) return [emptyState(shown.empty)];
  const rows = shown.rows.map((row) => {
    const node = opts.renderRow(row);
    node.dataset.key = row.key;
    setSelected(node, row.key === marks.selected);
    setCurrent(node, row.key === marks.current);
    return node;
  });
  return [headRow(opts.rowClass, opts.columns), ...(shown.note ? [shown.note] : []), ...rows];
}
