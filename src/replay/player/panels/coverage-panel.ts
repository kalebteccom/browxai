/// <reference lib="dom" />
// The coverage view (RFC 0007 P3). `annotate/span` events grouped by `label`,
// which is how a reviewer answers the objection the whole replay exists to
// answer: the agent chose what to explore, so which of the paths I asked for did
// it actually exercise?
//
// An UNCLOSED span is the load-bearing case. It means the agent entered the
// path and never came back out — a crash, a timeout, a session cut short — and
// it is exactly the case a summary that only counted closed spans would hide.
// `../model.ts` already tracks it on `Span.open`; this panel renders it as its
// own state, with the word "unclosed" on the row.
//
// The playhead rule is deliberately weaker here than on the other three panels.
// A span that starts later in the session is still coverage, and hiding it until
// the playhead reaches it would answer the reviewer's question wrong. So every
// label is always listed, and the playhead colours the state instead: done,
// active right now, or still ahead.

import type { ReplayEvent } from "../../schema.js";
import { buildSpans, type Span } from "../model.js";
import {
  fromIndex,
  rawPayload,
  strField,
  timeOf,
  upToIndex,
  type EventSource,
} from "./event-index.js";
import { arrowKeysBetween, el, formatMs, pct, plural } from "../dom.js";
import type { PanelDef } from "./panel-host.js";
import { badge, drawIfChanged, EM_DASH, emptyState, headRow, row } from "./panel-ui.js";

export const COVERAGE_EVENT_TYPES = ["annotate/span", "action/result", "assert/result"] as const;

export const COVERAGE_EMPTY = "No coverage spans were recorded in this replay.";

const MAX_STEPS_PER_LABEL = 60;

export type CoverageState = "done" | "active" | "ahead";

export interface CoverageStep {
  t: number;
  tool: string;
  kind: "action" | "assert";
  ok?: boolean;
}

export interface CoverageGroup {
  label: string;
  spans: Span[];
  from: number;
  to: number;
  /** At least one span under this label never closed. */
  unclosed: boolean;
  note?: string;
  steps: CoverageStep[];
  failures: number;
}

export interface CoverageGroupView extends CoverageGroup {
  state: CoverageState;
  /** Steps inside the span that had already run at the playhead. */
  stepsSoFar: number;
}

function stepOf(event: ReplayEvent, kind: "action" | "assert"): CoverageStep {
  const ok = rawPayload(event).ok;
  const step: CoverageStep = { t: timeOf(event), tool: strField(event, "tool", "(unnamed)"), kind };
  if (typeof ok === "boolean") step.ok = ok;
  return step;
}

function allSteps(index: EventSource): CoverageStep[] {
  const steps = [
    ...index.events("action/result").map((e) => stepOf(e, "action")),
    ...index.events("assert/result").map((e) => stepOf(e, "assert")),
  ];
  steps.sort((a, b) => a.t - b.t);
  return steps;
}

/**
 * Steps whose result landed inside the span. `before` is not consulted on
 * purpose: a tool that was already running when the span opened was not run
 * *for* that acceptance criterion.
 *
 * Spans under one label arrive in `from` order and `consumed` clips each range
 * to what the previous one left, so a step is counted once even when an `end`
 * phase with no `start` produced a zero-width span that touches its neighbour.
 */
function stepsIn(steps: readonly CoverageStep[], spans: readonly Span[]): CoverageStep[] {
  const picked: CoverageStep[] = [];
  let consumed = 0;
  for (const span of spans) {
    const start = Math.max(
      consumed,
      fromIndex(steps, span.from, (s) => s.t),
    );
    const end = upToIndex(steps, span.to, (s) => s.t);
    for (let i = start; i < end; i++) picked.push(steps[i]!);
    consumed = Math.max(consumed, end);
  }
  return picked;
}

/** Span bounds without spreading the array into an argument list: a log can
 *  carry more spans than a call frame has room for. */
function bounds(spans: readonly Span[]): { from: number; to: number } {
  let from = Number.POSITIVE_INFINITY;
  let to = 0;
  for (const span of spans) {
    if (span.from < from) from = span.from;
    if (span.to > to) to = span.to;
  }
  return { from: Number.isFinite(from) ? from : 0, to };
}

function groupOf(label: string, spans: Span[], steps: readonly CoverageStep[]): CoverageGroup {
  const inside = stepsIn(steps, spans);
  const note = spans.find((s) => s.note !== undefined)?.note;
  const range = bounds(spans);
  return {
    label,
    spans,
    from: range.from,
    to: range.to,
    unclosed: spans.some((s) => s.open),
    ...(note === undefined ? {} : { note }),
    steps: inside,
    failures: inside.filter((s) => s.ok === false).length,
  };
}

/** Group every span by label. Runs once, at mount. */
export function buildCoverage(index: EventSource): CoverageGroup[] {
  const spans = buildSpans(index.events("annotate/span"), index.duration);
  const steps = allSteps(index);
  const byLabel = new Map<string, Span[]>();
  for (const span of spans) {
    const list = byLabel.get(span.label);
    if (list) list.push(span);
    else byLabel.set(span.label, [span]);
  }
  return [...byLabel.entries()]
    .map(([label, group]) => groupOf(label, group, steps))
    .sort((a, b) => a.from - b.from);
}

export function resolveCoverage(groups: readonly CoverageGroup[], t: number): CoverageGroupView[] {
  return groups.map((group) => {
    const active = group.spans.some((s) => s.from <= t && t < s.to);
    const state: CoverageState = active ? "active" : group.from > t ? "ahead" : "done";
    return { ...group, state, stepsSoFar: upToIndex(group.steps, t, (s) => s.t) };
  });
}

function spanBar(view: CoverageGroupView, duration: number): HTMLElement {
  const bar = el("span", "pcell cov-bar");
  for (const span of view.spans) {
    const seg = el("span", "cov-seg");
    seg.dataset.open = String(span.open);
    seg.style.left = `${pct(span.from, duration)}%`;
    seg.style.width = `${Math.max(0.6, pct(span.to - span.from, duration))}%`;
    seg.title = `${formatMs(span.from)} to ${span.open ? "the end, unclosed" : formatMs(span.to)}`;
    bar.append(seg);
  }
  return bar;
}

/** A badge for an exception only: a span that closed with no failure has none. */
function verdict(view: CoverageGroupView): HTMLElement | undefined {
  if (view.unclosed) return badge("unclosed", "unclosed");
  if (view.failures > 0) return badge(`${view.failures.toLocaleString()} failed`, "fail");
  return undefined;
}

function headerNode(view: CoverageGroupView, duration: number): HTMLElement {
  const node = row(view.from, "prow-cov-head", [
    el("span", "pcell pcell-label", view.label),
    spanBar(view, duration),
    el(
      "span",
      "pcell pcell-steps",
      `${view.stepsSoFar.toLocaleString()} of ${view.steps.length.toLocaleString()}`,
    ),
    el("span", "pcell pcell-state", view.state),
  ]);
  node.dataset.state = view.state;
  node.dataset.key = view.label;
  const exception = verdict(view);
  if (exception) node.append(el("span", "sr-only", ", "), exception);
  if (view.note !== undefined) node.title = view.note;
  return node;
}

function stepNode(step: CoverageStep, t: number, key: string): HTMLElement {
  const node = row(step.t, "prow-cov-step", [
    el("span", "pcell pcell-t", formatMs(step.t)),
    el("span", "pcell pcell-tool", step.tool),
    el("span", "pcell pcell-verdict", step.ok === undefined ? EM_DASH : step.ok ? "ok" : "failed"),
  ]);
  node.dataset.key = key;
  node.dataset.ok = step.ok === undefined ? "unknown" : String(step.ok);
  // Past the playhead, so it is coverage the reviewer has not watched yet.
  if (step.t > t) node.dataset.future = "true";
  return node;
}

interface Ui {
  table: HTMLElement;
  groups: readonly CoverageGroup[];
  duration: number;
  /** The labels whose whole step list the reviewer asked for. */
  expanded: Set<string>;
}

const stepKey = (label: string, i: number): string => `${label} ${i}`;

function groupNode(ui: Ui, view: CoverageGroupView, t: number): HTMLElement {
  const block = el("div", "cov-group");
  block.dataset.label = view.label;
  block.dataset.unclosed = String(view.unclosed);
  block.append(headerNode(view, ui.duration));
  if (view.steps.length === 0) {
    block.append(el("div", "panel-note", "No steps ran inside this span."));
    return block;
  }
  const limit = ui.expanded.has(view.label) ? view.steps.length : MAX_STEPS_PER_LABEL;
  view.steps
    .slice(0, limit)
    .forEach((step, i) => block.append(stepNode(step, t, stepKey(view.label, i))));
  if (view.steps.length > limit) {
    const more = el(
      "button",
      "panel-more",
      `Show ${plural(view.steps.length - limit, "more step")}`,
    );
    (more as HTMLButtonElement).type = "button";
    more.dataset.more = view.label;
    block.append(more);
  }
  return block;
}

function render(ui: Ui, t: number): void {
  const views = resolveCoverage(ui.groups, t);
  const signature = views
    .map((view) => `${view.state} ${view.stepsSoFar} ${ui.expanded.has(view.label)}`)
    .join("\n");
  drawIfChanged(ui.table, signature, () => [
    headRow("prow-cov-head", ["Label", "Span", "Steps", "State"]),
    ...views.map((view) => groupNode(ui, view, t)),
  ]);
}

/** Show every step of a label and put focus on the first one that was hidden,
 *  since the button that had it is gone. */
function expand(ui: Ui, label: string, t: number): void {
  ui.expanded.add(label);
  render(ui, t);
  const first = CSS.escape(stepKey(label, MAX_STEPS_PER_LABEL));
  ui.table.querySelector<HTMLElement>(`[data-key="${first}"]`)?.focus();
}

export function coveragePanel(): PanelDef {
  return {
    id: "coverage",
    title: "Coverage",
    eventTypes: [...COVERAGE_EVENT_TYPES],
    mount(container, api) {
      const groups = buildCoverage(api);
      if (groups.length === 0) {
        container.replaceChildren(emptyState(COVERAGE_EMPTY));
        return;
      }
      const table = el("div", "panel-table");
      const ui: Ui = { table, groups, duration: api.duration, expanded: new Set() };
      container.replaceChildren(table);
      table.addEventListener("click", (ev) => {
        const more = (ev.target as HTMLElement | null)?.closest<HTMLElement>("[data-more]");
        if (more?.dataset.more !== undefined) expand(ui, more.dataset.more, api.playhead());
      });
      arrowKeysBetween(table, ".prow[data-key]");
      api.onSeek((t) => render(ui, t));
      render(ui, api.playhead());
    },
  };
}
