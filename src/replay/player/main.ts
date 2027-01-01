/// <reference lib="dom" />
// The player entry point. Bundled by `./build.ts` into one self-contained HTML
// file that opens from `file://`: no server, no CDN, no fonts fetched at
// runtime, no network at all. The policy in `shell.html` refuses the remote URLs
// a recorded page brings with it.
//
// An artifact arrives one of two ways. Either the file is embedded in the HTML
// (what a CI job hands a reviewer to double-click), or it is dropped onto the
// page. Both land in the same `load()`.

import { ARTIFACT_LIMITS } from "../limits.js";
import { PANELS_SLOT_ID } from "../panel-loader.js";
import { openArtifact, type OpenProgress } from "./artifact-open.js";
import { arrowKeysBetween, plural } from "./dom.js";
import {
  buildTimeline,
  findFirstFailure,
  healthOf,
  idleAt,
  seekForKey,
  stepIndexAt,
  type Step,
  type TimelineModel,
} from "./model.js";
import { consolePanel } from "./panels/console-panel.js";
import { coveragePanel } from "./panels/coverage-panel.js";
import { indexEvents } from "./panels/event-index.js";
import { networkPanel } from "./panels/network-panel.js";
import { createPanelIntake, type PanelIntake } from "./panel-intake.js";
import { askConsent } from "./panels/panel-consent.js";
import { mountPanels, type PanelHost } from "./panels/panel-host.js";
import { formatBytes } from "./panels/panel-ui.js";
import { sandboxedPanel } from "./panels/sandbox-panel.js";
import { wsPanel } from "./panels/ws-panel.js";
import { ReplayStage } from "./replay-stage.js";
import { keepFitted } from "./stage-fit.js";
import {
  bindShell,
  highlightStep,
  renderBanners,
  renderError,
  renderMeta,
  renderPlayhead,
  renderPlaying,
  clearNotice,
  renderNotice,
  renderProgress,
  renderStepDetail,
  renderSteps,
  renderStrip,
  setState,
  type Shell,
} from "./view.js";
import { createViewState, type ViewState } from "./view-state.js";

export const EMBEDDED_ARTIFACT_ID = "browx-embedded-artifact";

/** Reject oversized files before reading the whole archive into memory. */
const MAX_FILE_BYTES = ARTIFACT_LIMITS.archiveBytes + 4 * 1024 * 1024;

const PHASE_LABELS: Record<Exclude<OpenProgress["phase"], "events">, string> = {
  directory: "Reading archive index…",
  manifest: "Reading metadata…",
  verify: "Checking integrity…",
  done: "Opening replay…",
};

interface Session {
  model: TimelineModel;
  stage: ReplayStage | undefined;
  /** The network / WS / console / coverage views. Synced to the playhead like
   *  the stage, and the only other thing a seek has to tell. */
  panels: PanelHost | undefined;
  t: number;
  /** Playback reached the end of the recorded page. That can be short of the
   *  timeline's end, so Play goes by this to start over. */
  finished: boolean;
}

/** The fingerprints of the panels browxai ships, compiled in by the player
 *  build. A manifest panel not on this list asks the reviewer before it runs. */
declare const __FIRST_PARTY_FINGERPRINTS__: readonly string[];

/** The open session, so a panel dropped after load can join it. */
let current: Session | undefined;

let intake: PanelIntake | undefined;

/** Each request to open an artifact has a number. The newest one on screen
 *  is `shownOpen`: an older one that finishes reading after it is dropped, so
 *  the file picked last ends up on screen. A newer one that fails leaves an
 *  older one still reading to open. */
let latestOpen = 0;
let shownOpen = 0;
const reading = new Set<number>();

/** The open tab, the playhead, the filters and the playback options, in the
 *  URL. Set by `start`. */
let view: ViewState | undefined;

/** The start of the recording is the default, so it is not written. */
function keepTime(t: number): void {
  view?.set("t", t > 0 ? String(Math.round(t)) : "");
}

function keptTime(): number {
  const t = Number(view?.get("t"));
  return Number.isFinite(t) ? t : 0;
}

function panelIntake(shell: Shell): PanelIntake {
  intake ??= createPanelIntake({
    // A bundle built without the define has no first-party panels: every manifest
    // panel then asks before it runs.
    pinned: typeof __FIRST_PARTY_FINGERPRINTS__ === "undefined" ? [] : __FIRST_PARTY_FINGERPRINTS__,
    ask: askConsent,
    toDef: (manifest) => sandboxedPanel(manifest),
    notice: (text) => (text ? renderNotice(shell, text.title, text.detail) : clearNotice(shell)),
    progress: (text) => renderProgress(shell, text),
  });
  return intake;
}

function decodeBase64(text: string): Uint8Array {
  const binary = atob(text.replace(/\s+/g, ""));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function embeddedArtifact(): Uint8Array | undefined {
  const node = document.getElementById(EMBEDDED_ARTIFACT_ID);
  const text = node?.textContent?.trim();
  return text ? decodeBase64(text) : undefined;
}

/** Resolves once this document has fired `load`. rrweb opens the document of its
 *  frame and never closes it, and an open child document holds back the parent's
 *  `load`. A kept time renders the recorded page at once, so a replay built
 *  before `load` keeps the tab loading for good. */
function pageLoaded(): Promise<void> {
  if (document.readyState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    window.addEventListener("load", () => setTimeout(resolve, 0), { once: true });
  });
}

function progressText(p: OpenProgress): string {
  if (p.phase === "events") {
    return `Reading log: ${plural(p.events, "event")}, ${formatBytes(p.bytes)}`;
  }
  return PHASE_LABELS[p.phase];
}

/** Move the playhead to `t` and pause there. `step` names the step to show when
 *  the caller picked one: the end of a step can also be the start of the next. */
function seek(shell: Shell, session: Session, t: number, step?: Step): void {
  const target = Math.min(Math.max(0, t), session.model.duration);
  session.t = target;
  session.finished = false;
  session.stage?.seek(target);
  renderPlaying(shell, false);
  session.panels?.seek(target);
  renderPlayhead(shell, target, session.model);
  const index = step?.index ?? stepIndexAt(session.model, target);
  highlightStep(shell, index);
  renderStepDetail(shell, session.model.steps[index], target);
  keepTime(target);
}

function selectStep(shell: Shell, session: Session, step: Step, at: "before" | "after"): void {
  seek(shell, session, at === "before" ? step.before : step.after, step);
}

function stepOf(session: Session, node: HTMLElement | null): Step | undefined {
  const index = node?.dataset.stepIndex;
  return index ? session.model.steps[Number(index)] : undefined;
}

// The shell outlives an artifact, so its listeners are attached once and act on
// whatever session is open.

function wireStrip(shell: Shell): void {
  const seekAtClientX = (clientX: number): void => {
    if (!current) return;
    const rect = shell.strip.getBoundingClientRect();
    if (rect.width <= 0) return;
    const t = ((clientX - rect.left) / rect.width) * current.model.duration;
    const idle = shell.skipIdle.checked ? idleAt(current.model, t) : undefined;
    seek(shell, current, idle ? idle.to : t);
  };
  let dragPointerId: number | undefined;
  let suppressClick = false;
  shell.strip.addEventListener("pointerdown", (ev) => {
    suppressClick = false;
    if (!current || ev.button !== 0) return;
    if ((ev.target as HTMLElement).closest(".mark")) return;
    dragPointerId = ev.pointerId;
    suppressClick = true;
    shell.strip.setPointerCapture?.(ev.pointerId);
    seekAtClientX(ev.clientX);
  });
  shell.strip.addEventListener("pointermove", (ev) => {
    if (dragPointerId !== ev.pointerId) return;
    seekAtClientX(ev.clientX);
  });
  const endDrag = (ev: PointerEvent): void => {
    if (dragPointerId !== ev.pointerId) return;
    dragPointerId = undefined;
    shell.strip.releasePointerCapture?.(ev.pointerId);
  };
  shell.strip.addEventListener("pointerup", endDrag);
  shell.strip.addEventListener("pointercancel", (ev) => {
    suppressClick = false;
    endDrag(ev);
  });
  shell.strip.addEventListener("click", (ev) => {
    if (!current) return;
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    const step = stepOf(current, (ev.target as HTMLElement).closest<HTMLElement>(".mark"));
    if (step) {
      selectStep(shell, current, step, "after");
      return;
    }
    seekAtClientX(ev.clientX);
  });
  shell.strip.addEventListener("keydown", (ev) => {
    if (!current || ev.altKey || ev.ctrlKey || ev.metaKey) return;
    const t = seekForKey(ev.key, current.t, current.model.duration);
    if (t === undefined) return;
    ev.preventDefault();
    seek(shell, current, t);
  });
}

function wireSteps(shell: Shell): void {
  shell.steps.addEventListener("click", (ev) => {
    if (!current) return;
    const step = stepOf(current, (ev.target as HTMLElement).closest<HTMLElement>("li.step"));
    if (step) selectStep(shell, current, step, "after");
  });
  arrowKeysBetween(shell.steps, ".step-row");
  shell.stepDetail.addEventListener("click", (ev) => {
    const side = (ev.target as HTMLElement).closest<HTMLElement>(".detail-side")?.dataset.at;
    if (!current || side === undefined) return;
    const step = stepOf(current, shell.stepDetail);
    if (step) selectStep(shell, current, step, side === "before" ? "before" : "after");
  });
}

function wireTransport(shell: Shell): void {
  shell.playPause.addEventListener("click", () => {
    if (!current?.stage) return;
    if (current.stage.isPlaying) {
      current.stage.pause();
      renderPlaying(shell, false);
      keepTime(current.t);
      return;
    }
    const over = current.finished || current.t >= current.model.duration;
    current.finished = false;
    current.stage.play(over ? 0 : current.t);
    renderPlaying(shell, true);
  });
  const changed = (): void => {
    view?.set("speed", shell.speed.value === "1" ? "" : shell.speed.value);
    view?.set("idle", shell.skipIdle.checked ? "skip" : "");
    applyPlaybackOptions(shell);
  };
  shell.speed.addEventListener("change", changed);
  shell.skipIdle.addEventListener("change", changed);
  shell.jumpFailure.addEventListener("click", () => {
    const failure = current && findFirstFailure(current.model);
    if (current && failure) selectStep(shell, current, failure, "after");
  });
}

/** Put the kept speed and Skip idle back on their controls. */
function readPlaybackOptions(shell: Shell): void {
  shell.speed.value = view?.get("speed") || "1";
  // A value from the URL that is not an option selects nothing.
  if (shell.speed.selectedIndex < 0) shell.speed.value = "1";
  shell.skipIdle.checked = view?.get("idle") === "skip";
}

/** The controls keep their values when another artifact opens, so its stage
 *  takes them from the controls too. */
function applyPlaybackOptions(shell: Shell): void {
  current?.stage?.setSpeed(Number(shell.speed.value) || 1);
  current?.stage?.setSkipInactive(shell.skipIdle.checked);
}

function markFailurePresence(shell: Shell, session: Session): void {
  const failure = findFirstFailure(session.model);
  shell.jumpFailure.hidden = !failure;
  shell.jumpFailure.dataset.failureStep = failure ? String(failure.index) : "";
}

/** Read and open one artifact, numbered as described at `latestOpen`. */
function open(shell: Shell, bytes: Promise<Uint8Array>, fileName?: string): void {
  const request = ++latestOpen;
  reading.add(request);
  void bytes
    .then((b) => load(shell, b, request))
    .catch((err: unknown) => {
      reading.delete(request);
      if (request > shownOpen) failedToOpen(shell, err, fileName);
    })
    .finally(() => reading.delete(request));
}

async function load(shell: Shell, bytes: Uint8Array, request: number): Promise<void> {
  if (request < shownOpen) return;
  setState(shell, "loading");
  renderProgress(shell, "Opening artifact…");
  const artifact = await openArtifact(bytes, {
    onProgress: (p) => {
      if (request === Math.max(...reading)) renderProgress(shell, progressText(p));
    },
  });
  if (request < shownOpen) return;
  shownOpen = request;
  const model = buildTimeline(artifact.events, { malformed: artifact.malformed });
  // A second artifact replaces the first: its panels, their frames, its stage
  // and their listeners go before the new ones mount. The time in the URL was a
  // time in the first one.
  const previous = current;
  current = undefined;
  previous?.panels?.dispose();
  previous?.stage?.destroy();
  if (previous) keepTime(0);
  const panelsIn = panelIntake(shell);
  panelsIn.detach();
  const session: Session = { model, stage: undefined, panels: undefined, t: 0, finished: false };

  renderMeta(shell, artifact.manifest);
  renderBanners(
    shell,
    healthOf(artifact.manifest, model, artifact.digestVerified, artifact.digestSkippedReason),
  );
  renderSteps(shell, model);
  renderStrip(shell, model);
  markFailurePresence(shell, session);

  session.stage = ReplayStage.create(artifact.events, {
    root: shell.stage,
    clockOrigin: artifact.manifest.clockOrigin,
    onTime: (t) => {
      const index = stepIndexAt(model, t);
      session.t = t;
      session.panels?.seek(t);
      renderPlayhead(shell, t, model);
      highlightStep(shell, index);
      renderStepDetail(shell, model.steps[index], t);
    },
    onFinish: () => {
      session.finished = true;
      renderPlaying(shell, false);
      keepTime(session.t);
    },
  });
  shell.stageEmpty.hidden = session.stage !== undefined;
  shell.playPause.disabled = session.stage === undefined;

  // The panels are a pure function of the log and the playhead: they get the
  // event index and a way to move the playhead, and nothing else. That
  // constraint is what P4 exposes as `registerPanel`.
  session.panels = mountPanels({
    tabs: shell.panelTabs,
    body: shell.panelBody,
    index: indexEvents(artifact.events),
    panels: [networkPanel(view, artifact.assets), wsPanel(), consolePanel(view), coveragePanel()],
    seekTo: (t) => seek(shell, session, t),
    open: view?.get("tab"),
    onOpen: (id) => view?.set("tab", id),
    tier: artifact.manifest.tier,
  });

  current = session;
  applyPlaybackOptions(shell);
  seek(shell, session, keptTime());
  renderProgress(shell, "");
  // Manifest panels mount a task later, after the DOM replay above has built its
  // frame, and the player reports `ready` once they are there.
  setTimeout(() => {
    if (current !== session || !session.panels) return;
    for (const manifest of panelsIn.firstParty()) session.panels.add(sandboxedPanel(manifest));
    void panelsIn.attach(session.panels);
    setState(shell, "ready");
  }, 0);
}

/** A file that does not open leaves an open replay as it was. */
function failedToOpen(shell: Shell, err: unknown, fileName?: string): void {
  const message = err instanceof Error ? err.message : String(err);
  const what = fileName ? `Could not open ${fileName}.` : "Could not open that file.";
  renderProgress(shell, "");
  // Another file is still reading: it opens, and this one gets a notice.
  if (!current && reading.size > 0) {
    renderNotice(shell, `${what} Another one is still opening.`, message);
    return;
  }
  if (!current) {
    renderError(shell, fileName ? `${what} ${message}` : message);
    return;
  }
  setState(shell, "ready");
  renderNotice(shell, `${what} The open replay is unchanged.`, message);
}

function wireInput(shell: Shell): void {
  const take = (file: File | undefined): void => {
    if (!file) return;
    if (/\.json$/i.test(file.name)) {
      void panelIntake(shell)
        .takeFile(file)
        .catch((err: unknown) =>
          renderNotice(
            shell,
            `Could not read panel ${file.name}.`,
            err instanceof Error ? err.message : String(err),
          ),
        );
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      failedToOpen(
        shell,
        new Error(
          `File is ${formatBytes(file.size)}, which exceeds the ${formatBytes(MAX_FILE_BYTES)} limit.`,
        ),
        file.name,
      );
      return;
    }
    open(
      shell,
      file.arrayBuffer().then((buf) => new Uint8Array(buf)),
      file.name,
    );
  };
  shell.filePicker.addEventListener("change", () => {
    take(shell.filePicker.files?.[0]);
    // Picking the same file again counts as a change only from an empty value.
    shell.filePicker.value = "";
  });
  shell.openFile.addEventListener("click", () => shell.filePicker.click());
  for (const name of ["dragenter", "dragover"]) {
    document.addEventListener(name, (ev) => {
      ev.preventDefault();
      // Dragged text or a link is not something the player can open.
      if ((ev as DragEvent).dataTransfer?.types.includes("Files")) {
        shell.dropzone.classList.add("is-over");
      }
    });
  }
  document.addEventListener("dragleave", (ev) => {
    // Moving between two elements also fires this. Only leaving the page has no
    // element on the other side.
    if (ev.relatedTarget === null) shell.dropzone.classList.remove("is-over");
  });
  document.addEventListener("drop", (ev) => {
    ev.preventDefault();
    shell.dropzone.classList.remove("is-over");
    take(ev.dataTransfer?.files?.[0]);
  });
}

export function start(): void {
  const shell = bindShell();
  view = createViewState();
  wireInput(shell);
  wireStrip(shell);
  wireSteps(shell);
  wireTransport(shell);
  readPlaybackOptions(shell);
  keepFitted(shell.stageWrap, shell.stage);
  view.onNavigate(() => {
    if (!current) return;
    current.panels?.select(view?.get("tab") || "network");
    readPlaybackOptions(shell);
    applyPlaybackOptions(shell);
    seek(shell, current, keptTime());
  });
  panelIntake(shell).loadEmbedded(document.getElementById(PANELS_SLOT_ID)?.textContent ?? "");
  let embedded: Uint8Array | undefined;
  try {
    embedded = embeddedArtifact();
  } catch (err: unknown) {
    renderError(
      shell,
      `The embedded replay data is corrupt (${err instanceof Error ? err.message : String(err)}).`,
    );
    return;
  }
  if (!embedded) {
    setState(shell, "empty");
    return;
  }
  open(
    shell,
    pageLoaded().then(() => embedded),
  );
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
}
