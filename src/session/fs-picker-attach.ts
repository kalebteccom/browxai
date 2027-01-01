// Server-side attach/binding adapter for the fs-picker policy. Realm 3 of the
// fs-picker split (the *-attach half) — sibling realms are `fs-picker-policy`
// (Node-side state) and `fs-picker-page-script` (the browser-only init-script
// string). Re-exported by the `fs-picker` barrel.
//
// This is the Playwright/CDP wiring: it installs the two exposeBindings the
// page-side stubs call back into (`__browx_fs_picker_check` /
// `__browx_fs_picker_write`) and re-injects the page script on every new
// document. It reads the policy decision off `FsPickerPolicyState` and routes
// `createWritable()`-driven writes to the workspace.

import type { BrowserContext } from "playwright-core";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, openSync, ftruncateSync, closeSync, statSync } from "node:fs";
import { dirname, basename } from "node:path";
import { boundPageCall } from "../util/deadline.js";
import { capRecordText, textCutFor } from "../util/frame-cap.js";
import { log } from "../util/logging.js";
import {
  PRIVATE_FILE_MODE,
  tightenMode,
  writePrivateFile,
  ensurePrivateParent,
} from "../util/private-write.js";
import type { SecretRegistry } from "../util/secrets.js";
import { bindingGuard, peekPayloadToken, type BindingGuard } from "./binding-guard.js";
import { isCrossOriginCaller } from "./binding-scope.js";
import { contextBindingBudget } from "./context-binding-budget.js";
import { installSharedBinding, type BindingOwner } from "./shared-binding.js";
import {
  MAX_FS_PICKER_FILE_BYTES,
  resolveWorkspaceFsPath,
  SUPPORTED_FS_PICKER_APIS,
  type FsPickerApi,
  type FsPickerAskHandler,
  type FsPickerFile,
  type FsPickerPolicyState,
  type FsPickerRecord,
} from "./fs-picker-policy.js";
import { FS_PICKER_PAGE_SCRIPT } from "./fs-picker-page-script.js";

export { MAX_FS_PICKER_FILE_BYTES };

/** Server-side handle-id → writable-target map. Lives per
 *  `attachFsPickerPolicy` install so multiple sessions don't collide.
 *  `target` is the absolute workspace path the writes go to; `truncated`
 *  flips after the first chunk so subsequent writes append rather than
 *  retruncating. `closed` short-circuits further ops. */
export interface WritableTarget {
  api: FsPickerApi;
  /** Absolute workspace path, or null when the agent supplied `contents`
   *  (open-picker read-side only — writes are dropped with a warning). */
  path: string | null;
  truncated: boolean;
  closed: boolean;
  /** Which `createWritable()` call the handle's state belongs to. */
  writer?: number;
  /** Every byte the page has sent through `write` on this handle. It only
   *  grows, so truncating and rewriting cannot reset it. */
  bytesWritten: number;
  /** The file's current length as this handle last set it. */
  fileBytes: number;
  /** A chunk for this handle was shed over the call budget, so the file now has
   *  a hole. Every later write or close on it rejects page-side instead of
   *  reporting success. */
  shed?: boolean;
}

/** The most picker handles one context remembers. Every allowed picker call
 *  mints a handle, a page can call the picker as often as the binding budget
 *  lets it, and nothing else removes a handle. Past the cap the oldest closed
 *  handle goes first, then the oldest read-only one, then the oldest. */
export const MAX_FS_PICKER_HANDLES = 1024;

export function rememberHandle(
  handles: Map<string, WritableTarget>,
  id: string,
  target: WritableTarget,
): void {
  handles.set(id, target);
  if (handles.size <= MAX_FS_PICKER_HANDLES) return;
  let victim: string | undefined;
  for (const pick of [(t: WritableTarget) => t.closed, (t: WritableTarget) => t.path === null]) {
    for (const [key, t] of handles) {
      if (key !== id && pick(t)) {
        victim = key;
        break;
      }
    }
    if (victim !== undefined) break;
  }
  handles.delete(victim ?? handles.keys().next().value!);
}

/** Thrown out of the write binding when a page asks for a size that is not a
 *  whole number of bytes, or that would take the file or the handle past
 *  `MAX_FS_PICKER_FILE_BYTES`. The page's `write()` / `truncate()` promise
 *  rejects with it and nothing is written. */
export class FsPickerWriteRefused extends Error {
  constructor(message: string, name: "TypeError" | "QuotaExceededError") {
    super(`browxai: ${message}`);
    this.name = name;
  }
}

/** Thrown out of the write binding so the page's `write()` / `close()` promise
 *  rejects: a write that was dropped must never read as a success. */
class ShedWriteError extends Error {
  constructor() {
    super(
      "browxai: file write dropped, the page sent chunks faster than the binding call budget allows",
    );
    this.name = "NotAllowedError";
  }
}

/** Thrown out of the write binding for a `write` or `truncate` on a writable
 *  that a later `createWritable()` on the same handle replaced. */
class ReplacedWritableError extends Error {
  constructor() {
    super("browxai: this writable was replaced by a later createWritable()");
    this.name = "TypeError";
  }
}

/** A handle the answering session does not hold. Without this the page would take
 *  the write as done. */
class UnknownHandleError extends Error {
  constructor() {
    super("browxai: no open file for this handle");
    this.name = "UnknownHandleError";
  }
}

/** A new `createWritable()`: the next write starts the file over, or appends
 *  when the page asked to keep the existing data. The handle's byte total and
 *  its shed state carry over. */
function openWritable(target: WritableTarget, writer: number, keep: boolean): void {
  target.writer = writer;
  target.closed = false;
  target.truncated = keep && target.path !== null && existsSync(target.path);
  target.fileBytes = target.truncated ? statSync(target.path!).size : 0;
}

/** Server-side wire-up. Installs:
 *   - `__browx_fs_picker_check` exposeBinding: synchronous-from-page consult
 *     that records the request, dequeues an agent-staged response when the
 *     policy is `allow` (or routes ask-human via `askHandler`), and returns
 *     `{decision, files?}`. Files carry a `handleId` the page-side stub
 *     uses to route subsequent `createWritable()` ops back to the right
 *     target.
 *   - `__browx_fs_picker_write` exposeBinding: target of every
 *     `createWritable()`-driven write. Writes append-mode to the
 *     workspace-rooted path the agent supplied. `close` / `abort` clean
 *     up the per-handle target.
 *   - The page-side init script (see `fs-picker-page-script`), re-injected
 *     by Playwright on every new document.
 *
 * A frame whose origin differs from its tab's is denied, as the native pickers
 * deny it. An `about:` frame counts as its parent, also when it is sandboxed.
 *
 * Idempotent on the same context. Errors during install are logged and
 * swallowed — the page-side stub falls back to safe-by-default deny when
 * the binding is missing, so the page still doesn't deadlock.
 */
export async function attachFsPickerPolicy(
  context: BrowserContext,
  state: FsPickerPolicyState,
  workspaceRoot: string,
  askHandler: FsPickerAskHandler,
  // The shared guard in production. A test passes its own to drive the clock.
  guard: BindingGuard = bindingGuard,
  // Masks a long suggestedName before it is cut for the record.
  secrets?: SecretRegistry | null,
  owner?: BindingOwner,
): Promise<void> {
  if (state.hasContext(context)) return;
  state.markContext(context);

  // Per-context handle map. Each `allow`-mode response mints a fresh
  // handle id; the page stub round-trips it on every write op so we
  // route writes to the right target file.
  const handles = new Map<string, WritableTarget>();
  let handleCounter = 0;
  // A page can call the write binding directly, so an id must not be guessable.
  const nextHandleId = (): string => `h${++handleCounter}-${randomBytes(12).toString("hex")}`;

  try {
    // Over budget a call answers deny, or never settles; it never hands out a handle.
    await installSharedBinding(
      owner,
      context,
      "__browx_fs_picker_check",
      guard.wrap(
        "fs_picker_check",
        "decision",
        async (source, payload: string) => {
          try {
            const o = JSON.parse(payload) as { api?: unknown; suggestedName?: unknown };
            const api = o.api as FsPickerApi;
            if (!SUPPORTED_FS_PICKER_APIS.includes(api)) {
              // Unknown API — safe-by-default deny.
              return JSON.stringify({ decision: "deny" });
            }
            const suggestedName = capRecordText(o.suggestedName, textCutFor(secrets));
            const mode = state.modeFor(api);
            const ts = Date.now();
            const baseRec: Omit<FsPickerRecord, "handledAs"> = {
              api,
              ts,
              ...(suggestedName ? { suggestedName } : {}),
            };
            if (isCrossOriginCaller(source)) {
              state.record({ ...baseRec, handledAs: mode === "raise" ? "raised" : "refused" });
              return JSON.stringify({ decision: "deny" });
            }
            switch (mode) {
              case "allow": {
                const files = state.dequeueResponse(api) ?? [];
                const prepared = prepareAllowResponse(
                  api,
                  files,
                  workspaceRoot,
                  handles,
                  nextHandleId,
                );
                state.record({ ...baseRec, handledAs: "allowed" });
                return JSON.stringify({ decision: "allow", files: prepared });
              }
              case "deny": {
                state.record({ ...baseRec, handledAs: "denied" });
                return JSON.stringify({ decision: "deny" });
              }
              case "ask-human": {
                const askResult = await askHandler(api, suggestedName).catch(() => null);
                state.record({ ...baseRec, handledAs: "asked-human" });
                if (!askResult) return JSON.stringify({ decision: "deny" });
                const prepared = prepareAllowResponse(
                  api,
                  askResult,
                  workspaceRoot,
                  handles,
                  nextHandleId,
                );
                return JSON.stringify({ decision: "allow", files: prepared });
              }
              case "raise":
              default: {
                state.record({ ...baseRec, handledAs: "raised" });
                return JSON.stringify({ decision: "deny" });
              }
            }
          } catch (err) {
            log.warn("session.fs-picker: check handler error", {
              error: err instanceof Error ? err.message : String(err),
            });
            return JSON.stringify({ decision: "deny" });
          }
        },
        {
          denyResult: () => JSON.stringify({ decision: "deny" }),
          // A refused call is recorded, so it shows in `fsPickerRequests` and a
          // `raise` policy still fails the action. It answers deny.
          onRefused: (payload, refusal) => {
            const api = peekPayloadToken(payload, "api", SUPPORTED_FS_PICKER_APIS);
            const mode = api ? state.modeFor(api) : state.current().mode;
            state.record({
              api: api ?? "unknown",
              ts: Date.now(),
              handledAs: mode === "raise" ? "raised" : "refused",
              refusal,
            });
            return JSON.stringify({ decision: "deny" });
          },
        },
      ),
      () => JSON.stringify({ decision: "deny" }),
    );

    // A write over budget never settles (its normal reply means "written", so
    // there is no safe answer to send). The handle is closed so that a later
    // chunk cannot land after the gap and leave a file with a hole in it.
    await installSharedBinding(
      owner,
      context,
      "__browx_fs_picker_write",
      guard.wrap(
        "fs_picker_write",
        "write",
        (_source, payload: string) => {
          try {
            const o = JSON.parse(payload) as {
              handleId?: string;
              op?: string;
              data?: string | null;
              writer?: number;
            };
            const id = o.handleId;
            const op = o.op;
            if (!id || !op) return undefined;
            const target = handles.get(id);
            const ends = op === "close" || op === "abort";
            if (!target) {
              // On a shared context the handle can be a closed session's.
              if (owner && !ends) throw new UnknownHandleError();
              return undefined;
            }
            if (target.shed && !ends) throw new ShedWriteError();
            const writer = o.writer ?? 0;
            if (op === "open") {
              openWritable(target, writer, o.data === "keep");
              return undefined;
            }
            if (writer !== (target.writer ?? 0)) {
              if (ends || op === "seek") return undefined;
              throw new ReplacedWritableError();
            }
            if (target.closed && !ends) return undefined;
            if (target.path === null) {
              // Open-picker read-side; the page is writing back to a virtual
              // handle. Drop on the floor with a one-time warning so the page
              // doesn't see an error mid-flight.
              if (op === "write") {
                log.warn(
                  "session.fs-picker: write to a read-only virtual handle dropped. Open-picker responses carry no writable destination, so use showSaveFilePicker for writes.",
                );
              }
              if (op === "close" || op === "abort") target.closed = true;
              return undefined;
            }
            // `target.path` was validated against `workspace.root` (workspace-
            // rooted; workspace-escape rejected at fs_picker_respond time via
            // `resolveWorkspaceFsPath(workspaceRoot, …)` — see prepareAllow-
            // Response). Every mutation below routes through this validated
            // path, never cwd.
            const path = target.path;
            switch (op) {
              case "write": {
                const size = chunkByteLength(o.data);
                if (
                  target.bytesWritten + size > MAX_FS_PICKER_FILE_BYTES ||
                  (target.truncated ? target.fileBytes : 0) + size > MAX_FS_PICKER_FILE_BYTES
                ) {
                  throw new FsPickerWriteRefused(
                    `file write refused, a save-picker file is capped at ${MAX_FS_PICKER_FILE_BYTES} bytes`,
                    "QuotaExceededError",
                  );
                }
                const bytes = decodeChunk(o.data);
                // workspace-rooted write — `path` came from workspace.root.
                if (!target.truncated) {
                  const dir = dirname(path);
                  ensurePrivateParent(dir);
                  writePrivateFile(path, bytes);
                  target.truncated = true;
                } else {
                  // workspace-rooted append — `path` came from workspace.root.
                  tightenMode(path, PRIVATE_FILE_MODE);
                  appendFileSync(path, bytes, { mode: PRIVATE_FILE_MODE });
                  tightenMode(path, PRIVATE_FILE_MODE);
                }
                target.bytesWritten += bytes.length;
                target.fileBytes = (target.truncated ? target.fileBytes : 0) + bytes.length;
                return undefined;
              }
              case "truncate": {
                const size = parseTruncateSize(o.data);
                // workspace-rooted write — `path` came from workspace.root.
                // ftruncate sets the length on disk, so a large size never
                // becomes a zero-filled buffer in the daemon. The first op on a
                // handle starts the file empty, as a first `write` does.
                const dir = dirname(path);
                ensurePrivateParent(dir);
                const fd = openSync(
                  path,
                  target.truncated && existsSync(path) ? "r+" : "w",
                  PRIVATE_FILE_MODE,
                );
                try {
                  ftruncateSync(fd, size);
                } finally {
                  closeSync(fd);
                }
                tightenMode(path, PRIVATE_FILE_MODE);
                target.truncated = true;
                target.fileBytes = size;
                return undefined;
              }
              case "seek": {
                // No-op in MVP: Node fs has no native seek-and-overwrite for
                // append-mode; would need fd APIs. Most save-picker flows do
                // a single write+close sequence, so seek is rare.
                return undefined;
              }
              case "close": {
                target.closed = true;
                // If the page never wrote anything, ensure an empty file
                // exists so callers see a deterministic artefact.
                // workspace-rooted write — `path` came from workspace.root.
                if (!target.truncated) {
                  const dir = dirname(path);
                  ensurePrivateParent(dir);
                  writePrivateFile(path, Buffer.alloc(0));
                  target.truncated = true;
                }
                // The file is finalised with what arrived, and the page is told
                // it is incomplete.
                if (target.shed) throw new ShedWriteError();
                return undefined;
              }
              case "abort": {
                target.closed = true;
                return undefined;
              }
              default:
                return undefined;
            }
          } catch (err) {
            if (
              err instanceof ShedWriteError ||
              err instanceof FsPickerWriteRefused ||
              err instanceof ReplacedWritableError ||
              err instanceof UnknownHandleError
            ) {
              throw err;
            }
            log.warn("session.fs-picker: write handler error", {
              error: err instanceof Error ? err.message : String(err),
            });
            return undefined;
          }
        },
        {
          onShed: (payload) => {
            const id = /"handleId":"([^"]{1,64})"/.exec(payload.slice(0, 200))?.[1];
            const target = id ? handles.get(id) : undefined;
            if (!target || target.shed) return;
            target.shed = true;
            // Once per handle, on top of the coalesced counter: this one names
            // a file that is now incomplete.
            log.warn(
              "session.fs-picker: file write dropped over the binding call budget; the file is truncated and later writes to this handle reject",
              { handleId: id, api: target.api, bytesWritten: target.bytesWritten },
            );
          },
        },
      ),
      () => {
        throw new Error("browxai: the session that opened this file has closed");
      },
    );
  } catch (err) {
    log.warn("session.fs-picker: exposeBinding install failed; page-side stub falls back to deny", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  try {
    await contextBindingBudget.installInitScript(
      context,
      "fs-picker:page-script",
      FS_PICKER_PAGE_SCRIPT,
    );
    for (const page of context.pages()) {
      await boundPageCall(page.evaluate(FS_PICKER_PAGE_SCRIPT), "fs-picker-page-inject", () => {
        log.warn("session.fs-picker: timed out injecting init script into existing page; skipping");
      });
    }
  } catch (err) {
    log.warn("session.fs-picker: addInitScript failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/** Build the page-side response shape for an `allow` / `ask-human` decision.
 *  Each file gets a fresh handleId; save-picker `path` entries register a
 *  write target so subsequent `createWritable()` writes land in the
 *  workspace. Workspace-escape on `path` is rejected here (the agent's
 *  response is the only place a path enters the system; `fs_picker_respond`
 *  is the validation gate). */
function prepareAllowResponse(
  api: FsPickerApi,
  files: FsPickerFile[],
  workspaceRoot: string,
  handles: Map<string, WritableTarget>,
  nextId: () => string,
): Array<{ handleId: string; name: string; mimeType: string; contents?: string }> {
  // Directory picker: agent supplies (at most) one entry; we honour the
  // basename of `path` as `.name` if supplied.
  if (api === "showDirectoryPicker") {
    const entry = files[0];
    const handleId = nextId();
    const path =
      entry?.path !== undefined ? resolveWorkspaceFsPath(workspaceRoot, entry.path) : null;
    const name = path ? basename(path) : (entry?.name ?? "browxai-virtual");
    rememberHandle(handles, handleId, {
      api,
      path: null, // directory handle: writes go to per-file children, not the dir itself
      truncated: false,
      closed: false,
      bytesWritten: 0,
      fileBytes: 0,
    });
    return [{ handleId, name, mimeType: "" }];
  }

  // showSaveFilePicker is single-file; showOpenFilePicker is multi.
  const slice = api === "showSaveFilePicker" ? files.slice(0, 1) : files;
  // Empty-list edge: still hand back ONE virtual file so the page's
  // promise resolves with a usable shape instead of an empty array
  // (the spec says showSaveFilePicker returns a single handle; an empty
  // result would force a downstream NPE on most page code).
  const effective = slice.length > 0 ? slice : [{ name: "browxai-virtual" }];
  return effective.map((f) => {
    const handleId = nextId();
    let path: string | null = null;
    let name = f.name ?? "browxai-virtual";
    if (f.path !== undefined) {
      path = resolveWorkspaceFsPath(workspaceRoot, f.path);
      name = basename(path);
    }
    const target: WritableTarget = {
      api,
      path: api === "showSaveFilePicker" ? path : null,
      truncated: false,
      closed: false,
      bytesWritten: 0,
      fileBytes: 0,
    };
    rememberHandle(handles, handleId, target);
    const out: { handleId: string; name: string; mimeType: string; contents?: string } = {
      handleId,
      name,
      mimeType: f.mimeType ?? "application/octet-stream",
    };
    if (f.contents !== undefined) out.contents = f.contents;
    return out;
  });
}

/** The page-side stub sends the truncate size as a string. Anything that is not
 *  a whole number of bytes from 0 to `MAX_FS_PICKER_FILE_BYTES` is refused:
 *  negative, fractional, NaN, Infinity and values past the safe-integer range
 *  included. A missing size means 0, as the page stub sends for `truncate()`. */
function parseTruncateSize(raw: string | null | undefined): number {
  const size = raw === null || raw === undefined || raw === "" ? 0 : Number(raw);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new FsPickerWriteRefused(
      `truncate refused, size must be a whole number of bytes from 0 to ${MAX_FS_PICKER_FILE_BYTES}`,
      "TypeError",
    );
  }
  if (size > MAX_FS_PICKER_FILE_BYTES) {
    throw new FsPickerWriteRefused(
      `truncate refused, a save-picker file is capped at ${MAX_FS_PICKER_FILE_BYTES} bytes`,
      "QuotaExceededError",
    );
  }
  return size;
}

/** The byte length a write payload decodes to, measured without decoding it. */
function chunkByteLength(raw: string | null | undefined): number {
  if (raw === null || raw === undefined) return 0;
  if (raw.startsWith("b64:")) return Buffer.byteLength(raw.slice("b64:".length), "base64");
  return Buffer.byteLength(raw, "utf8");
}

/** Decode a page-side write payload. Either `"b64:<base64>"` for binary
 *  data or a literal string for text writes. Returns a Buffer. */
function decodeChunk(raw: string | null | undefined): Buffer {
  if (raw === null || raw === undefined) return Buffer.alloc(0);
  if (raw.startsWith("b64:")) return Buffer.from(raw.slice("b64:".length), "base64");
  return Buffer.from(raw, "utf8");
}
