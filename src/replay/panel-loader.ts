// The panel loader (RFC 0007 phase 4): turns panel manifest text into validated
// panels, and puts validated panels into the player's HTML. Pure and
// DOM-free, because it runs in three places: the player build, the player page
// (for a manifest dropped on it) and the unit tests.
//
// A manifest is refused, never repaired. Every refusal carries the panel's name
// and one line per problem, so a panel author sees what to change. One bad
// panel never stops the others, and none of them stops the player opening.

import { parsePanelManifest, type PanelManifest } from "./panel-manifest.js";
import { sha256Hex } from "./sha256.js";

/** Caps on what a player carries, on top of the per-field caps in the schema.
 *  - 1 MiB of manifest text: the schema allows 256 KiB of script and 64 KiB of
 *    style, and JSON escaping of quotes and newlines can double that.
 *  - 8 panels: the tab bar is one row next to the built-in tabs.
 *  - 1 MiB of script and style across all panels: every panel is parsed when
 *    the file opens, so the total is what a reviewer's machine pays. */
export const PANEL_LOAD_LIMITS = {
  manifestTextBytes: 1024 * 1024,
  panels: 8,
  totalContentBytes: 1024 * 1024,
} as const;

/** The element id of the JSON slot in the player shell. */
export const PANELS_SLOT_ID = "browx-panels";

/** A refusal, named so the player can show which panel it was about. */
export interface PanelRefusal {
  readonly name: string;
  readonly errors: readonly string[];
}

export type PanelTextResult =
  | { readonly ok: true; readonly manifest: PanelManifest }
  | { readonly ok: false; readonly errors: readonly string[] };

export interface PanelSet {
  readonly panels: readonly PanelManifest[];
  readonly refused: readonly PanelRefusal[];
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** Parse and validate one manifest from its JSON text. Never throws. */
export function loadPanelText(text: string): PanelTextResult {
  const tooBig = panelFileSizeError(utf8Bytes(text));
  if (tooBig !== undefined) return { ok: false, errors: [tooBig] };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return { ok: false, errors: [`manifest: not valid JSON (${why})`] };
  }
  return parsePanelManifest(value);
}

function contentBytes(manifest: PanelManifest): number {
  return utf8Bytes(manifest.entry.script) + utf8Bytes(manifest.entry.style ?? "");
}

/** Add `incoming` after `existing`, refusing what does not fit: a repeated id,
 *  a ninth panel, or content over the total cap. Order is kept, so the tab bar
 *  is stable. `name` is what a refusal says the panel was called. */
export function mergePanels(
  existing: readonly PanelManifest[],
  incoming: ReadonlyArray<{ name: string; result: PanelTextResult }>,
): PanelSet {
  const panels = [...existing];
  const refused: PanelRefusal[] = [];
  const ids = new Set(panels.map((p) => p.id));
  let bytes = panels.reduce((sum, p) => sum + contentBytes(p), 0);
  for (const { name, result } of incoming) {
    if (!result.ok) {
      refused.push({ name, errors: result.errors });
      continue;
    }
    const { manifest } = result;
    const problem = ids.has(manifest.id)
      ? `id: "${manifest.id}" is already used by another panel in this player`
      : panels.length >= PANEL_LOAD_LIMITS.panels
        ? `manifest: a player carries at most ${PANEL_LOAD_LIMITS.panels} panels`
        : bytes + contentBytes(manifest) > PANEL_LOAD_LIMITS.totalContentBytes
          ? `entry: script and style across all panels would pass ${PANEL_LOAD_LIMITS.totalContentBytes} bytes`
          : undefined;
    if (problem !== undefined) {
      refused.push({ name, errors: [problem] });
      continue;
    }
    ids.add(manifest.id);
    bytes += contentBytes(manifest);
    panels.push(manifest);
  }
  return { panels, refused };
}

/** One readable block for a log line or an error banner. */
export function describeRefusals(refused: readonly PanelRefusal[]): string {
  return refused.map((r) => `${r.name}: ${r.errors.join("; ")}`).join("\n");
}

/** A panel set a build asked for must load whole. A bad manifest stops the
 *  build, because a silently missing panel is worse than a failed build. */
export class PanelRefusedError extends Error {
  readonly refused: readonly PanelRefusal[];
  constructor(refused: readonly PanelRefusal[]) {
    super(`replay player: panel refused\n${describeRefusals(refused)}`);
    this.name = "PanelRefusedError";
    this.refused = refused;
  }
}

/** The JSON for the shell's panel slot. `<` is written as `<`, which is
 *  the same string to a JSON parser and cannot open a tag or a comment in HTML,
 *  so no panel content can end the slot early. */
export function serializePanels(panels: readonly PanelManifest[]): string {
  return JSON.stringify(panels).replace(/</g, "\\u003c");
}

const MAX_SLOT_TEXT_BYTES = PANEL_LOAD_LIMITS.panels * PANEL_LOAD_LIMITS.manifestTextBytes;

/** Read the slot's JSON back. The slot is validated again, because a player
 *  file is an input like any other: someone can edit it. */
export function readPanels(slotText: string): PanelSet {
  const text = slotText.trim();
  if (text === "" || text.startsWith("/*")) return { panels: [], refused: [] };
  const bytes = utf8Bytes(text);
  if (bytes > MAX_SLOT_TEXT_BYTES) {
    return {
      panels: [],
      refused: [
        {
          name: "embedded panels",
          errors: [
            `${bytes} bytes is over the ${MAX_SLOT_TEXT_BYTES} byte limit for embedded panels`,
          ],
        },
      ],
    };
  }
  let items: unknown;
  try {
    items = JSON.parse(text);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return {
      panels: [],
      refused: [{ name: "embedded panels", errors: [`not valid JSON (${why})`] }],
    };
  }
  if (!Array.isArray(items)) {
    return {
      panels: [],
      refused: [{ name: "embedded panels", errors: ["expected a JSON array of manifests"] }],
    };
  }
  return mergePanels(
    [],
    items.map((item, i) => ({
      name: `embedded panel ${i + 1}`,
      result: parsePanelManifest(item),
    })),
  );
}

const SLOT_OPEN = `<script type="application/json" id="${PANELS_SLOT_ID}">`;

/** Put `panels` into the panel slot of a built player, after any already there.
 *  Throws `PanelRefusedError` when a panel is a duplicate or over a cap. */
export function embedPanels(playerHtml: string, panels: readonly PanelManifest[]): string {
  const open = playerHtml.indexOf(SLOT_OPEN);
  if (open < 0) throw new Error("replay player: the shell has no panel slot");
  const start = open + SLOT_OPEN.length;
  const close = playerHtml.indexOf("</script>", start);
  if (close < 0) throw new Error("replay player: the panel slot is not closed");
  const current = readPanels(playerHtml.slice(start, close));
  if (current.refused.length > 0) throw new PanelRefusedError(current.refused);
  const merged = mergePanels(
    current.panels,
    panels.map((manifest, i) => ({
      name: `panel ${i + 1}`,
      result: parsePanelManifest(manifest),
    })),
  );
  if (merged.refused.length > 0) throw new PanelRefusedError(merged.refused);
  return playerHtml.slice(0, start) + serializePanels(merged.panels) + playerHtml.slice(close);
}

/** What identifies a panel: the whole validated manifest, so a changed script,
 *  style, event type or extension point is a different panel. The schema parse
 *  writes keys in a fixed order, which keeps the text stable. */
export function panelFingerprint(manifest: PanelManifest): string {
  return sha256Hex(JSON.stringify(manifest));
}

/** True for a panel whose fingerprint the player build pinned: the panels
 *  browxai ships, which mount without asking. The list is compiled into the
 *  player bundle, so a panel added to a built file cannot put itself on it. */
export function isFirstParty(manifest: PanelManifest, pinned: readonly string[]): boolean {
  return pinned.includes(panelFingerprint(manifest));
}

/** The refusal for a manifest file over the text cap, from its size alone, so
 *  the player does not read a file it will refuse. */
export function panelFileSizeError(bytes: number): string | undefined {
  return bytes > PANEL_LOAD_LIMITS.manifestTextBytes
    ? `manifest: ${bytes} bytes is over the ${PANEL_LOAD_LIMITS.manifestTextBytes} byte limit for a panel file`
    : undefined;
}
