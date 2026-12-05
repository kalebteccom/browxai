// `shortcut` on the desktop-app engines (`macos-app`, `windows-app`,
// `linux-app`, RFC 0016): a chord or an ordered chord sequence sent through the
// helper's `keys` method as ONE guarded action.
//
// The daemon-side guard rails run once for the whole call: one human-first
// check, one foreground fence, one rate-limit charge (`preflightDesktopInput`).
// Every chord is parsed and every secret alias refused before the first helper
// call, so a bad chord late in the list sends nothing.
//
// Modifier order is the helper's job and holds per chord: each chord is one
// `keys` call, and no helper splits a chord across calls. The macOS helper
// posts the key down and up with the modifier flags set on both events, so no
// modifier key is ever left held. The Windows helper sends modifiers down in
// order, the key, and modifiers up in reverse, in one `SendInput` batch. The
// Linux helper releases in reverse order too. A failure between chords
// therefore stops the sequence with no modifier held, and `sent` says how many
// chords went out.
//
// The helper still runs its own last-moment checks (human idle, frontmost,
// Secure Event Input) inside every `keys` call. Those stay as they are: they
// are what catches a person who starts typing in the middle of a sequence.

import type { DesktopElementPath, DesktopKeyChord, DesktopWindow } from "../engine/index.js";
import type { SecretRegistry } from "../util/secrets.js";
import type { SubstrateShortcutArgs, SubstrateShortcutResult } from "./action-substrate-types.js";
import {
  assertNotSecureField,
  isActionFallbackError,
  isDesktopElementRefusal,
  parseDesktopKeyChord,
  preflightDesktopInput,
  resolveDesktopElement,
} from "./desktop-action-guard.js";
import { messageOf, type DesktopActionDeps } from "./desktop-action-helpers.js";
import { nativeAliasRefusal } from "./native-secrets.js";

/** Longest chord sequence one desktop `shortcut` call sends. The call is
 *  charged once against the per-session input limits, so the sequence is kept
 *  short enough that one charge stays an honest count. */
export const DESKTOP_SHORTCUT_MAX_CHORDS = 8;

export const DESKTOP_SHORTCUT_NOTE =
  "desktop-app session: the chords were sent as OS key events to the target window. " +
  "There is no document to observe, so this result cannot say whether the app handled them. " +
  "Call `snapshot` to read the window afterwards.";

export const DESKTOP_SHORTCUT_CLIPBOARD_NOTE =
  "copy, cut and paste chords on a desktop session go to the app, which reads and writes the " +
  "OS clipboard itself. The per-session clipboard buffer and the `clipboard` capability do not apply.";

/** A copy, cut or paste chord: Control or Meta (any alias the parser accepts)
 *  on c, x or v. */
function isClipboardChord(chord: DesktopKeyChord): boolean {
  const accel = chord.modifiers.includes("control") || chord.modifiers.includes("meta");
  return accel && ["c", "x", "v"].includes(chord.key.toLowerCase());
}

const SECRET_WHY = "the desktop helper has no scoped secret materialisation path yet";

function refused(keys: string[], error: string): SubstrateShortcutResult {
  return { ok: false, keys, sent: 0, error, note: DESKTOP_SHORTCUT_NOTE };
}

/** Parse every chord and refuse aliases before anything reaches the helper. */
function parseAll(
  keys: string[],
  engine: string,
  secrets: Pick<SecretRegistry, "names"> | undefined,
): DesktopKeyChord[] | string {
  if (keys.length === 0) return "shortcut requires at least one chord.";
  if (keys.length > DESKTOP_SHORTCUT_MAX_CHORDS) {
    return (
      `desktop-shortcut-too-long: ${keys.length} chords in one call; a desktop session sends ` +
      `at most ${DESKTOP_SHORTCUT_MAX_CHORDS}. Split the sequence into several calls.`
    );
  }
  const chords: DesktopKeyChord[] = [];
  for (const raw of keys) {
    const aliasErr = nativeAliasRefusal(secrets, raw, engine, SECRET_WHY);
    if (aliasErr) return aliasErr;
    try {
      chords.push(parseDesktopKeyChord(raw));
    } catch (err) {
      return messageOf(err);
    }
  }
  return chords;
}

/** Resolve the window the chords go to, and the element to focus first when
 *  the call names one. A string is a refusal to return as is. */
async function resolveWindow(
  deps: DesktopActionDeps,
  target: SubstrateShortcutArgs["target"],
): Promise<{ window: DesktopWindow; elementPath?: DesktopElementPath } | string> {
  if (!target) return { window: await deps.screen.targetWindow() };
  const found = await resolveDesktopElement(deps.screen, deps.refs, target);
  if (isDesktopElementRefusal(found)) return `${found.error}. ${found.hint}`;
  assertNotSecureField(found.raw);
  return { window: found.window, elementPath: found.elementPath };
}

export async function runDesktopShortcut(
  deps: DesktopActionDeps,
  args: SubstrateShortcutArgs,
  secrets?: Pick<SecretRegistry, "names">,
): Promise<SubstrateShortcutResult> {
  const { handle, env } = deps;
  const keys = args.keys;
  const parsed = parseAll(keys, handle.engine, secrets);
  if (typeof parsed === "string") return refused(keys, parsed);
  const clipboardNote = parsed.some(isClipboardChord)
    ? { clipboardNote: DESKTOP_SHORTCUT_CLIPBOARD_NOTE }
    : {};

  let sent = 0;
  try {
    const at = await resolveWindow(deps, args.target);
    if (typeof at === "string") return refused(keys, at);
    const inputTarget = await preflightDesktopInput(handle, at.window, env);
    if (at.elementPath) {
      await handle.driver.act(at.elementPath, "focus").catch((err: unknown) => {
        if (!isActionFallbackError(err, handle.platform)) throw err;
      });
    }
    for (const chord of parsed) {
      await handle.driver.keys(inputTarget, chord);
      sent += 1;
    }
    return { ok: true, keys, sent, note: DESKTOP_SHORTCUT_NOTE, ...clipboardNote };
  } catch (err) {
    return { ok: false, keys, sent, error: messageOf(err), note: DESKTOP_SHORTCUT_NOTE };
  }
}
