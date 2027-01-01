// Mark tables that wrap their cells on a phone, at build time.
//
// docs-enhance.ts used to set data-browx-wrap after the page script ran, which
// flipped a table from sideways-scroll to wrapped layout once the main thread
// freed up and shifted the page (CLS 0.45 on the tool reference). Deciding it
// here puts the attribute in the served HTML, so the first layout is the final
// one. The rule is the same: few columns, no long code token, and no
// .browx-copyable chips (which stay single-line with white-space: nowrap and
// would widen a display:table past 320px). Runs after rehypeCopyableCode.
export default function rehypeTableWrap() {
  return (tree) => walk(tree);
}

function walk(node) {
  if (!node || !Array.isArray(node.children)) return;
  for (const child of node.children) {
    if (child.type === "element" && child.tagName === "table" && wraps(child)) {
      child.properties = { ...child.properties, dataBrowxWrap: "" };
    }
    walk(child);
  }
}

const isEl = (n, ...names) => n?.type === "element" && names.includes(n.tagName);

// Count columns from the first header row (`thead > tr:first-child`), falling
// back to the first row in `tbody`, `tfoot`, or the table itself. Previously
// this summed the first row of both `thead` and `tbody`, doubling every count
// and preventing 3- and 4-column tables from ever wrapping on mobile.
function cellCount(table) {
  const kids = (table.children ?? []).filter((c) => c.type === "element");
  const countRow = (row) =>
    (row.children ?? [])
      .filter((x) => isEl(x, "th", "td"))
      .reduce((sum, x) => sum + (Number(x.properties?.colSpan) || 1), 0);
  const firstRowIn = (section) => (section?.children ?? []).find((c) => isEl(c, "tr"));

  const thead = kids.find((c) => isEl(c, "thead"));
  const headRow = firstRowIn(thead);
  if (headRow) return countRow(headRow);

  const tbody = kids.find((c) => isEl(c, "tbody"));
  const bodyRow = firstRowIn(tbody);
  if (bodyRow) return countRow(bodyRow);

  const directRow = kids.find((c) => isEl(c, "tr"));
  if (directRow) return countRow(directRow);

  const tfoot = kids.find((c) => isEl(c, "tfoot"));
  const footRow = firstRowIn(tfoot);
  return footRow ? countRow(footRow) : 0;
}

function text(node) {
  if (node.type === "text") return node.value;
  return (node.children ?? []).map(text).join("");
}

function longestCode(node, acc = { max: 0 }, inCell = false) {
  for (const c of node.children ?? []) {
    if (c.type !== "element") continue;
    const cell = inCell || isEl(c, "td", "th");
    if (cell && c.tagName === "code") acc.max = Math.max(acc.max, text(c).length);
    longestCode(c, acc, cell);
  }
  return acc.max;
}

function hasCopyable(node) {
  for (const c of node.children ?? []) {
    if (c.type !== "element") continue;
    if (c.tagName === "code") {
      const cls = [c.properties?.className ?? []].flat();
      if (cls.includes("browx-copyable")) return true;
    }
    if (hasCopyable(c)) return true;
  }
  return false;
}

function wraps(table) {
  if (hasCopyable(table)) return false;
  const cols = cellCount(table);
  const longest = longestCode(table);
  return cols <= 3 ? longest <= 40 : cols === 4 && longest <= 24;
}
