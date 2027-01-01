// Per-session download-capture pipeline. The reverse of `upload_file`:
// intercept Playwright `download` events, persist the artifact to a
// workspace-rooted slot, and surface it on `ActionResult.downloads[]` plus
// `download_get` for byte-level retrieval.
//
// Design notes:
//   - **Off by default.** A session's listener is always attached at creation,
//     but it only persists files when `DownloadsRegistry.captureOn` is true
//     (toggled by the `downloads_capture` MCP tool). When off the listener
//     deletes Playwright's temp artifact and records nothing — keeps the
//     no-trace posture for sessions that never opted in.
//   - **Workspace-rooted paths only.** Captured files land in
//     `$BROWX_WORKSPACE/.downloads/<sessionId>/<id>-<sanitised-name>`. The
//     suggested filename from the page is *sanitised* (no path separators, no
//     traversal, no NULs, no control bytes, length-capped) before composing the
//     on-disk name. Same posture as `upload.ts`'s workspace-escape rejection.
//   - **Per-session.** Each `SessionEntry` owns a registry; entries don't
//     cross sessions. Ids are session-local and monotonic.
//   - Gated by the existing `file-io` capability (no new capability), same as
//     `upload_file`.

import { randomBytes } from "node:crypto";
import { trimFilenameEdges } from "../util/filename-edges.js";
import { readFileSync, statSync, unlinkSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { BrowserContext, Download, Page } from "playwright-core";
import { log } from "../util/logging.js";
import { ensurePrivateDir, PRIVATE_FILE_MODE, tightenMode } from "../util/private-write.js";
import { assertWriteStaysInside } from "../util/workspace.js";
import type { Mask } from "../util/frame-cap.js";
import type { SecretRegistry } from "../util/secrets.js";
import { toDiskName } from "../util/filename-chars.js";
import { stripControlAndSeparators } from "./asset-export-naming.js";
import { isOwnedPopup } from "../session/dialog-attach.js";
import {
  DOWNLOAD_MAX_MB_ENV,
  MAX_CAPTURE_LIMITS_MB,
  captureLimitsFrom,
  mib,
  raiseHint,
} from "../util/capture-limits.js";

/** What lands on `ActionResult.downloads[]` and `download_get`. Workspace-rooted
 *  paths only; never absolute outside `$BROWX_WORKSPACE`. */
export interface CapturedDownload {
  /** session-local monotonic id (`d1`, `d2`, …) — pass back to `download_get`. */
  id: string;
  /** filename the page suggested (sanitised; raw value kept too). */
  suggestedFilename: string;
  /** raw page-supplied filename pre-sanitisation, only present when sanitisation
   *  changed it. Useful when an agent wants to know the original (e.g. routing
   *  decisions) but the on-disk name diverged. */
  rawSuggestedFilename?: string;
  /** best-effort MIME type. Playwright doesn't expose the HTTP `Content-Type`
   *  on `Download`, so this is filename-extension-inferred. May be undefined. */
  mimeType?: string;
  /** size of the persisted file in bytes. 0 if the file vanished before we
   *  could stat it (best-effort). */
  sizeBytes: number;
  /** absolute on-disk path, ALWAYS rooted under `$BROWX_WORKSPACE/.downloads/`.
   *  Empty when the download was refused. */
  path: string;
  /** Why the download was not kept (cancelled, or its file deleted), when it
   *  was not. `sizeBytes` is 0 for one cancelled before it was measured. */
  refused?: string;
  /** epoch-ms when the download fired. */
  capturedAt: number;
}

/** Per-session download registry. One instance per SessionEntry. */
export class DownloadsRegistry {
  /** Toggled by the `downloads_capture` MCP tool. */
  captureOn = false;
  /** Active captures, keyed by id. Bounded to MAX_FILES saved files and
   *  MAX_REFUSED refusals, the oldest of each evicted. */
  private entries = new Map<string, CapturedDownload>();
  private nextId = 1;
  /** Captures that have fired and are not yet sliced into an ActionResult. An
   *  entry leaves when an action-window slice picks it up, when its capture is
   *  evicted, or after `PENDING_TTL_MS`. */
  private pendingSince: CapturedDownload[] = [];
  /** Saved files kept on disk per session before the oldest is evicted.
   *  Prevents an unbounded download loop from filling the disk. */
  static readonly MAX_FILES = 100;
  /** Refused downloads kept per session before the oldest is evicted. */
  static readonly MAX_REFUSED = 100;
  /** Downloads saved at once. Each one the browser starts past this is
   *  cancelled and recorded as refused, so a page cannot fill the disk with
   *  parallel downloads before the per-file cap sees any of them. */
  static readonly MAX_IN_FLIGHT = 8;
  /** Downloads being saved now. */
  inFlight = 0;
  /** Per-file byte cap. Read from the environment when unset. */
  maxBytes: number | undefined = undefined;
  /** How long one download may take; `DOWNLOAD_MAX_WAIT_MS` unless a test
   *  sets it. */
  maxWaitMs = DOWNLOAD_MAX_WAIT_MS;
  /** How long a capture waits in `pendingSince` for an action window to claim it. */
  static readonly PENDING_TTL_MS = 60_000;
  /** Secrets mask for a download's name. Applied to the raw name before it is
   *  rewritten and cut, so the reported and on-disk names hold `<NAME>`. */
  private nameMask: Mask | null = null;

  /** Mask download names with the session's secrets registry. */
  setSecrets(secrets: SecretRegistry): void {
    this.nameMask = (s) => secrets.applyMaskInText(s);
  }

  /** A page-supplied name, masked, then made safe for disk. `name` is the form
   *  the caller sees, `disk` the form the file is written under (`<>:"|?*`
   *  become `_`, trailing dots/spaces are stripped, and Windows reserved device
   *  names get a leading `_`). */
  safeName(raw: string): { name: string; disk: string; masked: string } {
    const masked = this.nameMask ? this.nameMask(raw) : raw;
    const name = sanitiseFilename(masked, "caller");
    return { name, disk: sanitiseFilename(masked, "disk"), masked };
  }

  constructor(
    /** Per-session storage dir: `$BROWX_WORKSPACE/.downloads/<sessionId>/`. */
    readonly storageDir: string,
    /** The workspace root, when known. A capture then checks the real path of
     *  the file stays inside it. */
    readonly workspaceRoot?: string,
  ) {}

  /** List all captured downloads for this session (most-recent first). */
  list(): CapturedDownload[] {
    return [...this.entries.values()].reverse();
  }

  /** Look up a capture by id; undefined if not present. */
  get(id: string): CapturedDownload | undefined {
    return this.entries.get(id);
  }

  /** Slice captures that fired after `tsMs` (action-window slice). Returns a
   *  snapshot of the captures so the action-window can include them on the
   *  ActionResult without exposing the live registry. */
  since(tsMs: number): CapturedDownload[] {
    // A slice from `tsMs` claims every pending capture it covers.
    this.pendingSince = this.pendingSince.filter((d) => d.capturedAt < tsMs);
    this.dropStalePending();
    return [...this.entries.values()].filter((d) => d.capturedAt >= tsMs);
  }

  /** Number of captures still waiting for an action-window slice. */
  pendingCount(): number {
    this.dropStalePending();
    return this.pendingSince.length;
  }

  private dropStalePending(): void {
    const cutoff = Date.now() - DownloadsRegistry.PENDING_TTL_MS;
    this.pendingSince = this.pendingSince.filter((d) => d.capturedAt >= cutoff);
  }

  /** Record a capture. Caller has already persisted the file at `path`, or
   *  passes an empty one for a refused download. Saved files and refusals have
   *  a cap each, so a flood of refusals never evicts a saved file. */
  record(record: Omit<CapturedDownload, "id">): CapturedDownload {
    const id = `d${this.nextId++}`;
    const entry: CapturedDownload = { id, ...record };
    this.entries.set(id, entry);
    this.pendingSince.push(entry);
    this.dropStalePending();
    if (entry.path) this.evictOldest((e) => e.path !== "", DownloadsRegistry.MAX_FILES);
    else this.evictOldest((e) => e.path === "", DownloadsRegistry.MAX_REFUSED);
    return entry;
  }

  /** Drop the oldest entries of one kind until at most `max` are left, with
   *  the file of each. */
  private evictOldest(ofKind: (e: CapturedDownload) => boolean, max: number): void {
    const kind = [...this.entries.values()].filter(ofKind);
    for (const victim of kind.slice(0, Math.max(0, kind.length - max))) {
      this.entries.delete(victim.id);
      this.pendingSince = this.pendingSince.filter((d) => d !== victim);
      if (!victim.path) continue;
      // unlink under the workspace-rooted storageDir (BROWX_WORKSPACE).
      try {
        unlinkSync(victim.path);
      } catch {
        /* best-effort cleanup */
      }
    }
  }
}

/** Sanitise a page-supplied filename for safe on-disk use. Rules (mirrors the
 *  workspace-escape posture in `upload.ts`):
 *    - strip path separators (`/`, `\`) and NUL/control bytes — collapses any
 *      traversal attempt to a flat filename.
 *    - reject leading dots so we never write to a hidden `.foo` file.
 *    - cap at 200 chars (leaves room for the `<id>-` prefix on filesystems
 *      with 255-byte name limits).
 *    - empty / all-stripped → fall back to `"download"`.
 *    - for `"disk"` (the default), replace the characters Windows refuses in a
 *      file name (`<>:"|?*`) with `_`, strip trailing dots and spaces, and
 *      prefix Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`,
 *      `COM1`-`COM9`, `LPT1`-`LPT9`) with `_`. `"caller"` keeps them, for the
 *      name returned to the agent.
 *  Exported for unit tests. */
export function sanitiseFilename(raw: string, form: "disk" | "caller" = "disk"): string {
  if (typeof raw !== "string") return "download";
  // strip NUL + control bytes (0x00-0x1f, 0x7f) and path separators.
  let name = stripControlAndSeparators(raw);
  // collapse runs of dots ("../.." → ".") so the literal substring `..`
  // never survives — eliminates "looks-like-traversal" appearance even though
  // the lack of separators already makes traversal impossible.
  name = name.replace(/\.{2,}/g, ".");
  // collapse repeated underscores from the strip pass.
  name = name.replace(/_+/g, "_");
  // strip leading dots so we don't write a hidden file.
  name = name.replace(/^\.+/, "");
  // strip leading/trailing whitespace, dots, underscores — these only exist
  // because of the strip passes above; without them the filename "/" would
  // remain as "_" which is unhelpful + tests as if it carried information.
  name = trimFilenameEdges(name);
  // cap length.
  if (name.length > 200) name = name.slice(0, 200);
  if (!name) return "download";
  if (form === "caller") return name;
  let disk = toDiskName(name);
  if (disk.length > 200) disk = disk.slice(0, 200).replace(/[. ]+$/, "");
  return disk || "download";
}

/** Best-effort MIME type from a filename extension. Tiny built-in table; this
 *  is metadata only (we never reject on it), so an unknown extension just
 *  yields `undefined`. */
export function mimeTypeFromName(name: string): string | undefined {
  const m = /\.([a-zA-Z0-9]+)$/.exec(name);
  if (!m) return undefined;
  const ext = m[1]!.toLowerCase();
  const map: Record<string, string> = {
    pdf: "application/pdf",
    csv: "text/csv",
    tsv: "text/tab-separated-values",
    txt: "text/plain",
    json: "application/json",
    xml: "application/xml",
    html: "text/html",
    htm: "text/html",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    svg: "image/svg+xml",
    zip: "application/zip",
    tar: "application/x-tar",
    gz: "application/gzip",
    mp3: "audio/mpeg",
    mp4: "video/mp4",
    webm: "video/webm",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    xls: "application/vnd.ms-excel",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    doc: "application/msword",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ppt: "application/vnd.ms-powerpoint",
  };
  return map[ext];
}

/** Attach the Playwright `download` listener to a context. The listener fires
 *  for every download on every page in the context (now or later). When
 *  capture is OFF the artifact is silently deleted; when ON it's persisted and
 *  the registry records it. Errors during capture never propagate — they
 *  surface as warnings on the session's log only. Returns the call that detaches it: a
 *  download still waiting then is given up, as it is when the context closes.
 *
 *  `root` is set for an attached session, which shares its context with the
 *  person's tabs. Only downloads of `root` and its popups are handled then; any
 *  other is left alone, neither captured nor cancelled. */
export function attachDownloadCapture(
  context: BrowserContext,
  registry: DownloadsRegistry,
  opts: { root?: Page } = {},
): () => void {
  // A download waiting on the browser gives its slot back when the context
  // closes, so a stalled download never holds one for good.
  let onClose = (): void => undefined;
  const closed = new Promise<"closed">((res) => {
    onClose = () => res("closed");
  });
  const onDownload = (download: Download): void => {
    void handleDownload(download, registry, closed).catch((err) => {
      log.warn("downloads: capture failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  };
  const { root } = opts;
  // The context hears every tab. An attached session listens on its own pages.
  const owned = new Set<Page>();
  let disposed = false;
  const wire = (page: Page): void => {
    owned.add(page);
    page.on("download", onDownload);
  };
  const onPage = (page: Page): void => {
    void isOwnedPopup(page, owned).then((yes) => {
      if (yes && !disposed) wire(page);
    });
  };
  if (root) {
    wire(root);
    context.on("page", onPage);
  } else {
    context.on("download", onDownload);
  }
  context.on("close", onClose);
  return () => {
    disposed = true;
    context.off("page", onPage);
    context.off("download", onDownload);
    context.off("close", onClose);
    for (const page of owned) page.off("download", onDownload);
    onClose();
  };
}

/** How long a download may take before its slot is given back and it is
 *  cancelled. */
export const DOWNLOAD_MAX_WAIT_MS = 30 * 60 * 1000;

/** The browser's finished temp file, or why there is none. */
async function finishedTempFile(
  download: Download,
  closed: Promise<"closed">,
  waitMs: number,
): Promise<{ path: string | null } | "closed" | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((res) => {
    timer = setTimeout(() => res("timeout"), waitMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      Promise.resolve()
        .then(() => download.path())
        .then((path) => ({ path }))
        .catch(() => ({ path: null })),
      closed,
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function handleDownload(
  download: Download,
  registry: DownloadsRegistry,
  closed: Promise<"closed">,
): Promise<void> {
  if (!registry.captureOn) {
    // Capture disabled for this session: discard the artifact and record
    // nothing. Playwright still buffers downloads to a temp file when
    // `acceptDownloads: true`; cancelling drops the temp file.
    await download.cancel().catch(() => undefined);
    return;
  }
  if (registry.inFlight >= DownloadsRegistry.MAX_IN_FLIGHT) {
    // Recorded before the cancel, so the action that started it reports it.
    refuseOverInFlight(download, registry);
    await download.cancel().catch(() => undefined);
    return;
  }
  registry.inFlight++;
  try {
    const temp = await finishedTempFile(download, closed, registry.maxWaitMs);
    if (temp === "closed" || temp === "timeout") {
      await download.cancel().catch(() => undefined);
      if (temp === "timeout") log.warn("downloads: cancelled, the download did not finish in time");
      return;
    }
    await persistDownload(download, registry, temp.path);
  } finally {
    registry.inFlight--;
    // Playwright keeps its own copy of every download until the context
    // closes. The workspace copy (or the refusal) is all that is needed.
    await download.delete().catch(() => undefined);
  }
}

async function persistDownload(
  download: Download,
  registry: DownloadsRegistry,
  tempPath: string | null,
): Promise<void> {
  // The name is masked before the rewrite and the cut: the rewrite changes a
  // value holding `/` or `..` so it no longer matches, and the cut can split
  // one. `raw` from here on is the masked name.
  const {
    name: safe,
    disk,
    masked: raw,
  } = registry.safeName(download.suggestedFilename() ?? "download");
  // Ensure storage dir exists (created lazily; sessions that never opt in
  // never create it). The dir is workspace-rooted (BROWX_WORKSPACE/.downloads
  // via the SessionEntry factory in server.ts — never cwd).
  if (registry.workspaceRoot) {
    assertWriteStaysInside(registry.workspaceRoot, registry.storageDir, "downloads_capture");
  }
  ensurePrivateDir(registry.storageDir);
  // Compose final on-disk path. We can't know the id yet (registry assigns
  // it on `record`); use a millisecond+random prefix to disambiguate
  // simultaneous downloads, then we'll record once persisted.
  const prefix = `${Date.now()}-${randomBytes(4).toString("hex")}`;
  const target = join(registry.storageDir, `${prefix}-${disk}`);
  // Reject any composed path that doesn't resolve INSIDE storageDir. Defence
  // in depth — sanitiseFilename already strips separators, but if a future
  // change loosens it the workspace-escape guard catches it.
  const resolved = resolve(target);
  const root = resolve(registry.storageDir);
  if (resolved !== root && !resolved.startsWith(root + sep)) {
    await download.cancel().catch(() => undefined);
    log.warn("downloads: refusing to persist outside storage dir", { resolved, root });
    return;
  }
  const maxBytes = registry.maxBytes ?? captureLimitsFrom().downloadBytes;
  // Measured on the browser's finished temp file first, so an oversized file
  // is never copied into the workspace.
  const tempSize = tempPath ? sizeOf(tempPath) : null;
  if (tempSize !== null && tempSize > maxBytes) {
    refuseOversized(registry, safe, raw, tempSize, maxBytes);
    return;
  }
  try {
    if (registry.workspaceRoot) {
      assertWriteStaysInside(registry.workspaceRoot, resolved, "downloads_capture");
    }
    await download.saveAs(resolved);
    tightenMode(resolved, PRIVATE_FILE_MODE);
  } catch (err) {
    log.warn("downloads: saveAs failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return;
  }
  const sizeBytes = sizeOf(resolved) ?? 0;
  // A temp file Playwright could not name is measured here, after the copy.
  if (sizeBytes > maxBytes) {
    // `resolved` sits under the session's storage dir in BROWX_WORKSPACE.
    try {
      unlinkSync(resolved);
    } catch {
      /* best-effort cleanup */
    }
    refuseOversized(registry, safe, raw, sizeBytes, maxBytes);
    return;
  }
  registry.record({ ...downloadFields(safe, raw, sizeBytes), path: resolved });
}

/** A file's size, or null when it cannot be read. */
function sizeOf(path: string): number | null {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}

/** The fields every recorded download carries. */
function downloadFields(
  safe: string,
  raw: string,
  sizeBytes: number,
): Omit<CapturedDownload, "id" | "path"> {
  return {
    suggestedFilename: safe,
    ...(raw !== safe ? { rawSuggestedFilename: raw } : {}),
    mimeType: mimeTypeFromName(safe),
    sizeBytes,
    capturedAt: Date.now(),
  };
}

/** Record a download that was over the per-file limit; its file is gone. */
function refuseOversized(
  registry: DownloadsRegistry,
  safe: string,
  raw: string,
  sizeBytes: number,
  maxBytes: number,
): void {
  const refused =
    `the file is ${mib(sizeBytes)}, over the ${mib(maxBytes)} download limit, and was deleted. ` +
    raiseHint(DOWNLOAD_MAX_MB_ENV, MAX_CAPTURE_LIMITS_MB.download);
  log.warn("downloads: refused an oversized download", { sizeBytes, maxBytes });
  registry.record({ ...downloadFields(safe, raw, sizeBytes), path: "", refused });
}

/** Record a download the browser started while the most allowed were saving. */
function refuseOverInFlight(download: Download, registry: DownloadsRegistry): void {
  const limit = DownloadsRegistry.MAX_IN_FLIGHT;
  const { name, masked } = registry.safeName(download.suggestedFilename() ?? "download");
  log.warn("downloads: cancelled, too many downloads in flight", { limit });
  registry.record({
    ...downloadFields(name, masked, 0),
    path: "",
    refused: `${limit} downloads were already being saved, the most at once, so this one was cancelled. Start it again when they have finished.`,
  });
}

/** Largest file `download_get` returns inline as base64: 16 MiB. A larger capture
 *  stays on disk and is reachable by path (`pathOnly:true`). */
export const MAX_DOWNLOAD_GET_BYTES = 16 * 1024 * 1024;

/** Read a captured download's bytes. Returns base64, or only the size and path
 *  when `pathOnly` is set. Throws if the id is unknown, the file vanished, or the
 *  file is over `maxBytes`. The size is checked before any byte is read. */
export function readCapturedBytes(
  reg: DownloadsRegistry,
  id: string,
  opts: { pathOnly?: boolean; maxBytes?: number } = {},
): { base64?: string; bytes: number; path: string; mimeType?: string; suggestedFilename: string } {
  const entry = reg.get(id);
  if (!entry) {
    throw new Error(
      `download_get: unknown id "${id}". Call downloads_capture({on:true}) before the action that triggers the download, then read the id from ActionResult.downloads[]`,
    );
  }
  if (entry.refused !== undefined) {
    throw new Error(`download_get: "${entry.suggestedFilename}" was not kept: ${entry.refused}`);
  }
  const maxBytes = opts.maxBytes ?? MAX_DOWNLOAD_GET_BYTES;
  let size: number;
  try {
    size = statSync(entry.path).size;
  } catch (err) {
    throw new Error(
      `download_get: file vanished for id "${id}" at ${entry.path} (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  if (opts.pathOnly) {
    return {
      bytes: size,
      path: entry.path,
      mimeType: entry.mimeType,
      suggestedFilename: entry.suggestedFilename,
    };
  }
  if (size > maxBytes) {
    throw new Error(
      `download_get: "${entry.suggestedFilename}" is ${size} bytes, over the ${maxBytes}-byte limit for inline content. The file is saved at ${entry.path}; call download_get with pathOnly:true to get the path without the content.`,
    );
  }
  let buf: Buffer;
  try {
    buf = readFileSync(entry.path);
  } catch (err) {
    throw new Error(
      `download_get: file vanished for id "${id}" at ${entry.path} (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  return {
    base64: buf.toString("base64"),
    bytes: buf.length,
    path: entry.path,
    mimeType: entry.mimeType,
    suggestedFilename: entry.suggestedFilename,
  };
}
