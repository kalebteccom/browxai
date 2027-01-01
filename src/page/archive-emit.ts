// page_archive emission strategies — the two ways a fetched archive lands on
// disk. Split out of archive.ts so the orchestrator (pageArchive + discovery +
// fetch phase) stays focused on collecting bytes; this file owns turning the
// collected bytes into files. Behavior-identical to the in-archive.ts originals.
//
//   - `emitArchiveDirectory` — write `index.html` + an `assets/<kind>/` sidecar,
//     rewriting the HTML to relative paths.
//   - `emitArchiveSingleFile` — inline every asset as a `data:` URI into one
//     self-contained HTML file.
//
// Both are workspace-rooted by construction: the `resolved` path was already
// gated through `resolveWorkspacePath` upstream, so writing under it (or its
// parent) cannot escape $BROWX_WORKSPACE.

import { dirname, join } from "node:path";
import { lstatSync, statSync } from "node:fs";
import { ensurePrivateDir, writePrivateFile, ensurePrivateParent } from "../util/private-write.js";
import {
  assetFilename,
  subdirForKind,
  rewriteHtml,
  mimeFromKind,
  inlineResources,
  overBudgetWarning,
  directorySize,
  type Fetched,
  type ArchiveEmitResult,
} from "./archive-assets.js";
import { dropBaseHref } from "../util/rewrite-refs.js";

/** Hard ceiling for single-file mode beyond the user's cap. Browsers
 *  routinely struggle to load HTML > ~150 MB into a single document — the
 *  in-memory `data:` URI cost compounds. We surface a warning when the
 *  single-file output exceeds this, but never refuse: the cap is the cap. */
export const SINGLE_FILE_SOFT_WARN_MB = 150;

/** Emit the multi-file directory archive — each asset under `assets/<kind>/`,
 *  the HTML rewritten to relative paths. Workspace-rooted by construction
 *  (`resolved` ⊆ $BROWX_WORKSPACE). */
export function emitArchiveDirectory(
  resolved: string,
  html: string,
  fetched: Fetched[],
  runningBytes: number,
  warnings: string[],
): ArchiveEmitResult {
  ensurePrivateDir(resolved);
  const assetsRoot = join(resolved, "assets");
  ensurePrivateDir(assetsRoot);
  let resourceCount = 0;
  let droppedCount = 0;
  const replacements: Array<{ rawRef: string; replacement: string }> = [];
  for (const f of fetched) {
    if (!f.r.ok || !f.r.base64) {
      droppedCount++;
      continue;
    }
    const subdir = subdirForKind(f.res.kind);
    const dir = join(assetsRoot, subdir);
    // workspace-rooted: under $BROWX_WORKSPACE (resolveWorkspacePath gated it).
    ensurePrivateDir(dir);
    const filename = assetFilename(f.res.url, f.res.kind, f.r.contentType ?? "");
    writePrivateFile(join(dir, filename), Buffer.from(f.r.base64, "base64"));
    replacements.push({ rawRef: f.res.rawRef, replacement: `assets/${subdir}/${filename}` });
    resourceCount++;
  }
  const rewritten = rewriteHtml(dropBaseHref(html, warnings), replacements, warnings);
  // workspace-rooted: `resolved` ⊆ $BROWX_WORKSPACE (resolveWorkspacePath gated it).
  writePrivateFile(join(resolved, "index.html"), rewritten);
  let sizeBytes: number;
  try {
    sizeBytes = directorySize(resolved);
  } catch {
    sizeBytes = Buffer.byteLength(rewritten, "utf8") + runningBytes;
  }
  return { resourceCount, droppedCount, sizeBytes };
}

/** Finalize a directory-mode archive whose assets were already streamed to disk
 *  as each fetch batch completed. */
export function emitStreamedArchiveIndex(
  resolved: string,
  html: string,
  replacements: Array<{ rawRef: string; replacement: string }>,
  counts: { resourceCount: number; droppedCount: number; runningBytes: number },
  warnings: string[],
): ArchiveEmitResult {
  // workspace-rooted: `resolved` ⊆ $BROWX_WORKSPACE (resolveWorkspacePath gated it).
  ensurePrivateDir(resolved);
  const rewritten = rewriteHtml(dropBaseHref(html, warnings), replacements, warnings);
  writePrivateFile(join(resolved, "index.html"), rewritten);
  let sizeBytes: number;
  try {
    sizeBytes = directorySize(resolved);
  } catch {
    sizeBytes = Buffer.byteLength(rewritten, "utf8") + counts.runningBytes;
  }
  return {
    resourceCount: counts.resourceCount,
    droppedCount: counts.droppedCount,
    sizeBytes,
  };
}

/** Emit the single-file archive — assets inlined as data: URIs in the HTML.
 *  Workspace-rooted by construction (`resolved` ⊆ $BROWX_WORKSPACE). */
export function emitArchiveSingleFile(
  resolved: string,
  html: string,
  fetched: Fetched[],
  warnings: string[],
  limits: { maxBytes: number; inCss?: ReadonlySet<string> },
): ArchiveEmitResult {
  const { maxBytes } = limits;
  try {
    if (lstatSync(resolved).isDirectory()) {
      throw new Error(
        `page_archive: refusing to overwrite directory "${resolved}" with a single-file archive.`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw err;
  }
  // workspace-rooted: dirname(resolved) is the parent of a $BROWX_WORKSPACE path.
  ensurePrivateParent(dirname(resolved));
  const inlined = inlineResources(html, fetched, mimeFromKind, limits, warnings);
  const { resourceCount, droppedCount } = inlined;
  if (inlined.overBudget > 0) warnings.push(overBudgetWarning(inlined.overBudget, maxBytes));
  const rewritten = inlined.html;
  // workspace-rooted: `resolved` ⊆ $BROWX_WORKSPACE (resolveWorkspacePath gated it).
  writePrivateFile(resolved, rewritten);
  const sizeBytes = statSync(resolved).size;
  if (sizeBytes > SINGLE_FILE_SOFT_WARN_MB * 1024 * 1024) {
    warnings.push(
      `single-file archive is ${(sizeBytes / 1024 / 1024).toFixed(1)} MB. ` +
        `Browsers commonly struggle to open inline-data HTML beyond ~${SINGLE_FILE_SOFT_WARN_MB} MB ` +
        '(the data: URI cost compounds in-memory). Use `format:"directory"` for large pages.',
    );
  }
  return { resourceCount, droppedCount, sizeBytes };
}
