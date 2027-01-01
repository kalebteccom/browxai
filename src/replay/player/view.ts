/// <reference lib="dom" />
// Rendering. Every function here takes the model built in `./model.ts` and
// writes into the shell's fixed element ids, so the wiring in `./main.ts` never
// builds markup and the keystone can assert against stable `data-*` hooks
// rather than against text.

import type { ReplayManifest } from "../schema.js";
import { el, formatMs, pct, plural, scrollWithin } from "./dom.js";
import type { Marker, ReplayHealth, Step, TimelineModel } from "./model.js";
import { displayText } from "./panels/panel-ui.js";

/** Beyond this the strip is unreadable anyway, and one DOM node per marker on a
 *  log full of unknown events would be the player's own jank. */
const MAX_STRIP_MARKERS = 1500;

/** An assertion can compare whole page texts, and the pane scrolls. */
const MAX_DETAIL_CHARS = 5000;

export interface Shell {
  body: HTMLElement;
  meta: HTMLElement;
  banners: HTMLElement;
  stageWrap: HTMLElement;
  stage: HTMLElement;
  stageEmpty: HTMLElement;
  steps: HTMLElement;
  stepDetail: HTMLElement;
  jumpFailure: HTMLButtonElement;
  panelTabs: HTMLElement;
  panelBody: HTMLElement;
  strip: HTMLElement;
  playhead: HTMLElement;
  clock: HTMLElement;
  playPause: HTMLButtonElement;
  speed: HTMLSelectElement;
  skipIdle: HTMLInputElement;
  progress: HTMLElement;
  dropzone: HTMLElement;
  filePicker: HTMLInputElement;
  openFile: HTMLButtonElement;
}

function need<T extends Element>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`replay player: the shell is missing #${id}`);
  return el as unknown as T;
}

export function bindShell(): Shell {
  return {
    body: document.body,
    meta: need("meta"),
    banners: need("banners"),
    stageWrap: need("stage-wrap"),
    stage: need("stage"),
    stageEmpty: need("stage-empty"),
    steps: need("steps"),
    stepDetail: need("step-detail"),
    jumpFailure: need<HTMLButtonElement>("jump-failure"),
    panelTabs: need("panel-tabs"),
    panelBody: need("panel-body"),
    strip: need("strip"),
    playhead: need("playhead"),
    clock: need("clock"),
    playPause: need<HTMLButtonElement>("play-pause"),
    speed: need<HTMLSelectElement>("speed"),
    skipIdle: need<HTMLInputElement>("skip-idle"),
    progress: need("progress"),
    dropzone: need("dropzone"),
    filePicker: need<HTMLInputElement>("file-picker"),
    openFile: need<HTMLButtonElement>("open-file"),
  };
}

export function setState(shell: Shell, state: string): void {
  shell.body.dataset.playerState = state;
}

export function renderMeta(shell: Shell, manifest: ReplayManifest): void {
  shell.meta.replaceChildren(
    el("span", "meta-item", `Session ${manifest.sessionId}`),
    el("span", "meta-item", `Captured at the ${manifest.tier} tier`),
  );
  shell.meta.title = `Recorded by browxai ${manifest.browxaiVersion}, schema version ${manifest.schemaVersion}`;
}

/** `alarm` is for a replay the reviewer cannot take at face value. */
type BannerTone = "alarm" | "note";

function banner(kind: string, tone: BannerTone, title: string, detail: string): HTMLElement {
  const node = el("div", `banner banner-${tone}`);
  node.dataset.kind = kind;
  if (tone === "alarm") node.setAttribute("role", "alert");
  node.append(el("strong", "banner-title", title), el("span", "banner-detail", detail));
  return node;
}

/**
 * The load-bearing one is truncation. A silently short replay is worse than a
 * refused one, so it renders first, in the alarm style, and says which cap
 * tripped and how many events went missing.
 */
export function renderBanners(shell: Shell, health: ReplayHealth): void {
  const out: HTMLElement[] = [];
  const cut = health.truncated;
  if (cut) {
    out.push(
      banner(
        "truncated",
        "alarm",
        "This replay is incomplete.",
        `Capture stopped at ${formatMs(cut.at)} (${cut.reason}) and ${plural(cut.droppedEvents, "event")} ${cut.droppedEvents === 1 ? "was" : "were"} dropped. Nothing after that point was recorded.`,
      ),
    );
  }
  if (health.unknownTypes.length > 0) {
    const summary = health.unknownTypes.map((u) => `${u.type} (${u.count})`).join(", ");
    out.push(
      banner(
        "unknown",
        "note",
        "Recorded by a newer browxai.",
        `This player marks ${plural(health.unknownTypes.length, "event type")} on the timeline without rendering ${health.unknownTypes.length === 1 ? "it" : "them"}: ${summary}.`,
      ),
    );
  }
  if (health.malformed > 0) {
    out.push(
      banner(
        "malformed",
        "note",
        "Part of the log is unreadable.",
        `Skipped ${plural(health.malformed, "line")} of invalid JSON.`,
      ),
    );
  }
  if (health.digestVerified === false) {
    out.push(
      banner(
        "digest",
        "alarm",
        "Integrity check failed.",
        "The event log or an archive asset does not match the checksum saved with this replay. Treat it as untrusted.",
      ),
    );
  } else if (health.digestVerified === undefined) {
    const detail =
      health.digestSkippedReason === "too-large"
        ? "This log exceeds the browser check limit, so its checksum was not verified."
        : health.digestSkippedReason === "no-crypto"
          ? "This browser lacks Web Crypto SHA-256 here and this log exceeds the fallback check limit, so its checksum was not verified."
          : "This log was too large to hash, or this browser cannot hash it here.";
    out.push(banner("digest-skipped", "note", "Integrity not checked.", detail));
  }
  shell.banners.replaceChildren(...out);
}

/** An action that worked is the default and says nothing. An assertion says how
 *  it went either way, because that is the answer the reviewer came for. */
function stepLabel(step: Step): string {
  if (step.ok === undefined) return "No result";
  if (!step.ok) return "Failed";
  return step.kind === "assert" ? "Passed" : "";
}

export function renderSteps(shell: Shell, model: TimelineModel): void {
  const items = model.steps.map((step) => {
    const li = el("li", "step");
    li.dataset.stepIndex = String(step.index);
    li.dataset.tool = step.tool;
    li.dataset.ok = step.ok === undefined ? "unknown" : String(step.ok);
    const row = el("button", "step-row") as HTMLButtonElement;
    row.type = "button";
    const verdict = stepLabel(step);
    const cells = [
      el("span", "step-n", String(step.index + 1)),
      el("span", "step-tool", step.tool),
      el("span", "step-verdict", verdict),
      el("span", "step-t", formatMs(step.after)),
    ];
    cells.forEach((cell, i) => {
      if (i > 0) row.append(el("span", "sr-only", ", "));
      row.append(cell);
    });
    li.append(row);
    return li;
  });
  if (items.length === 0) items.push(el("li", "step-empty", "No actions in this artifact."));
  shell.steps.replaceChildren(...items);
  // The pane is redrawn when its step index changes, and this is another log.
  shell.stepDetail.replaceChildren();
}

/** Playback calls this on every tick, so it touches the list only when the
 *  playhead enters another step. */
export function highlightStep(shell: Shell, index: number): void {
  const before = shell.steps.querySelector<HTMLElement>("li.is-current");
  if (before?.dataset.stepIndex === String(index)) return;
  before?.classList.remove("is-current");
  before?.querySelector(".step-row")?.removeAttribute("aria-current");
  const now = shell.steps.querySelector<HTMLElement>(`li[data-step-index="${index}"]`);
  if (!now) return;
  now.classList.add("is-current");
  now.querySelector(".step-row")?.setAttribute("aria-current", "step");
  scrollWithin(shell.steps, now);
}

function detailRow(label: string, value: unknown): HTMLElement {
  const row = el("div", "detail-row");
  row.append(
    el("span", "detail-label", label),
    el("span", "detail-value", displayText(value, MAX_DETAIL_CHARS)),
  );
  return row;
}

function sideButton(at: "before" | "after", label: string, t: number): HTMLElement {
  const node = el("button", "detail-side", `${label} ${formatMs(t)}`) as HTMLButtonElement;
  node.type = "button";
  node.dataset.at = at;
  return node;
}

/** The step the playhead is in: a button for the page before it and one for the
 *  page after it, then whatever the assertion compared. The tool and the verdict
 *  are on the step's own row. */
export function renderStepDetail(shell: Shell, step: Step | undefined, t: number): void {
  const pane = shell.stepDetail;
  const index = step ? String(step.index) : "";
  if (pane.dataset.stepIndex !== index || pane.childElementCount === 0) {
    pane.dataset.stepIndex = index;
    pane.replaceChildren(...(step ? stepDetailNodes(step) : [emptyDetail()]));
  }
  if (!step) return;
  for (const node of Array.from(pane.querySelectorAll<HTMLElement>(".detail-side"))) {
    const at = node.dataset.at === "before" ? step.before : step.after;
    node.setAttribute("aria-pressed", String(Math.round(at) === Math.round(t)));
  }
}

function emptyDetail(): HTMLElement {
  return el("div", "detail-empty", "Select a step to see the page before and after it.");
}

function stepDetailNodes(step: Step): HTMLElement[] {
  const sides = el("div", "detail-sides");
  sides.append(
    sideButton("before", "Before", step.before),
    sideButton("after", "After", step.after),
  );
  const rows = [sides];
  if (step.error) rows.push(detailRow("Error", step.error));
  if (step.expected !== undefined) rows.push(detailRow("Expected", step.expected));
  if (step.actual !== undefined) rows.push(detailRow("Actual", step.actual));
  return rows;
}

/** A marker is a pointer shortcut. The strip itself takes the keyboard, and the
 *  step list holds the same steps as buttons. */
function markerNode(marker: Marker, duration: number): HTMLElement {
  const node = el("span", `mark mark-${marker.kind}`);
  if (marker.step !== undefined) node.dataset.stepIndex = String(marker.step);
  node.style.left = `${pct(marker.t, duration)}%`;
  node.title = `${marker.label} at ${formatMs(marker.t)}`;
  return node;
}

export function renderStrip(shell: Shell, model: TimelineModel): void {
  const nodes: HTMLElement[] = [];
  for (const range of model.idle) {
    const band = el("div", "idle-band");
    band.style.left = `${pct(range.from, model.duration)}%`;
    band.style.width = `${pct(range.to - range.from, model.duration)}%`;
    nodes.push(band);
  }
  for (const span of model.spans) {
    const band = el("div", "span-band");
    band.style.left = `${pct(span.from, model.duration)}%`;
    band.style.width = `${Math.max(0.4, pct(span.to - span.from, model.duration))}%`;
    band.title = span.note ? `${span.label}: ${span.note}` : span.label;
    nodes.push(band);
  }
  const markers = model.markers.slice(0, MAX_STRIP_MARKERS);
  for (const marker of markers) nodes.push(markerNode(marker, model.duration));
  shell.strip.replaceChildren(...nodes, shell.playhead);
  shell.strip.setAttribute("aria-valuemax", String(Math.round(model.duration)));
  // The clock grows from "9.9s" to "10.0s" as it runs. Its widest text is known
  // here, so the strip beside it keeps its width.
  shell.clock.style.minWidth = `${clockText(model.duration, model).length}ch`;
}

function clockText(t: number, model: TimelineModel): string {
  return `${formatMs(t)} / ${formatMs(model.duration)}`;
}

export function renderPlayhead(shell: Shell, t: number, model: TimelineModel): void {
  shell.playhead.style.left = `${pct(t, model.duration)}%`;
  shell.clock.textContent = clockText(t, model);
  shell.clock.dataset.t = String(Math.round(t));
  shell.strip.setAttribute("aria-valuenow", String(Math.round(t)));
  shell.strip.setAttribute("aria-valuetext", clockText(t, model));
}

export function renderPlaying(shell: Shell, playing: boolean): void {
  shell.playPause.textContent = playing ? "Pause" : "Play";
}

export function renderProgress(shell: Shell, text: string): void {
  shell.progress.textContent = text;
}

export function renderError(shell: Shell, message: string): void {
  setState(shell, "error");
  shell.banners.replaceChildren(banner("error", "alarm", "Could not open this artifact.", message));
}

/** A notice beside whatever banners the artifact earned, for a problem that does
 *  not stop the replay. One at a time: a new notice replaces the last. */
export function renderNotice(shell: Shell, title: string, detail: string): void {
  clearNotice(shell);
  const node = banner("panels", "note", title, detail);
  node.classList.add("banner-notice");
  shell.banners.append(node);
}

export function clearNotice(shell: Shell): void {
  for (const node of Array.from(shell.banners.querySelectorAll(".banner-notice"))) node.remove();
}
