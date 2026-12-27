// The literal (non-alias) `fill` path on android-app: secure-field checks, tap,
// empty the focused field, type. `input text` only inserts at the cursor, so
// replacing a value means deleting the old one first.

import { secureFieldError } from "./android-secret-field.js";
import { editableFields, isAimedAt, isSameField, type EditableField } from "./android-editable.js";
import { hasFocusedPasswordNode, hasPasswordNodeAt, type NativeNode } from "./native-hierarchy.js";
import type { NativeSecretAccess } from "./native-secret-policy.js";

/** The longest field, in UTF-16 units, that `fill` deletes key by key. */
export const ANDROID_CLEAR_MAX_CHARS = 2_000;

export interface AndroidFieldContext {
  io: {
    tap(x: number, y: number): Promise<void>;
    typeText(value: string): Promise<void>;
    keyEvent(keycode: string | readonly string[]): Promise<void>;
    readonly refuseSecureField?: boolean;
    assertInputCapacity?(count: number): void;
  };
  structure?: {
    peekRoots?: () => readonly NativeNode[] | undefined;
    readRoots?: () => Promise<readonly NativeNode[]>;
  };
  secrets?: NativeSecretAccess;
}

export type FieldOutcome = { refused: string } | { warnings: string[] };

const NOT_CLEARED_WARNING =
  "no focused editable field could be read after the tap, so nothing was cleared before typing " +
  "and an old value may remain. Read the screen to confirm what the field holds.";

const CANNOT_EMPTY_ERROR =
  "android-fill-field-unreadable: no focused editable field could be read after the tap, so the " +
  "field was not cleared.";

const WRONG_FIELD_ERROR =
  "android-fill-wrong-field: the focused field could not be matched to the one the tap was " +
  "aimed at, so nothing was deleted or typed. The target may be a label, a disabled field or " +
  "blank space, or the screen may have scrolled or changed after the tap. Take a fresh " +
  "`snapshot` and pass the ref of the text field itself.";

const FIELD_CHANGED_ERROR =
  "android-fill-field-changed: the delete keys were sent, so the old value may already be " +
  "deleted, and the same text field no longer holds focus, so the new value was not typed. A " +
  "one-box-per-digit input moves back a box on delete. Read the screen before acting again.";

const REREAD_FAILED_ERROR =
  "android-fill-reread-failed: the delete keys were sent, so the old value may already be " +
  "deleted, but the hierarchy could not be read again to confirm which field has focus, so the " +
  "new value was not typed. Read the screen before acting again.";

const HINT_WARNING =
  "the field's text matches its hint, so it was treated as empty and nothing was deleted. If " +
  "that text is a real value, it remains. Read the screen to confirm what the field holds.";

const HINT_EMPTY_ERROR =
  "android-fill-field-unconfirmed: the field's text matches its hint, so nothing was deleted. " +
  "It may be empty or hold that text. Read the screen to see which.";

type Point = { x: number; y: number };

/** With `native-secrets` on, an emulator refuses literal passwords too, so a
 *  password only ever reaches a device as an alias (RFC 0019 D3). */
function passwordGuard(ctx: AndroidFieldContext): { on: boolean; literalOnly: boolean } {
  const literalOnly = !ctx.io.refuseSecureField && ctx.secrets?.gate !== undefined;
  return { on: Boolean(ctx.io.refuseSecureField) || literalOnly, literalOnly };
}

/** Where the password guard is on, check whether `point` or the currently
 *  focused view is a `password="true"` field before sending input. Returns an
 *  error string to refuse, or undefined to proceed. */
export async function secureFieldRefusal(
  ctx: AndroidFieldContext,
  point?: { x: number; y: number },
  preferPeek = false,
): Promise<string | undefined> {
  const guard = passwordGuard(ctx);
  const readRoots = ctx.structure?.readRoots;
  if (!guard.on || !readRoots) return undefined;
  const roots = preferPeek
    ? (ctx.structure?.peekRoots?.() ?? (await readRoots()))
    : await readRoots();
  const blocked = point ? hasPasswordNodeAt(roots, point) : hasFocusedPasswordNode(roots);
  return blocked ? secureFieldError(guard.literalOnly) : undefined;
}

/** The hierarchy the tap is aimed at, with the same failure rule as after it.
 *  The element path has just read it to find the tap point. */
async function readBeforeTap(
  ctx: AndroidFieldContext,
  preferPeek: boolean,
): Promise<readonly NativeNode[] | undefined> {
  const peeked = preferPeek ? ctx.structure?.peekRoots?.() : undefined;
  return peeked ?? readAfterTap(ctx);
}

/** The hierarchy after the tap. A failed read is fatal where the password guard
 *  is on, and otherwise means the field cannot be read. */
async function readAfterTap(ctx: AndroidFieldContext): Promise<readonly NativeNode[] | undefined> {
  try {
    return await ctx.structure?.readRoots?.();
  } catch (err) {
    if (passwordGuard(ctx).on) throw err;
    return undefined;
  }
}

/** Delete everything in the field the tap aimed at. DEL covers what is before
 *  the cursor and FORWARD_DEL what is after it, so the cursor position does not
 *  matter. Another field holding focus is left alone and the fill refused. */
async function clearFocusedField(
  ctx: AndroidFieldContext,
  value: string,
  point: Point,
  before: readonly EditableField[] | undefined,
): Promise<FieldOutcome> {
  const roots = await readAfterTap(ctx);
  const guard = passwordGuard(ctx);
  if (guard.on && roots && hasFocusedPasswordNode(roots)) {
    return { refused: secureFieldError(guard.literalOnly) };
  }
  const fields = roots ? editableFields(roots) : [];
  const field = fields.find((f) => f.node.focused);
  if (!field) {
    return value ? { warnings: [NOT_CLEARED_WARNING] } : { refused: CANNOT_EMPTY_ERROR };
  }
  if (!isAimedAt(field, before, fields, point)) return { refused: WRONG_FIELD_ERROR };
  return deleteText(ctx, field, value);
}

async function deleteText(
  ctx: AndroidFieldContext,
  field: EditableField,
  value: string,
): Promise<FieldOutcome> {
  // Some dumps report an empty field's hint as its text.
  const { text, hint } = field.node;
  if (hint && text === hint) {
    return value ? { warnings: [HINT_WARNING] } : { refused: HINT_EMPTY_ERROR };
  }
  const length = text.length;
  if (length === 0) return { warnings: [] };
  if (length > ANDROID_CLEAR_MAX_CHARS) {
    return {
      refused:
        `android-fill-field-too-long: the focused field holds more than ${ANDROID_CLEAR_MAX_CHARS} ` +
        "characters, which `fill` does not delete. Nothing was typed. Clear it in the app first.",
    };
  }
  // Clear and type. Running out after the clear would leave the field empty.
  ctx.io.assertInputCapacity?.(value ? 2 : 1);
  await ctx.io.keyEvent([
    ...Array<string>(length).fill("KEYCODE_DEL"),
    ...Array<string>(length).fill("KEYCODE_FORWARD_DEL"),
  ]);
  return confirmSameField(ctx, field);
}

/** A delete key can move focus, so type only if the cleared field still has it. */
async function confirmSameField(
  ctx: AndroidFieldContext,
  cleared: EditableField,
): Promise<FieldOutcome> {
  let roots: readonly NativeNode[] | undefined;
  try {
    roots = await ctx.structure?.readRoots?.();
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    return { refused: `${REREAD_FAILED_ERROR} ${cause}` };
  }
  if (!roots) return { refused: REREAD_FAILED_ERROR };
  const guard = passwordGuard(ctx);
  if (guard.on && hasFocusedPasswordNode(roots)) {
    return { refused: secureFieldError(guard.literalOnly) };
  }
  const focused = editableFields(roots).find((f) => f.node.focused);
  const kept = focused && isSameField(focused, cleared);
  return kept ? { warnings: [] } : { refused: FIELD_CHANGED_ERROR };
}

/** Tap the field to focus it, empty it, type. `input text` goes to whatever
 *  holds focus, so the tap is load-bearing and not a convenience. Device
 *  failures throw. */
export async function replaceFieldText(
  ctx: AndroidFieldContext,
  point: Point,
  value: string,
  preferPeek: boolean,
): Promise<FieldOutcome> {
  const roots = await readBeforeTap(ctx, preferPeek);
  const guard = passwordGuard(ctx);
  if (guard.on && roots && hasPasswordNodeAt(roots, point)) {
    return { refused: secureFieldError(guard.literalOnly) };
  }
  const before = roots && editableFields(roots);
  // The tap and one more. What a clear needs is known only after the read.
  ctx.io.assertInputCapacity?.(2);
  await ctx.io.tap(point.x, point.y);
  const cleared = await clearFocusedField(ctx, value, point, before);
  if ("warnings" in cleared && value) await ctx.io.typeText(value);
  return cleared;
}
