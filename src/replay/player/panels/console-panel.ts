/// <reference lib="dom" />
// The console panel (RFC 0007 P3). `console/message` and `page/error` merged on
// one clock, filterable by level, with errors distinguishable at a glance.
//
// The merge is the point. An uncaught exception and the `console.error` the app
// logged about it are the same story to a reviewer, and they arrive on two event
// types; splitting them across two lists would make the reader reconstruct the
// order by hand. A page error keeps `source: "page"` so it still reads as the
// harder signal it is.
//
// A text filter narrows the rows on top of the level filter, and a selected row
// opens a details pane with the whole message and, for a page error, its stack.
// Selecting a row also seeks, through the host's delegated `data-t` listener.

import type { ReplayEvent } from "../../schema.js";
import { rawPayload, strField, timeOf, upToIndex, type EventSource } from "./event-index.js";
import { el, formatMs, plural } from "../dom.js";
import type { ViewState } from "../view-state.js";
import type { DetailSection } from "./panel-detail.js";
import type { PanelDef } from "./panel-host.js";
import { mountListPanel, type ListFilter, type ListWindow } from "./panel-list.js";
import { cell, displayText, emptyState, matchesText, row } from "./panel-ui.js";

export const CONSOLE_EVENT_TYPES = ["console/message", "page/error"] as const;

export const CONSOLE_EMPTY = "No console output or page errors in this artifact.";
export const CONSOLE_NONE_YET = "Nothing had been logged by this point on the timeline.";
export const CONSOLE_FILTERED =
  "No messages match the filters by this point on the timeline. Lower the level or clear the text.";

const MAX_ROWS = 400;

export type ConsoleLevel = "debug" | "log" | "info" | "warn" | "error";

/** Ordering for the level filter. `log` and `info` sit together on purpose:
 *  the two are the same thing to every engine that emits them. */
export const LEVEL_SEVERITY: Record<ConsoleLevel, number> = {
  debug: 0,
  log: 1,
  info: 1,
  warn: 2,
  error: 3,
};

const LEVEL_BY_CONSOLE_TYPE: Record<string, ConsoleLevel> = {
  log: "log",
  error: "error",
  assert: "error",
  warning: "warn",
  warn: "warn",
  info: "info",
  debug: "debug",
  trace: "debug",
  verbose: "debug",
};

export interface ConsoleRow {
  /** Identity inside this panel: the row's position once sorted. */
  key: string;
  t: number;
  level: ConsoleLevel;
  source: "console" | "page";
  text: unknown;
  stack?: string;
  /** The raw `type` the page reported, kept when it is not one this build maps —
   *  a level it has never heard of reads as `log` and still says what it was. */
  rawType?: string;
}

export function levelOf(consoleType: string): ConsoleLevel {
  const key = consoleType.toLowerCase();
  return Object.hasOwn(LEVEL_BY_CONSOLE_TYPE, key) ? LEVEL_BY_CONSOLE_TYPE[key]! : "log";
}

function messageRow(event: ReplayEvent): ConsoleRow {
  const type = strField(event, "type", "log");
  const key = type.toLowerCase();
  const level = levelOf(type);
  const built: ConsoleRow = {
    key: "",
    t: timeOf(event),
    level,
    source: "console",
    text: rawPayload(event).text,
  };
  if (!Object.hasOwn(LEVEL_BY_CONSOLE_TYPE, key)) built.rawType = type;
  return built;
}

function errorRow(event: ReplayEvent): ConsoleRow {
  const built: ConsoleRow = {
    key: "",
    t: timeOf(event),
    level: "error",
    source: "page",
    text: rawPayload(event).text,
  };
  const stack = strField(event, "stack", "");
  if (stack !== "") built.stack = stack;
  return built;
}

/** Both types on one clock, ordered. Runs once, at mount. */
export function buildConsoleRows(index: EventSource): ConsoleRow[] {
  const rows = [
    ...index.events("console/message").map(messageRow),
    ...index.events("page/error").map(errorRow),
  ];
  rows.sort((a, b) => a.t - b.t);
  rows.forEach((entry, i) => {
    entry.key = String(i);
  });
  return rows;
}

/** The label a row shows in its level cell. */
export function levelLabel(entry: ConsoleRow): string {
  return entry.source === "page" ? "page error" : (entry.rawType ?? entry.level);
}

/**
 * The newest `limit` messages at or before `t` that pass the level filter and
 * the text filter. The text matches the message and the level label a row shows.
 *
 * The walk runs BACKWARD from the playhead and stops once the window is full,
 * so a seek costs the size of the window rather than the size of the log. The
 * `more` flag says the walk stopped early, which is the honest thing to render
 * when the count of what was skipped was never computed.
 */
export function resolveConsole(
  rows: readonly ConsoleRow[],
  t: number,
  minLevel: ConsoleLevel = "debug",
  limit = MAX_ROWS,
  text = "",
): { rows: ConsoleRow[]; more: boolean; total: number } {
  const floor = LEVEL_SEVERITY[minLevel];
  const total = upToIndex(rows, t, (r) => r.t);
  const picked: ConsoleRow[] = [];
  let i = total - 1;
  for (; i >= 0 && picked.length < limit; i--) {
    const entry = rows[i]!;
    if (
      LEVEL_SEVERITY[entry.level] >= floor &&
      matchesText(text, [entry.text, levelLabel(entry)])
    ) {
      picked.push(entry);
    }
  }
  picked.reverse();
  return { rows: picked, more: i >= 0, total };
}

/**
 * The details of one message, as sections. Pure: it reads the row and nothing
 * else. The message is the full text the row cuts short, and a page error also
 * carries its stack.
 */
export function consoleDetail(entry: ConsoleRow): DetailSection[] {
  const sections: DetailSection[] = [
    {
      id: "general",
      title: "General",
      fields: [
        { label: "Level", value: levelLabel(entry) },
        { label: "Source", value: entry.source === "page" ? "Page error" : "Console API" },
        { label: "Time", value: entry.t, text: `${Math.round(entry.t).toLocaleString()} ms` },
      ],
    },
    { id: "message", title: "Message", text: entry.text, empty: "No message text recorded." },
  ];
  if (entry.source === "page") {
    sections.push({
      id: "stack",
      title: "Stack",
      text: entry.stack,
      empty: "No stack trace recorded.",
    });
  }
  return sections;
}

function rowNode(entry: ConsoleRow): HTMLElement {
  const node = row(entry.t, "prow-console", [
    el("span", "pcell pcell-t", formatMs(entry.t)),
    el("span", "pcell pcell-level", levelLabel(entry)),
    cell(entry.text, "pcell-text"),
  ]);
  node.dataset.level = entry.level;
  node.dataset.source = entry.source;
  if (entry.stack !== undefined) node.title = entry.stack;
  return node;
}

function windowAt(
  rows: readonly ConsoleRow[],
  t: number,
  filter: ListFilter,
): ListWindow<ConsoleRow> {
  const level = filter.choice as ConsoleLevel;
  const resolved = resolveConsole(rows, t, level, MAX_ROWS, filter.text);
  const count = plural(resolved.total, "message");
  const filtered = level !== "debug" || filter.text.trim() !== "";
  return {
    rows: resolved.rows,
    ...(resolved.more ? { note: el("div", "panel-note", "Earlier messages not shown.") } : {}),
    status: filtered ? `${resolved.rows.length.toLocaleString()} of ${count} shown` : count,
    empty: resolved.total === 0 ? CONSOLE_NONE_YET : CONSOLE_FILTERED,
  };
}

const FILTER_OPTIONS: readonly [ConsoleLevel, string][] = [
  ["debug", "All levels"],
  ["info", "Info and above"],
  ["warn", "Warnings and errors"],
  ["error", "Errors only"],
];

export function consolePanel(view?: ViewState): PanelDef {
  let release: (() => void) | undefined;
  return {
    id: "console",
    title: "Console",
    eventTypes: [...CONSOLE_EVENT_TYPES],
    mount(container, api) {
      const rows = buildConsoleRows(api);
      if (rows.length === 0) {
        container.replaceChildren(emptyState(CONSOLE_EMPTY));
        return;
      }
      release = mountListPanel<ConsoleRow>(container, api, view, {
        text: { id: "console-filter", placeholder: "Message or level", key: "log" },
        choice: { id: "console-level", label: "Level", key: "level", options: FILTER_OPTIONS },
        rowClass: "prow-console",
        columns: ["Time", "Level", "Message"],
        detailLabel: "Message details",
        resolve: (t, filter) => windowAt(rows, t, filter),
        renderRow: rowNode,
        // A message never changes once it was logged.
        stateOf: () => "",
        detail: (key) => {
          const entry = rows[Number(key)];
          return (
            entry && {
              heading: `${levelLabel(entry)} at ${formatMs(entry.t)}: ${displayText(entry.text, 80)}`,
              sections: consoleDetail(entry),
            }
          );
        },
      });
    },
    dispose: () => release?.(),
  };
}
