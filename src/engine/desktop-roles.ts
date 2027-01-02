// The role tables (RFC 0016 section 3.1): each OS's raw accessibility role
// mapped to the ARIA-style role an `A11yNode` carries, one table per OS. The raw
// role stays on the node's `tag`, as the `ios-app` mapping keeps its element
// type, so nothing the platform said is lost.
//
// A LEAF beside `desktop-types.ts`. The snapshot substrate that S2 adds is the
// only caller on the shipped path; tests drive it from hand-written helper
// output in the protocol's shape.
//
// Three rows need more than the raw role:
//   - secure text: macOS subrole `AXSecureTextField`, Windows `Edit` reported
//     with `secure`, Linux `password text`.
//   - dialog: macOS `AXSheet`, or `AXWindow` with a dialog subrole; Windows
//     `Window` reported with subrole `IsDialog`.
//   - context: macOS `AXRadioButton` inside `AXTabGroup` is a tab, a child of
//     `AXList` is a list item; a Windows child of `DataItem` is a cell.

import type { DesktopNode, DesktopPlatform } from "./desktop-types.js";

type RoleTable = Readonly<Record<string, string>>;

const MACOS: RoleTable = {
  AXButton: "button",
  AXCheckBox: "checkbox",
  AXRadioButton: "radio",
  AXTextField: "textbox",
  AXTextArea: "textbox",
  AXStaticText: "text",
  AXPopUpButton: "combobox",
  AXComboBox: "combobox",
  AXMenuItem: "menuitem",
  AXMenuBarItem: "menuitem",
  AXList: "list",
  AXTable: "table",
  AXOutline: "table",
  AXRow: "row",
  AXCell: "cell",
  AXTabGroup: "tablist",
  AXLink: "link",
  AXSlider: "slider",
  AXSheet: "dialog",
  AXWindow: "window",
  AXGroup: "generic",
  AXScrollArea: "generic",
};

const WINDOWS: RoleTable = {
  Button: "button",
  CheckBox: "checkbox",
  RadioButton: "radio",
  Edit: "textbox",
  Document: "textbox",
  Text: "text",
  ComboBox: "combobox",
  MenuItem: "menuitem",
  List: "list",
  ListItem: "listitem",
  DataGrid: "table",
  Table: "table",
  DataItem: "row",
  TabItem: "tab",
  Tab: "tablist",
  Hyperlink: "link",
  Slider: "slider",
  Window: "window",
  Pane: "generic",
  Group: "generic",
  Custom: "generic",
};

const LINUX: RoleTable = {
  "push button": "button",
  "check box": "checkbox",
  "radio button": "radio",
  text: "textbox",
  // GTK 4 names its entries this way.
  "text box": "textbox",
  entry: "textbox",
  "password text": "textbox",
  label: "text",
  static: "text",
  "combo box": "combobox",
  "menu item": "menuitem",
  list: "list",
  "list item": "listitem",
  table: "table",
  "table row": "row",
  "table cell": "cell",
  "page tab": "tab",
  "page tab list": "tablist",
  link: "link",
  slider: "slider",
  dialog: "dialog",
  frame: "window",
  window: "window",
  panel: "generic",
  filler: "generic",
};

const TABLES: Readonly<Record<DesktopPlatform, RoleTable>> = {
  macos: MACOS,
  windows: WINDOWS,
  linux: LINUX,
};

const MACOS_DIALOG_SUBROLES = new Set(["AXDialog", "AXSystemDialog", "AXFloatingWindow"]);

/** The fields of a node the mapping reads. */
export type RoleInput = Pick<DesktopNode, "role" | "subrole" | "secure">;

export interface MappedRole {
  role: string;
  /** A password field: its value is never read and never shown. */
  secure: boolean;
}

function contextual(platform: DesktopPlatform, role: string, parentRole?: string): string | null {
  if (platform === "macos" && role === "AXRadioButton" && parentRole === "AXTabGroup") return "tab";
  if (platform === "macos" && parentRole === "AXList") return "listitem";
  if (platform === "windows" && parentRole === "DataItem") return "cell";
  return null;
}

/** Map one node's raw role. `parentRole` is the raw role of its parent. An
 *  unknown role maps to `generic`. */
export function desktopRoleFor(
  platform: DesktopPlatform,
  node: RoleInput,
  parentRole?: string,
): MappedRole {
  const secure =
    node.secure ||
    (platform === "macos" && node.subrole === "AXSecureTextField") ||
    (platform === "linux" && node.role === "password text");
  const dialog =
    (platform === "macos" &&
      node.role === "AXWindow" &&
      MACOS_DIALOG_SUBROLES.has(node.subrole ?? "")) ||
    (platform === "windows" && node.role === "Window" && node.subrole === "IsDialog");
  if (secure) return { role: "textbox", secure: true };
  if (dialog) return { role: "dialog", secure: false };
  const role =
    contextual(platform, node.role, parentRole) ?? TABLES[platform][node.role] ?? "generic";
  return { role, secure: false };
}

/** The value a desktop node may show. A secure node's is never shown, whatever
 *  the helper sent: the helper should not have read it, and this is the second
 *  check (RFC 0016 section 9). */
export function shownValue(platform: DesktopPlatform, node: DesktopNode): string | undefined {
  return desktopRoleFor(platform, node).secure ? "<secure>" : node.value;
}

/** Every row of one OS's table, for the docs and the golden test. */
export function desktopRoleTable(platform: DesktopPlatform): RoleTable {
  return TABLES[platform];
}
