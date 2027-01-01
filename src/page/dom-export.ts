/// <reference lib="dom" />
// `dom_export` — full DOM dump.
//
// Two formats:
//
//   - `html` (default) — `document.documentElement.outerHTML` written
//     verbatim to a workspace-rooted `.html` file. The agent has already
//     stabilized the page (`navigate` + any settle) — the tool does NOT
//     inject its own wait, same posture as `page_archive`.
//
//   - `jsonl` — one JSON object per line, depth-first walk:
//       `{tag, role?, attrs, text?, ref?, depth}`
//     A grep-friendly serialization for the cases where the agent needs
//     to scan structure without parsing HTML. `attrs` is a flat
//     attribute-name → value map; `text` is set only for nodes whose
//     direct text content is non-empty (whitespace-trimmed); `ref` echoes
//     the stable `eN` ref when the node was discovered as part of a prior
//     `snapshot()` / `find()` (otherwise omitted — refs aren't minted
//     during the dump itself).
//
// Shadow-DOM traversal (default ON, `includeShadow:true`):
//   The walker descends into every open shadow root (`Element.shadowRoot`
//   when not null). Closed shadow roots are inaccessible by web-platform
//   design — `shadowRoot` returns null and the tree behind them is
//   genuinely unreachable. The result envelope surfaces the limitation
//   via `warnings[]` when the document is detected to have HTML content
//   that hints at custom elements (best-effort heuristic).
//
// Secrets-masking interplay (DELIBERATE GAP):
//   Same gap as `page_archive` / `element_export`. The dump is faithful;
//   running egress masking over it would corrupt inline JSON state blobs.
//   The `warnings[]` array always carries the caveat as its first entry.

import { resolve as resolvePath, dirname } from "node:path";
import { statSync } from "node:fs";
import { resolveWorkspaceWriteFilePath } from "../util/workspace.js";
import { writePrivateFile, ensurePrivateParent } from "../util/private-write.js";
import { dropControlEntries, stripControlHosts } from "../helper/human-control-filter.js";

export type DomExportFormat = "html" | "jsonl";

/** Maximum UTF-8 byte size written by `dom_export` on the host: 16 MiB. */
export const DOM_EXPORT_MAX_BYTES = 16 * 1024 * 1024;

export interface DomExportArgs {
  /** Output format. Default `"html"`. */
  format?: DomExportFormat;
  /** Walk open shadow roots when serialising. Default `true`. Closed
   *  shadow roots are inaccessible (web-platform constraint). */
  includeShadow?: boolean;
  /** Workspace-rooted output path. Default
   *  `dom-dumps/<sessionId>-<ISO>.{html|jsonl}`. Rejected if it escapes
   *  $BROWX_WORKSPACE. */
  path?: string;
}

export interface DomExportResult {
  ok: true;
  format: DomExportFormat;
  /** Absolute, workspace-rooted output path. */
  path: string;
  /** Size on disk, in bytes. */
  sizeBytes: number;
  /** Total DOM nodes walked. For `html` mode, derived from a single
   *  page-side count; for `jsonl` mode, the line count. */
  nodeCount: number;
  /** Count of open shadow roots descended into during the walk. Zero
   *  for `html` mode (shadow content is inaccessible to `outerHTML` —
   *  see the warning). */
  shadowRootCount: number;
  /** Non-fatal advisories. Always carries the secrets-masking caveat;
   *  also surfaces the closed-shadow + outerHTML-loses-shadow gaps. */
  warnings: string[];
}

/** Workspace-relative default — namespaced under `dom-dumps/`. */
export function defaultDomExportPath(sessionId: string, format: DomExportFormat): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "_") || "default";
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const ext = format === "jsonl" ? ".jsonl" : ".html";
  return `dom-dumps/${safe}-${ts}${ext}`;
}

/** Page-side walk function — returns either a single string (html mode)
 *  or an array of JSONL-ready objects (jsonl mode). One round-trip per
 *  invocation; the dump is bounded by the page's DOM size, no per-node
 *  evaluate.
 *
 *  Passed as a real function literal (NOT a stringified expression) so
 *  Playwright's `Page.evaluate(fn, arg)` path serializes the source and
 *  invokes in-page with the arg — a stringified `(args) => {...}` would
 *  evaluate to the function value uncalled, which CDP can't serialize. */
const PAGE_WALK_FN = (args: {
  mode: DomExportFormat;
  includeShadow: boolean;
  maxBytes?: number;
}): PageWalkResult => {
  const mode = args.mode;
  const includeShadow = args.includeShadow;
  const maxBytes = args.maxBytes ?? 16 * 1024 * 1024;
  let hasCustomElements = false;
  try {
    const all = document.querySelectorAll("*");
    for (let i = 0; i < all.length && i < 500; i++) {
      if (all[i]!.tagName && all[i]!.tagName.indexOf("-") !== -1) {
        hasCustomElements = true;
        break;
      }
    }
  } catch {
    // best-effort: querySelectorAll can throw on hostile/torn-down documents
  }

  if (mode === "html") {
    const html = document.documentElement ? document.documentElement.outerHTML : "";
    let count = 0;
    try {
      count = document.querySelectorAll("*").length;
    } catch {
      // best-effort: leave count=0 if querySelectorAll throws
    }
    if (html.length > maxBytes) {
      return {
        oversizeBytes: html.length,
        nodeCount: count,
        shadowRootCount: 0,
        hasCustomElements,
      };
    }
    return { html, nodeCount: count, shadowRootCount: 0, hasCustomElements };
  }
  const nodes: Array<Record<string, unknown>> = [];
  let shadowRoots = 0;
  let approxBytes = 0;
  let oversizeBytes: number | undefined;
  function attrsOf(el: Element): Record<string, string> {
    const a: Record<string, string> = {};
    const atts = el.attributes;
    if (!atts) return a;
    for (let i = 0; i < atts.length; i++) {
      a[atts[i]!.name] = atts[i]!.value;
    }
    return a;
  }
  function directText(el: Element): string {
    let t = "";
    const kids = el.childNodes;
    for (let i = 0; i < kids.length; i++) {
      if (kids[i]!.nodeType === 3) t += kids[i]!.nodeValue || "";
    }
    return t.replace(/\s+/g, " ").trim();
  }
  const MAX_DEPTH = 2000;
  function buildEntry(node: Element, depth: number): Record<string, unknown> {
    const entry: Record<string, unknown> = {
      tag: (node.tagName || "").toLowerCase(),
      attrs: attrsOf(node),
      depth,
    };
    const role = node.getAttribute("role");
    if (role) entry.role = role;
    const txt = directText(node);
    if (txt) entry.text = txt;
    const refAttr = node.getAttribute("data-browx-ref") || "";
    if (refAttr) entry.ref = refAttr;
    return entry;
  }
  function pushChildren(
    stack: Array<{ node: Element; depth: number }>,
    node: Element,
    depth: number,
  ): void {
    if (depth >= MAX_DEPTH) return;
    // Push light children first (reversed), then shadow children (reversed),
    // so shadow children pop before light children — preserving DFS order.
    const kids = node.children;
    for (let k = kids.length - 1; k >= 0; k--) {
      stack.push({ node: kids[k]!, depth: depth + 1 });
    }
    if (includeShadow && node.shadowRoot) {
      shadowRoots++;
      const sKids = node.shadowRoot.children;
      for (let j = sKids.length - 1; j >= 0; j--) {
        stack.push({ node: sKids[j]!, depth: depth + 1 });
      }
    }
  }
  function visitRoot(start: Element): void {
    const stack: Array<{ node: Element; depth: number }> = [{ node: start, depth: 0 }];
    // cap: bounded by MAX_DEPTH and maxBytes
    while (stack.length > 0 && oversizeBytes === undefined) {
      const { node, depth } = stack.pop()!;
      if (!node || node.nodeType !== 1 || depth > MAX_DEPTH) continue;
      const entry = buildEntry(node, depth);
      approxBytes += JSON.stringify(entry).length + 1;
      if (approxBytes > maxBytes) {
        oversizeBytes = approxBytes;
        return;
      }
      nodes.push(entry);
      pushChildren(stack, node, depth);
    }
  }
  if (document.documentElement) visitRoot(document.documentElement);
  if (oversizeBytes !== undefined) {
    return {
      oversizeBytes,
      nodeCount: nodes.length,
      shadowRootCount: shadowRoots,
      hasCustomElements,
    };
  }
  return {
    nodes,
    nodeCount: nodes.length,
    shadowRootCount: shadowRoots,
    hasCustomElements,
  };
};

interface PageWalkResult {
  html?: string;
  nodes?: Array<Record<string, unknown>>;
  oversizeBytes?: number;
  nodeCount: number;
  shadowRootCount: number;
  hasCustomElements: boolean;
}

function domExportOversizeError(bytes: number, maxBytes: number, format: DomExportFormat): Error {
  return new Error(
    `dom_export: ${format} output (${bytes} bytes) exceeds the ${maxBytes}-byte host limit. ` +
      `Use element_export on a smaller subtree, or use snapshot/extract to read specific sections.`,
  );
}

function serializeJsonlCapped(
  nodes: Array<Record<string, unknown>>,
  maxBytes: number,
): { body: string; nodeCount: number } {
  const lines: string[] = [];
  let totalBytes = 0;
  for (const n of nodes) {
    const line = JSON.stringify(n);
    totalBytes += Buffer.byteLength(line, "utf8") + 1;
    if (totalBytes > maxBytes) {
      throw domExportOversizeError(totalBytes, maxBytes, "jsonl");
    }
    lines.push(line);
  }
  const body = lines.join("\n") + (lines.length > 0 ? "\n" : "");
  return { body, nodeCount: lines.length };
}

/** Thin adapter - `Page.evaluate(fn, args)`. Keeps the unit tests
 *  trivial: a stub that returns whatever `PageWalkResult` it was
 *  programmed with. `evaluate` takes a real function (Playwright
 *  serializes it + invokes in-page with arg) - passing a stringified
 *  arrow expression returns the function value uncalled. */
export interface DomExportPage {
  evaluate<T, Arg>(fn: (arg: Arg) => T | Promise<T>, args?: Arg): Promise<T>;
}

export async function domExport(
  page: DomExportPage,
  workspaceRoot: string,
  sessionId: string,
  args: DomExportArgs = {},
  maxBytes: number = DOM_EXPORT_MAX_BYTES,
): Promise<DomExportResult> {
  const format: DomExportFormat = args.format ?? "html";
  const includeShadow = args.includeShadow ?? true;
  const relPath = args.path ?? defaultDomExportPath(sessionId, format);
  const resolved = resolveWorkspaceWriteFilePath(workspaceRoot, relPath, "dom_export");

  const walked = await page.evaluate(PAGE_WALK_FN, {
    mode: format,
    includeShadow,
    maxBytes,
  });
  if (walked.oversizeBytes !== undefined) {
    throw domExportOversizeError(walked.oversizeBytes, maxBytes, format);
  }
  // The await_human control's empty host element is browxai's, not the page's.
  if (walked.html) walked.html = stripControlHosts(walked.html);
  if (walked.nodes) walked.nodes = dropControlEntries(walked.nodes);

  const warnings: string[] = [
    "dom_export output is UNMASKED - secrets-masking would corrupt the dump (literal-substring substitution breaks inline JSON / CSS / binary bytes). Treat the dump as sensitive material, same posture as page_archive / dump_storage_state.",
  ];

  let payload: string;
  let nodeCount = walked.nodeCount;
  const shadowRootCount = walked.shadowRootCount;

  if (format === "html") {
    const html = walked.html ?? "";
    const htmlBytes = Buffer.byteLength(html, "utf8");
    if (htmlBytes > maxBytes) {
      throw domExportOversizeError(htmlBytes, maxBytes, "html");
    }
    payload = html;
    // `outerHTML` does not serialise shadow-DOM content (open OR closed),
    // even though open shadow roots are programmatically reachable. The
    // gap is intrinsic to the platform serializer; surface it so the
    // adopter doesn't wonder where the Web Component's interior went.
    if (walked.hasCustomElements || includeShadow) {
      warnings.push(
        "html mode: `documentElement.outerHTML` does NOT include shadow-DOM content (open OR closed) - " +
          'the platform serializer omits shadow trees. For shadow content, use `format:"jsonl"` with `includeShadow:true` (default).',
      );
    }
  } else {
    const serialized = serializeJsonlCapped(walked.nodes ?? [], maxBytes);
    payload = serialized.body;
    nodeCount = serialized.nodeCount;
  }

  // Workspace-rooted by construction - `resolved` is inside BROWX_WORKSPACE.
  ensurePrivateParent(dirname(resolved));
  writePrivateFile(resolved, payload);
  const sizeBytes = statSync(resolved).size;

  if (walked.hasCustomElements) {
    warnings.push(
      "Document uses custom elements. Closed shadow roots are inaccessible by web-platform design - " +
        "any tree behind a closed root is genuinely unreachable from this dump.",
    );
  }

  return {
    ok: true,
    format,
    path: resolvePath(resolved),
    sizeBytes,
    nodeCount,
    shadowRootCount,
    warnings,
  };
}
