// Shared doc-porting pipeline. Two consumers import from here:
//
//   - sync-docs.mjs      generates the published Starlight pages (HTML twin)
//                        from the canonical docs/*.md into the content collection.
//   - src/pages/[...slug].md.ts  serves the plaintext .md twin of every page
//                        (linked from llms.txt) and the agent-only pages, which
//                        have no HTML rendering at all.
//
// The transform converts em/en dashes to the spaced-hyphen house style (outside
// code), drops the duplicate H1, rewrites internal links to the site IA, and
// points repo-relative or agent-only links at GitHub.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripCodeSpans } from "./lib/strip-code.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(here, "..", "..");
export const SRC = join(ROOT, "docs");
export const GITHUB = "https://github.com/kalebteccom/browxai";

// Internal-link rewrites applied to the published copies. Links to agent-only
// pages (agent-guidance) point at the canonical GitHub source: the page has no
// HTML route, so the link validator would otherwise fail.
export const linkMap = [
  [/\]\(\/tool-reference\/?\)/g, "](/reference/tool-reference/)"],
  [/\]\(\/threat-model\/?\)/g, "](/security/threat-model/)"],
  [/\]\(\.\/tool-reference\.md\)/g, "](/reference/tool-reference/)"],
  [/\]\(\.\/threat-model\.md\)/g, "](/security/threat-model/)"],
  [/\]\((?:\.\/)?threat-model\.md(#[a-z0-9-]+)\)/g, "](/security/threat-model/$1)"],
  [/\]\(\.\/agent-guidance\.md\)/g, `](${GITHUB}/blob/main/docs/agent-guidance.md)`],
  [/\]\(\/guides\/agent-guidance\/?\)/g, `](${GITHUB}/blob/main/docs/agent-guidance.md)`],
  [/\]\(\/getting-started\/?\)/g, "](/getting-started/)"],
  [/\]\(\.\/plugins\.md\)/g, "](/plugins/overview/)"],
  [/\]\(\.\/plugins-first-party\.md\)/g, "](/plugins/first-party/)"],
  [/\]\(\.\/plugin-authoring\.md\)/g, "](/plugins/authoring/)"],
  [/\]\(\.\/plugin-governance\.md\)/g, "](/plugins/governance/)"],
  [/\]\(\.\/plugins-community\.md\)/g, "](/plugins/community/)"],
  [/\]\(\/plugins\/?\)/g, "](/plugins/overview/)"],
  [/\]\(\/plugins-first-party\/?\)/g, "](/plugins/first-party/)"],
  [/\]\(\/plugin-authoring\/?\)/g, "](/plugins/authoring/)"],
  [/\]\(\/plugin-governance\/?\)/g, "](/plugins/governance/)"],
  [/\]\(\/security-best-practices-for-adopters\/?\)/g, "](/security/best-practices/)"],
  [/\]\(\.\/security-best-practices-for-adopters\.md\)/g, "](/security/best-practices/)"],
];

// Pages rendered as HTML on the site (and mirrored as a plaintext .md twin).
// Each entry: src (file under docs/), out (content-collection path),
// title/description (frontmatter).
export const htmlPages = [
  {
    src: "tool-reference.md",
    out: "reference/tool-reference.md",
    title: "Tool reference",
    description:
      "The browxai tool reference index: the intro, the list of section pages, and the stability policy.",
  },
  {
    src: "roadmap.md",
    out: "reference/roadmap.md",
    title: "Roadmap",
    description:
      "What browxai plans to build next, ranked, with the evidence, size and risk of each item, and what is not planned.",
  },
  {
    src: "threat-model.md",
    out: "security/threat-model.md",
    title: "Threat model",
    description:
      "browxai's capability model, its trust boundaries, what it defends against, and what it deliberately does not.",
  },
  {
    src: "security-best-practices-for-adopters.md",
    out: "security/best-practices.md",
    title: "Security best practices",
    description:
      "Hardening browxai for adopters: capability scoping, origin policy, CI posture, and secret handling.",
  },
  {
    src: "plugins.md",
    out: "plugins/overview.md",
    title: "Plugins overview",
    description:
      "The browxai plugin runtime: install model, the reproducibility surface, lifecycle, and namespacing.",
  },
  {
    src: "plugins-first-party.md",
    out: "plugins/first-party.md",
    title: "First-party plugins",
    description:
      "The @browxai plugin set, the example plugin plus the figma, tldraw, and excalidraw canvas adapters: every tool, args, return shapes, and error envelopes.",
  },
  {
    src: "plugin-authoring.md",
    out: "plugins/authoring.md",
    title: "Authoring plugins",
    description:
      "Write a browxai plugin: the manifest, tool registration, capabilities, validation, and publishing.",
  },
  {
    src: "plugin-governance.md",
    out: "plugins/governance.md",
    title: "Plugin governance",
    description: "How browxai plugins are reviewed, trust-tagged, and maintained over time.",
  },
  {
    src: "plugins-community.md",
    out: "plugins/community.md",
    title: "Community plugins",
    description:
      "The browxai plugin list: entry format, what a listed plugin has to disclose, and how to submit one by pull request.",
  },
];

// Agent-facing pages. These never render as HTML and are not in the human
// sidebar - they are served only as plaintext .md (linked from llms.txt) so a
// coding agent driving browxai gets the full footgun map, while the rendered
// site stays focused on the end user.
export const agentOnlyPages = [
  {
    src: "agent-guidance.md",
    out: "guides/agent-guidance.md",
    title: "Agent guidance",
    description:
      "The reach-for-this-not-that map for agents driving browxai: eval_js vs the curated surface, scoped reads, screenshot budgets, flake_check, BYOB cleanup, and capability minimalism.",
  },
];

// docs/ names its sibling pages by repo path (`docs/plugins.md`), as a link
// label or as bare code. On the site that reads like a dead file name, so each
// one becomes a link labelled with the page it opens. Fenced code stays as is.
const pageLinks = {
  "threat-model.md": ["Threat model", "/security/threat-model/"],
  "tool-reference.md": ["Tool reference", "/reference/tool-reference/"],
  "roadmap.md": ["Roadmap", "/reference/roadmap/"],
  "plugins.md": ["Plugins overview", "/plugins/overview/"],
  "plugins-first-party.md": ["First-party plugins", "/plugins/first-party/"],
  "plugin-authoring.md": ["Authoring plugins", "/plugins/authoring/"],
  "plugin-governance.md": ["Plugin governance", "/plugins/governance/"],
  "plugins-community.md": ["Community plugins", "/plugins/community/"],
  "agent-guidance.md": ["Agent guidance", `${GITHUB}/blob/main/docs/agent-guidance.md`],
};

/** Apply `fn` to every line outside fenced code blocks. */
function outsideFences(text, fn) {
  let inFence = false;
  return text
    .split("\n")
    .map((raw) => {
      if (/^\s*(```+|~~~+)/.test(raw)) {
        inFence = !inFence;
        return raw;
      }
      return inFence ? raw : fn(raw);
    })
    .join("\n");
}

/** Relabel `[`docs/x.md`](...)` links and link bare `docs/x.md` mentions. */
export function linkPagePaths(text) {
  return outsideFences(text, (line) =>
    line
      .replace(/\[`docs\/([a-z-]+\.md)`\]\(/g, (m, file) =>
        pageLinks[file] ? `[${pageLinks[file][0]}](` : m,
      )
      .replace(/(?<!\[)`docs\/([a-z-]+\.md)`(?!\])/g, (m, file) =>
        pageLinks[file] ? `[${pageLinks[file][0]}](${pageLinks[file][1]})` : m,
      ),
  );
}

/**
 * Fail on em and en dashes in prose (outside fenced blocks and inline code).
 * Sources are written without them, so the site never shows a dash of any kind
 * and nothing is rewritten silently. Returns the text unchanged.
 */
export function assertNoDashes(text) {
  let inFence = false;
  text.split("\n").forEach((raw, i) => {
    if (/^\s*(```+|~~~+)/.test(raw)) {
      inFence = !inFence;
      return;
    }
    if (!inFence && /[\u2013\u2014]/.test(stripCodeSpans(raw))) {
      throw new Error(`em or en dash in prose, line ${i + 1}: ${raw.slice(0, 80)}`);
    }
  });
  return text;
}

export const q = (s) => `"${s.replace(/"/g, '\\"')}"`;

/**
 * Apply the full transform pipeline to raw source text, returning the page body
 * (no frontmatter, no banner). H1 is dropped - the title comes from frontmatter
 * (HTML) or is prepended by the .md endpoint. Pure (no file IO) so the .md
 * endpoint can call it on text it read itself at build time.
 */
export function transformText(text) {
  text = assertNoDashes(text);
  text = linkPagePaths(text);
  for (const [re, to] of linkMap) text = text.replace(re, to);
  // Repo-relative links (valid inside docs/, dead on the published site) point
  // at repo root, so rewrite them to GitHub. Directories -> tree, files -> blob.
  text = text.replace(/\]\(\.\.\/([^)]+)\)/g, (_, p) => {
    const kind = p.endsWith("/") ? "tree" : "blob";
    return `](${GITHUB}/${kind}/main/${p.replace(/\/$/, "")})`;
  });
  text = text.replace(/^#\s+.*\n+/, ""); // drop the H1
  return text.trimStart();
}

/** Read a source file (resolved against docs/) and transform it. */
export function transformBody(page) {
  return transformText(readFileSync(join(SRC, page.src), "utf8"));
}
