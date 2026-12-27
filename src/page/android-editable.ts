// Which text field is which, across the two hierarchy reads around a `fill` tap.

import type { NativeNode, NativeRect } from "./native-hierarchy.js";

/** Widget classes that hold editable text. */
const EDITABLE_CLASS = /(EditText|AutoCompleteTextView)$/;

export interface EditableField {
  node: NativeNode;
  /** Resource id (or class) and position among the fields sharing it. It holds
   *  while the keyboard pans the screen, which bounds do not. */
  id: string;
  /** Resource id (or class) alone. */
  key: string;
  /** No other field with this key has the same x, width and height, so the
   *  three still name it after the fields above it scroll out of the dump. */
  soleShape: boolean;
}

const shape = (node: NativeNode): string =>
  `${node.bounds?.x},${node.bounds?.width},${node.bounds?.height}`;

/** Every text field in the dump, in document order. */
export function editableFields(roots: readonly NativeNode[]): EditableField[] {
  const seen = new Map<string, number>();
  const out: EditableField[] = [];
  const walk = (node: NativeNode): void => {
    if (EDITABLE_CLASS.test(node.className)) {
      const key = node.resourceId || node.className;
      const position = seen.get(key) ?? 0;
      seen.set(key, position + 1);
      out.push({ node, id: `${key}#${position}`, key, soleShape: false });
    }
    node.children.forEach(walk);
  };
  roots.forEach(walk);
  for (const f of out) {
    const alike = out.filter((o) => o.key === f.key && shape(o.node) === shape(f.node));
    f.soleShape = alike.length === 1;
  }
  return out;
}

function covers(bounds: NativeRect | null, point: { x: number; y: number }): boolean {
  if (!bounds) return false;
  const { x, y, width, height } = bounds;
  return point.x >= x && point.x <= x + width && point.y >= y && point.y <= y + height;
}

/** Whether `later`, from a newer dump, is the field `seen` was. */
export function isSameField(later: EditableField, seen: EditableField): boolean {
  if (later.id === seen.id) return true;
  return seen.soleShape && later.key === seen.key && shape(later.node) === shape(seen.node);
}

/** Whether the focused field is the one the tap was for: the field that was
 *  under the point, or, when none was, one that covers the point now. Also when
 *  the tap replaced the screen: neither the field that held focus nor any under
 *  the point is in the new dump. */
export function isAimedAt(
  focused: EditableField,
  before: readonly EditableField[] | undefined,
  after: readonly EditableField[],
  point: { x: number; y: number },
): boolean {
  if (!before) return covers(focused.node.bounds, point);
  const under = before.filter((f) => covers(f.node.bounds, point));
  const aimed = under.at(-1);
  if (aimed ? isSameField(focused, aimed) : covers(focused.node.bounds, point)) return true;
  const atRisk = [...under, ...before.filter((f) => f.node.focused)];
  // Gone means nothing with its id or class is left: one identical row looks
  // like another, so a looser match here would take the wrong one.
  // When neither was reported, any field that stays means the screen did too.
  return (atRisk.length > 0 ? atRisk : before).every(
    (seen) => !after.some((later) => later.key === seen.key),
  );
}
