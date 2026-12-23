// UI craft guard for scripts/check-design-rules.mjs: the statically checkable
// rows of docs/ai-context/ui-engineering.md, over every surface that draws UI.
// No dependencies.
//
//   sparkle-icon      U2.8  a sparkles icon.
//   left-accent       U2.4  a thick coloured left edge: border-left, a left inset
//                           shadow, or a one-sided XAML BorderThickness.
//   endless-motion    U2.7  a pulse, ping or infinite decorative animation.
//   weight-shift      U3.7  a font weight that changes on hover or selection.
//   separator-join    U1.9  words joined with a middot, bullet or pipe.
//   generic-button    U1.7  a button labelled only "Submit" or "Confirm".
//   all-caps-label    U1.8  a label typed or styled in capitals.
//
// A line holding `ui-craft-ok` is a reviewed exception; say why on that line.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Folders that draw UI, and the files in each that do. */
const SURFACES = [
  ["website/src", /\.(?:astro|mdx?|css|ts)$/],
  ["src/replay/player", /\.(?:html|css|ts)$/],
  ["examples/replay-panels", /\.(?:css|js)$/],
  ["src/helper", /human-control[\w-]*\.ts$/],
  ["src/i18n", /catalog-[\w-]+\.ts$/],
  ["macos/launcher", /\.swift$/],
  ["windows/Browxai.App", /\.(?:xaml|cs)$/],
];
const SKIP_DIR = new Set(["node_modules", "dist", "bin", "obj", "Strings"]);
const SKIP_FILE = /\.test\.ts$|-check\.swift$|\.generated\./;
const COMMENT = /^\s*(?:\/\/|\/?\*|<!--)/;

const CAPS = String.raw`"(?=(?:[^"\p{L}]*\p{Lu}){4})[^"\p{Ll}\\]+"`;

/** One-line rules: [name, pattern]. */
const LINE_RULES = [
  ["sparkle-icon", /\b(?:IconSparkles|SparklesIcon)\b|<Sparkles\b|ymbolName:\s*"sparkles?[".]/],
  [
    "left-accent",
    /border-(?:left|inline-start)\s*:\s*[2-9]px\s+solid|inset\s+[1-9]\d*px\s+0(?:px)?\s+0|BorderThickness="[2-9],0,0,0"/,
  ],
  [
    "endless-motion",
    /\banimate-(?:pulse|ping)\b|\banimation(?:-iteration-count)?\s*:[^;]*\binfinite\b|\.repeatForever\b/,
  ],
  [
    "separator-join",
    /[>}]\s*(?:[·•|]|&middot;|&bull;)\s*(?:<|\{)|(["'`])\s*[·•]\s*\1|(?:[Jj]oin\(|separator:\s*)["'`]\s*[·•|]\s*["'`]|[})]\s+[·•|]\s+(?:\$\{|\\\()/,
  ],
  [
    "generic-button",
    /<[Bb]utton\b[^>]*>\s*(?:Submit|Confirm)\s*<|Content="(?:Submit|Confirm)"|button[\w.-]*":\s*"(?:Submit|Confirm)"/,
  ],
  [
    "all-caps-label",
    new RegExp(
      String.raw`(?:sectionTitle|paneTitle|group)\(\s*${CAPS}|^\s*"[a-z][\w.-]*":\s*${CAPS}`,
      "u",
    ),
  ],
];

const STATE = /:hover|:focus|:active|\[aria-(?:selected|current|pressed)|\.is-(?:current|active)/;

/** Rules over whole CSS blocks: [rule, offset of the selector]. */
function* cssBlocks(css, ownCapsRule) {
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const at = m.index + m[1].length;
    if (m[2].includes("ui-craft-ok")) continue;
    if (STATE.test(m[1]) && /\bfont-weight\s*:/.test(m[2])) yield ["weight-shift", at];
    if (!ownCapsRule && /\btext-transform\s*:\s*uppercase/.test(m[2])) yield ["all-caps-label", at];
  }
}

const lineOf = (text, offset) => text.slice(0, offset).split("\n").length;

/** Findings in one file's text, as [line, rule, detail]. */
export function scanUiText(path, text) {
  const out = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (COMMENT.test(line) || line.includes("ui-craft-ok")) return;
    for (const [rule, pattern] of LINE_RULES)
      if (pattern.test(line)) out.push([i + 1, rule, line.trim().slice(0, 90)]);
  });
  // The site's own no-uppercase-tracking rule covers capitals in website CSS.
  if (path.endsWith(".css"))
    for (const [rule, at] of cssBlocks(text, path.startsWith("website/"))) {
      const n = lineOf(text, at);
      out.push([n, rule, lines[n - 1].trim().slice(0, 90)]);
    }
  return out;
}

function* uiFiles(root, dir, wanted) {
  if (!existsSync(join(root, dir))) return;
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIP_DIR.has(entry.name)) yield* uiFiles(root, path, wanted);
    } else if (wanted.test(entry.name) && !SKIP_FILE.test(entry.name)) yield path;
  }
}

/** Every finding under `root`, as [path, line, rule, detail]. */
export function* uiCraftFindings(root) {
  for (const [dir, wanted] of SURFACES)
    for (const path of uiFiles(root, dir, wanted))
      for (const found of scanUiText(path, readFileSync(join(root, path), "utf8")))
        yield [path, ...found];
}
