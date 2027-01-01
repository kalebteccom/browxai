// How manifest panels get from a file, or a drop, to a mounted tab (RFC 0007
// phase 4). One rule shapes it: a panel that is not first-party runs only after
// the reviewer confirms, and nothing reaches it before then.
//
//   - a first-party panel (its fingerprint is pinned in the player build)
//     mounts with the built-in panels, with no question.
//   - every other panel, embedded or dropped, goes through `reviewPanels`. The
//     reviewer sees one confirmation per panel, in turn, and only an approved
//     panel is turned into a `PanelDef` and added to the host.
//   - a manifest that fails validation never gets as far as a question.
//
// DOM-free: the question, the notice and the mount are passed in, so the flow is
// tested without a browser.

import {
  describeRefusals,
  isFirstParty,
  loadPanelText,
  mergePanels,
  panelFileSizeError,
  readPanels,
  type PanelRefusal,
} from "../panel-loader.js";
import type { PanelManifest } from "../panel-manifest.js";
import { CONSENT_TEXT, reviewPanels } from "./panels/panel-consent.js";
import type { PanelDef } from "./panels/panel-host.js";

export interface IntakeHooks {
  /** Fingerprints of the panels browxai ships. */
  pinned: readonly string[];
  /** Ask the reviewer about one panel. */
  ask(manifest: PanelManifest): Promise<boolean>;
  /** Make a mountable panel from an approved or first-party manifest. */
  toDef(manifest: PanelManifest): PanelDef;
  /** Show a notice beside the banners, or clear it with `undefined`. */
  notice(text: { title: string; detail: string } | undefined): void;
  progress(text: string): void;
}

/** What the intake needs of an open panel host. */
export interface IntakeHost {
  add(def: PanelDef): void;
}

/** The part of a dropped file the intake reads. `size` is checked before
 *  `text` is called. */
export interface IntakeFile {
  name: string;
  size: number;
  text(): Promise<string>;
}

export interface PanelIntake {
  /** Read the panels embedded in the player file. */
  loadEmbedded(slotText: string): void;
  /** The known panels that mount without a question. */
  firstParty(): readonly PanelManifest[];
  /** A host opened: ask about the known third-party panels and add the ones the
   *  reviewer approves. Resolves when the questions are answered. */
  attach(host: IntakeHost): Promise<void>;
  /** The host was replaced or closed. Answers still pending are dropped. */
  detach(): void;
  /** A dropped manifest file. */
  takeFile(file: IntakeFile): Promise<void>;
}

export function createPanelIntake(hooks: IntakeHooks): PanelIntake {
  let known: readonly PanelManifest[] = [];
  let refused: readonly PanelRefusal[] = [];
  let declined: readonly string[] = [];
  let host: IntakeHost | undefined;
  let queue: Promise<void> = Promise.resolve();

  const report = (): void => {
    const lines = [...(refused.length > 0 ? [describeRefusals(refused)] : []), ...declined];
    if (lines.length === 0) {
      hooks.notice(undefined);
      return;
    }
    hooks.notice({
      title: refused.length > 0 ? "Some panels were refused." : "Some panels were not run.",
      detail: `${lines.join("\n")}\nThe other panels and the replay are unaffected.`,
    });
  };

  /** Ask about each panel in turn for the host that is open now. A second call
   *  waits for the first, so the reviewer never sees two dialogs at once. */
  const review = (panels: readonly PanelManifest[], dropDeclined = false): Promise<number> => {
    const target = host;
    const run = queue.then(async (): Promise<number> => {
      if (target === undefined || host !== target || panels.length === 0) return 0;
      const outcome = await reviewPanels(panels, (m) => hooks.ask(m));
      // The artifact may have been replaced while the dialog was open.
      if (host !== target) return 0;
      for (const manifest of outcome.approved) target.add(hooks.toDef(manifest));
      if (dropDeclined && outcome.declined.length > 0) {
        const declinedIds = new Set(outcome.declined.map((m) => m.id));
        known = known.filter((m) => !declinedIds.has(m.id));
      }
      declined = [...declined, ...outcome.declined.map((m) => CONSENT_TEXT.declined(m.title))];
      report();
      return outcome.approved.length;
    });
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const thirdParty = (panels: readonly PanelManifest[]): PanelManifest[] =>
    panels.filter((p) => !isFirstParty(p, hooks.pinned));

  return {
    loadEmbedded(slotText) {
      const set = readPanels(slotText);
      known = set.panels;
      refused = set.refused;
    },
    firstParty: () => known.filter((p) => isFirstParty(p, hooks.pinned)),
    attach(next) {
      host = next;
      declined = [];
      report();
      return review(thirdParty(known)).then(() => undefined);
    },
    detach() {
      host = undefined;
    },
    async takeFile(file) {
      const tooBig = panelFileSizeError(file.size);
      const result = tooBig !== undefined ? { ok: false as const, errors: [tooBig] } : undefined;
      const parsed = result ?? loadPanelText(await file.text());
      const set = mergePanels(known, [{ name: file.name, result: parsed }]);
      const added = set.panels.slice(known.length);
      refused = set.refused;
      known = set.panels;
      report();
      if (host === undefined) {
        // No tab can appear yet, so say the file was taken.
        const held = added[0];
        if (held) hooks.progress(`Panel "${held.title}" is ready. Open a replay to use it.`);
        return;
      }
      for (const manifest of added) {
        if (isFirstParty(manifest, hooks.pinned)) host.add(hooks.toDef(manifest));
      }
      const asked = thirdParty(added);
      if (asked.length === 0) return;
      if ((await review(asked, true)) > 0)
        hooks.progress(`Panel "${asked[0]?.title ?? ""}" added.`);
    },
  };
}
