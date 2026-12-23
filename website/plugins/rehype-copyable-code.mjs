// Mark inline code that a reader can copy with a click, at build time.
//
// The class gives the chip its 44px height and keeps it on one line. Setting it
// from docs-enhance.ts resized chips after the page had rendered and moved the
// text under them, so it is decided here. docs-enhance.ts adds the click handler.
//
// BROWX_NAME and BROWX_NAME=value both match. A value with a placeholder or an
// ellipsis is not a command, so it stays plain.
const COMMAND = /^(?:(?:browxai|npx|pnpm|npm) \S|BROWX_[A-Z0-9_]+(?:=[^\s<…]+)?$)/;
const SKIP = new Set(["a", "pre", "summary", "h1", "h2", "h3", "h4", "h5", "h6"]);

export default function rehypeCopyableCode() {
  return (tree) => walk(tree);
}

function walk(node) {
  for (const child of node.children ?? []) {
    if (child.type === "element" && SKIP.has(child.tagName)) continue;
    if (child.type === "element" && child.tagName === "code") {
      if (COMMAND.test(text(child).trim())) mark(child);
    } else walk(child);
  }
}

function mark(code) {
  const classes = [code.properties?.className ?? []].flat();
  code.properties = { ...code.properties, className: [...classes, "browx-copyable"] };
}

function text(node) {
  if (node.type === "text") return node.value;
  return (node.children ?? []).map(text).join("");
}
