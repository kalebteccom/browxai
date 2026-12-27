// Typing a value on a desktop session where Accessibility cannot set it (RFC
// 0016): `fill` replaces the value, so what the field holds is selected before
// the text is typed.
//
// The text is selected only when a fresh tree read shows the key
// focus on an editable text field under the clicked point, in an app where the
// selection keys mean what they say. Anywhere else the text is typed as it is and the
// result warns that the old text may remain.

import {
  desktopRoleFor,
  highReachCategory,
  parseDesktopIdentity,
  type DesktopInputTarget,
  type DesktopKeyChord,
  type DesktopNode,
  type DesktopPlatform,
  type NativePoint,
} from "../engine/index.js";
import { assertNotSecureField } from "./desktop-action-guard.js";
import type { DesktopActionDeps } from "./desktop-action-helpers.js";

export const DESKTOP_FILL_UNCONFIRMED_NOTE =
  "desktop fill: an editable text field with the key focus was not confirmed, so the existing " +
  "text was not selected and may remain. Read the field back with `snapshot`.";

/** The chords that select a field's whole text. macOS never gets a letter: its
 *  helper posts a letter as a physical ANSI key, so on a French layout Cmd+A
 *  arrives as Cmd+Q. Arrows are the same key on every layout. The Windows and
 *  Linux helpers map "a" through a virtual key or keysym, which follow the
 *  layout. */
function selectAllChords(platform: DesktopPlatform): DesktopKeyChord[] {
  if (platform !== "macos") return [{ key: "a", modifiers: ["control"] }];
  return [
    { key: "ArrowUp", modifiers: ["meta"] },
    { key: "ArrowDown", modifiers: ["meta", "shift"] },
  ];
}

/** Raw roles that take typed text and where those chords select all of it. Windows `Document` is left out: it is what editors and consoles report. */
const EDITABLE_ROLES: Readonly<Record<DesktopPlatform, ReadonlySet<string>>> = {
  macos: new Set(["AXTextField", "AXTextArea", "AXComboBox"]),
  windows: new Set(["Edit"]),
  linux: new Set(["entry", "text"]),
};

/** Terminals, and editors with a terminal inside, give Control+A their own
 *  meaning, and their text areas report the same roles as any other. */
function chordMayMeanOtherwise(platform: DesktopPlatform, identity: string): boolean {
  try {
    const category = highReachCategory(parseDesktopIdentity(platform, identity));
    return category === "terminal" || category === "script-editor";
  } catch {
    return true;
  }
}

function holds(node: DesktopNode, at: NativePoint): boolean {
  const { x, y, width, height } = node.rect;
  return at.x >= x && at.x <= x + width && at.y >= y && at.y <= y + height;
}

/** Whether the key focus is on an editable field at `at`. Throws when the
 *  focused node there is a secure field. */
async function editableFocusAt(deps: DesktopActionDeps, at: NativePoint): Promise<boolean> {
  const { handle, screen, refs } = deps;
  let nodes: DesktopNode[];
  try {
    const view = await screen.read(refs, { maxAgeMs: 0, prune: false });
    nodes = [...view.rawNodes.values()];
  } catch {
    return false;
  }
  const focused = nodes.filter((n) => n.focused && holds(n, at));
  for (const node of focused) {
    if (desktopRoleFor(handle.platform, node).secure) {
      assertNotSecureField({ ...node, secure: true });
    }
  }
  if (chordMayMeanOtherwise(handle.platform, handle.target.identity)) return false;
  return focused.some((n) => n.enabled && EDITABLE_ROLES[handle.platform].has(n.role));
}

export const DESKTOP_FILL_NOT_CLEARED =
  "desktop fill: the field was not cleared. An editable text field with the key focus was not " +
  "confirmed, so nothing was selected or deleted. Read the field with `snapshot`.";

/** Replace the text of the field just clicked at `at` with `value`. An empty
 *  value selects all and deletes, and throws when the field cannot be selected.
 *  Returns the warnings for the result. */
export async function typeReplacing(
  deps: DesktopActionDeps,
  target: DesktopInputTarget,
  at: NativePoint,
  value: string,
): Promise<string[]> {
  const { driver, platform } = deps.handle;
  if (!(await editableFocusAt(deps, at))) {
    if (value === "") throw new Error(DESKTOP_FILL_NOT_CLEARED);
    await driver.text(target, value);
    return [DESKTOP_FILL_UNCONFIRMED_NOTE];
  }
  for (const chord of selectAllChords(platform)) await driver.keys(target, chord);
  if (value === "") {
    await driver.keys(target, { key: "Backspace", modifiers: [] });
  } else {
    await driver.text(target, value);
  }
  return [];
}
