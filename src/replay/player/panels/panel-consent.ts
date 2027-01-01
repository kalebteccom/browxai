/// <reference lib="dom" />
// The confirmation a reviewer sees before a panel that is not part of browxai
// runs (RFC 0007 phase 4). A panel embedded in a replay file, or dropped on the
// player, is code from whoever wrote it, and the player holds the recording the
// reviewer opened. Nothing is mounted, and no event is sent, until the reviewer
// says yes. The default focus is Cancel.
//
// The player keeps its text as plain English literals beside the code that
// shows them, as `view.ts` and the panels do. The consent text is gathered in
// `CONSENT_TEXT` so the wording sits in one place for a review and a test.

import type { PanelManifest } from "../../panel-manifest.js";
import { el } from "../dom.js";

export const CONSENT_TEXT = {
  title: (panel: string): string => `Run the panel "${panel}"?`,
  origin:
    "This panel is not part of browxai. It came with this replay file or was dropped on the player, and it is code written by someone else.",
  authorLabel: "Author",
  authorMissing: "not stated",
  authorNote: "The name comes from the panel itself and nothing checks it.",
  versionLabel: "Version",
  readsLabel: "Event types it reads",
  tierLabel: "Capture tier it needs",
  tierValue: (tier: string): string => `${tier} or higher`,
  timelineLabel: "Timeline actions",
  seekOnSelect: "Can jump the timeline playhead",
  playheadMarker: "Draws markers on the timeline",
  canSee:
    "It can see every recorded event of those types, as stored in the file, with secrets already masked. It receives those events as soon as you select Run panel, for this replay only. It cannot see the page, other event types, your files or your browser data.",
  network:
    "It runs in a sandbox designed for no network access: it blocks network requests, but browsers cannot stop every leak (such as DNS lookups or WebRTC). The recorded data is passed to it all the same. Run it only if you trust where it came from.",
  cancel: "Cancel",
  run: "Run panel",
  declined: (panel: string): string => `The panel "${panel}" was not run.`,
} as const;

export interface ConsentSummary {
  readonly title: string;
  readonly paragraphs: readonly string[];
  readonly rows: ReadonlyArray<readonly [label: string, value: string]>;
}

/** What the confirmation says, as data, so the wording is asserted in a test
 *  and the DOM code below only lays it out. */
export function consentSummary(manifest: PanelManifest): ConsentSummary {
  const actions: string[] = [];
  if (manifest.extensionPoints.includes("seek-on-select")) actions.push(CONSENT_TEXT.seekOnSelect);
  if (manifest.extensionPoints.includes("playhead-marker")) {
    actions.push(CONSENT_TEXT.playheadMarker);
  }
  const rows: Array<readonly [label: string, value: string]> = [
    [CONSENT_TEXT.authorLabel, manifest.author ?? CONSENT_TEXT.authorMissing],
    [CONSENT_TEXT.versionLabel, manifest.version],
    [CONSENT_TEXT.readsLabel, manifest.data.eventTypes.join(", ")],
    [CONSENT_TEXT.tierLabel, CONSENT_TEXT.tierValue(manifest.data.minTier)],
  ];
  if (actions.length > 0) rows.push([CONSENT_TEXT.timelineLabel, actions.join("; ")]);
  return {
    title: CONSENT_TEXT.title(manifest.title),
    paragraphs: [CONSENT_TEXT.origin, CONSENT_TEXT.canSee, CONSENT_TEXT.network],
    rows,
  };
}

/** Ask the reviewer about one panel. Resolves `true` only for the Run button.
 *  Escape, Cancel and anything else that closes the dialog resolve `false`. */
export function askConsent(manifest: PanelManifest): Promise<boolean> {
  const summary = consentSummary(manifest);
  return new Promise((resolve) => {
    const dialog = el("dialog", "panel-consent") as HTMLDialogElement;
    dialog.dataset.panelId = manifest.id;
    dialog.setAttribute("aria-labelledby", "panel-consent-title");
    const title = el("h2", "panel-consent-title", summary.title);
    title.id = "panel-consent-title";
    dialog.append(title);
    const descIds: string[] = [];
    for (let i = 0; i < summary.paragraphs.length; i++) {
      const p = el("p", "panel-consent-text", summary.paragraphs[i]);
      const id = `panel-consent-desc-${i}`;
      p.id = id;
      descIds.push(id);
      dialog.append(p);
    }
    dialog.setAttribute("aria-describedby", descIds.join(" "));
    const list = el("dl", "panel-consent-facts");
    for (const [label, value] of summary.rows) {
      list.append(el("dt", undefined, label), el("dd", undefined, value));
    }
    dialog.append(list);
    if (manifest.author !== undefined) {
      dialog.append(el("p", "panel-consent-note", CONSENT_TEXT.authorNote));
    }

    const buttons = el("div", "panel-consent-buttons");
    const cancel = el("button", "panel-consent-cancel", CONSENT_TEXT.cancel) as HTMLButtonElement;
    cancel.type = "button";
    const run = el("button", "panel-consent-run", CONSENT_TEXT.run) as HTMLButtonElement;
    run.type = "button";
    buttons.append(cancel, run);
    dialog.append(buttons);

    let approved = false;
    cancel.addEventListener("click", () => dialog.close());
    run.addEventListener("click", () => {
      approved = true;
      dialog.close();
    });
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(approved);
    });

    document.body.append(dialog);
    dialog.showModal();
    // Cancel is the default: Enter or Space on a freshly opened dialog declines.
    cancel.focus();
  });
}

export interface ConsentOutcome {
  readonly approved: readonly PanelManifest[];
  readonly declined: readonly PanelManifest[];
}

/** Ask about each panel in turn, one dialog at a time. `ask` is `askConsent` in
 *  the player and a stub in a test. A panel is never approved by default: an
 *  `ask` that rejects counts as a refusal. */
export async function reviewPanels(
  panels: readonly PanelManifest[],
  ask: (manifest: PanelManifest) => Promise<boolean>,
): Promise<ConsentOutcome> {
  const approved: PanelManifest[] = [];
  const declined: PanelManifest[] = [];
  for (const panel of panels) {
    let yes = false;
    try {
      yes = await ask(panel);
    } catch {
      yes = false;
    }
    (yes ? approved : declined).push(panel);
  }
  return { approved, declined };
}
