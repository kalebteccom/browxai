/// <reference lib="dom" />
// The player entry point. Bundled by `./build.ts` into one self-contained HTML
// file that opens from `file://`: no server, no CDN, no fonts fetched at
// runtime, no network at all. The policy in `shell.html` refuses the remote URLs
// a recorded page brings with it.
//
// An artifact arrives one of two ways. Either the file is embedded in the HTML
// (what a CI job hands a reviewer to double-click), or it is dropped onto the
// page. Both land in the same `load()`.

import { PANELS_SLOT_ID } from "../panel-loader.js";
import { openArtifact, type OpenProgress } from "./artifact-open.js";
import {
  buildTimeline,
  findFirstFailure,
  healthOf,
  idleAt,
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
import { sandboxedPanel } from "./panels/sandbox-panel.js";
import { wsPanel } from "./panels/ws-panel.js";
import { ReplayStage } from "./replay-stage.js";
import {
  bindShell,
  highlightStep,
  renderBanners,
  renderError,
  renderMeta,
  renderPlayhead,
  clearNotice,
  renderNotice,
  renderProgress,
  renderStepDetail,
  renderSteps,
  renderStrip,
  setState,
  type Shell,
} from "./view.js";

export const EMBEDDED_ARTIFACT_ID = "browx-embedded-artifact";

interface Session {
  model: TimelineModel;
  stage: ReplayStage | undefined;
  /** The network / WS / console / coverage views. Synced to the playhead like
   *  the stage, and the only other thing a seek has to tell. */
  panels: PanelHost | undefined;
  t: number;
  skipIdle: boolean;
}

/** The fingerprints of the panels browxai ships, compiled in by the player
 *  build. A manifest panel not on this list asks the reviewer before it runs. */
declare const __FIRST_PARTY_FINGERPRINTS__: readonly string[];

/** The open session, so a panel dropped after load can join it. */
let current: Session | undefined;

let intake: PanelIntake | undefined;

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

function progressText(p: OpenProgress): string {
  if (p.phase === "events") {
    return `Reading log — ${p.events.toLocaleString()} events, ${Math.round(p.bytes / 1024)} KB`;
  }
  return `Opening artifact — ${p.phase}`;
}

function seek(shell: Shell, session: Session, t: number, fromStrip = false): void {
  let target = Math.min(Math.max(0, t), session.model.duration);
  if (session.skipIdle && fromStrip) {
    const idle = idleAt(session.model, target);
    if (idle) target = idle.to;
  }
  session.t = target;
  session.stage?.seek(target);
  session.panels?.seek(target);
  renderPlayhead(shell, target, session.model);
  const index = stepIndexAt(session.model, target);
  highlightStep(shell, index);
  renderStepDetail(shell, session.model.steps[index]);
}

function selectStep(shell: Shell, session: Session, step: Step, at: "before" | "after"): void {
  session.stage?.pause();
  shell.playPause.textContent = "Play";
  seek(shell, session, at === "before" ? step.before : step.after);
  highlightStep(shell, step.index);
  renderStepDetail(shell, step);
  shell.stepDetail.dataset.at = at;
}

function wireStrip(shell: Shell, session: Session): void {
  shell.strip.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement;
    const markStep = target.dataset.stepIndex;
    if (markStep !== undefined && markStep !== "") {
      const step = session.model.steps[Number(markStep)];
      if (step) {
        selectStep(shell, session, step, "after");
        return;
      }
    }
    const rect = shell.strip.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = (ev.clientX - rect.left) / rect.width;
    seek(shell, session, ratio * session.model.duration, true);
  });
}

function wireSteps(shell: Shell, session: Session): void {
  shell.steps.addEventListener("click", (ev) => {
    const li = (ev.target as HTMLElement).closest<HTMLElement>("li.step");
    const index = li?.dataset.stepIndex;
    if (index === undefined) return;
    const step = session.model.steps[Number(index)];
    if (!step) return;
    // A second click on the selected step flips to the other side of it, which
    // is the whole before/after question a reviewer is asking.
    const showAfter =
      shell.stepDetail.dataset.stepIndex === index && shell.stepDetail.dataset.at !== "after";
    selectStep(shell, session, step, showAfter ? "after" : "before");
  });
}

function wireTransport(shell: Shell, session: Session): void {
  shell.playPause.addEventListener("click", () => {
    if (!session.stage) return;
    if (session.stage.isPlaying) {
      session.stage.pause();
      shell.playPause.textContent = "Play";
      return;
    }
    session.stage.play(session.t >= session.model.duration ? 0 : session.t);
    shell.playPause.textContent = "Pause";
  });
  shell.speed.addEventListener("change", () => {
    session.stage?.setSpeed(Number(shell.speed.value) || 1);
  });
  shell.skipIdle.addEventListener("change", () => {
    session.skipIdle = shell.skipIdle.checked;
    session.stage?.setSkipInactive(session.skipIdle);
  });
  shell.jumpFailure.addEventListener("click", () => {
    const failure = findFirstFailure(session.model);
    if (!failure) return;
    selectStep(shell, session, failure, "after");
  });
}

function markFailurePresence(shell: Shell, session: Session): void {
  const failure = findFirstFailure(session.model);
  shell.jumpFailure.disabled = !failure;
  shell.jumpFailure.dataset.failureStep = failure ? String(failure.index) : "";
}

async function load(shell: Shell, bytes: Uint8Array): Promise<void> {
  setState(shell, "loading");
  renderProgress(shell, "Opening artifact…");
  const artifact = await openArtifact(bytes, {
    onProgress: (p) => renderProgress(shell, progressText(p)),
  });
  const model = buildTimeline(artifact.events, { malformed: artifact.malformed });
  // A second artifact replaces the first: its panels, their frames and their
  // message listeners go before the new ones mount.
  const previous = current;
  previous?.panels?.dispose();
  const panelsIn = panelIntake(shell);
  panelsIn.detach();
  const session: Session = {
    model,
    stage: undefined,
    panels: undefined,
    t: 0,
    skipIdle: false,
  };

  renderMeta(shell, artifact.manifest, model);
  renderBanners(shell, healthOf(artifact.manifest, model, artifact.digestVerified));
  renderSteps(shell, model);
  renderStrip(shell, model);
  markFailurePresence(shell, session);

  session.stage = ReplayStage.create(artifact.events, {
    root: shell.stage,
    clockOrigin: artifact.manifest.clockOrigin,
    onTime: (t) => {
      session.t = t;
      session.panels?.seek(t);
      renderPlayhead(shell, t, model);
      highlightStep(shell, stepIndexAt(model, t));
    },
    onFinish: () => {
      shell.playPause.textContent = "Play";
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
    panels: [networkPanel(), wsPanel(), consolePanel(), coveragePanel()],
    seekTo: (t) => seek(shell, session, t),
    tier: artifact.manifest.tier,
  });

  wireStrip(shell, session);
  wireSteps(shell, session);
  wireTransport(shell, session);
  seek(shell, session, 0);
  current = session;
  renderProgress(shell, `${artifact.events.length.toLocaleString()} events`);
  shell.dropzone.hidden = true;
  // Manifest panels mount a task later. The DOM replay above has just built its
  // frame and rendered into it, and a second frame added in the same task keeps
  // Chromium from finishing the first one: the page never fires `load`, and a
  // navigation that waits for it times out. One task is enough, so the panels
  // come in right after, and the player reports `ready` once they are there.
  setTimeout(() => {
    if (current !== session || !session.panels) return;
    for (const manifest of panelsIn.firstParty()) session.panels.add(sandboxedPanel(manifest));
    void panelsIn.attach(session.panels);
    setState(shell, "ready");
  }, 0);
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
            "Could not read that panel.",
            err instanceof Error ? err.message : String(err),
          ),
        );
      return;
    }
    void file
      .arrayBuffer()
      .then((buf) => load(shell, new Uint8Array(buf)))
      .catch((err: unknown) =>
        renderError(shell, err instanceof Error ? err.message : String(err)),
      );
  };
  shell.filePicker.addEventListener("change", () => take(shell.filePicker.files?.[0]));
  for (const name of ["dragenter", "dragover"]) {
    document.addEventListener(name, (ev) => {
      ev.preventDefault();
      shell.dropzone.classList.add("is-over");
    });
  }
  document.addEventListener("dragleave", () => shell.dropzone.classList.remove("is-over"));
  document.addEventListener("drop", (ev) => {
    ev.preventDefault();
    shell.dropzone.classList.remove("is-over");
    take(ev.dataTransfer?.files?.[0]);
  });
}

export function start(): void {
  const shell = bindShell();
  wireInput(shell);
  panelIntake(shell).loadEmbedded(document.getElementById(PANELS_SLOT_ID)?.textContent ?? "");
  const embedded = embeddedArtifact();
  if (!embedded) {
    setState(shell, "empty");
    renderProgress(shell, "Drop a .browx artifact to open it.");
    return;
  }
  void load(shell, embedded).catch((err: unknown) =>
    renderError(shell, err instanceof Error ? err.message : String(err)),
  );
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start);
  } else {
    start();
  }
}
