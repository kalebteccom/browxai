// HAR (HTTP Archive) record/replay primitives. Full-session reproducibility:
// capture every request the page made into a HAR file, then later replay a
// session with `open_session({hars:[file]})` so navigation/XHR/fetch are served
// from the archive instead of hitting the network.
//
// Recording strategy. Playwright's `context.tracing.startHar` /
// `stopHar` pair records one HAR per context and writes the file when the
// recording stops (or the context closes):
//
//   - `start_har({path?})` and `open_session({har})` both start one, with no
//     bodies unless `content` asks for them (`embed` / `attach`, which need the
//     `network-body` capability).
//   - `stop_har()` stops it: the file is written and scrubbed right then
//     (`har-scrub.ts`: Cookie, Set-Cookie and Authorization values dropped,
//     registered secrets masked), and the recorder's memory is freed.
//   - A recording still running at `close_session` is written and scrubbed
//     then.
//   - Playwright's stop waits for the page (its title, its last responses), with
//     no timeout, so a page stuck in a loop would hold it forever. Each wait
//     here has a deadline. Closing the browser releases those waits, and only
//     then does Playwright write the raw file, so teardown waits again after
//     the close and scrubs what was written.
//   - The recorder holds every entry in daemon memory while it runs, and the
//     page decides how much it loads, so a budget (`har-budget.ts`) stops the
//     recording at `HAR_RECORD_MAX_ENTRIES` requests or the byte limit, with a
//     warning on the next `stop_har` or `close_session` result.
//
// Replay strategy. `open_session({hars: ["file.har", ...]})` calls
// `context.routeFromHAR(file, {notFound:"fallback"})` on each path immediately
// after context creation. Without `eval`, a guard route then keeps the archive
// to data and static requests, as `route` is kept (`fulfil-policy.ts`). Files
// that escape the workspace are rejected (the `resolveWorkspacePath` helper); a
// missing file is a hard error (no silent fallback to network on a typo).
//
// Per-session state lives in `SessionEntry.har`; the registry's HAR field is
// initialised at session creation and consulted by `start_har`/`stop_har`.

import { existsSync, mkdirSync, statSync, readFileSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import type { BrowserContext, Route } from "playwright-core";
import { answerRoute } from "./routes.js";
import { isDataResourceType, type FulfilScope } from "./fulfil-policy.js";
import { trackHarRecording, untrackHarRecording } from "./har-active.js";
import { HarRecordingBudget, watchHarBudget, type HarBudgetExceeded } from "./har-budget.js";
import { PRIVATE_FILE_MODE, tightenMode, writePrivateFile } from "../util/private-write.js";
import {
  HAR_RECORD_MAX_ENTRIES,
  HAR_RECORD_MAX_ENTRY_BYTES,
  HAR_RECORD_MAX_MB_ENV,
  captureLimitsFrom,
  mib,
} from "../util/capture-limits.js";
import { DeadlineError, withDeadline } from "../util/deadline.js";
import { log } from "../util/logging.js";
import { resolveWorkspaceReadPath, resolveWorkspaceWritePath } from "../session/storage.js";

/** Maximum size (in bytes) at which a finalized HAR is returned inline rather
 *  than only by path. Mirrors the same cap used by `network_body` / storage
 *  dumps — agents that hit it should rely on the path field instead. */
export const HAR_INLINE_CAP_BYTES = 256 * 1024;

/** How long a stop waits for the page before its caller goes on. */
export const HAR_STOP_DEADLINE_MS = 5_000;
/** How long teardown waits, once the browser is closed, for a stop that passed
 *  `HAR_STOP_DEADLINE_MS` to write its file. */
export const HAR_WRITE_DEADLINE_MS = 10_000;

/** Bodies are left out of a recording unless the caller asks for them. */
export const HAR_DEFAULT_CONTENT = "omit" as const;

/** True when a content policy writes response bodies to disk, which needs the
 *  `network-body` capability. */
export function harWritesBodies(content: "embed" | "attach" | "omit" | undefined): boolean {
  return (content ?? HAR_DEFAULT_CONTENT) !== "omit";
}

/** Per-session HAR recorder state. One per `SessionEntry`. */
export interface HarRecorderState {
  /** True between a successful `start_har` (or `open_session({har})`) and the
   *  next `stop_har` / session close. */
  active: boolean;
  /** Workspace-absolute path the HAR is being written to. Reserved at start. */
  path?: string;
  /** Every path this session recorded to, oldest first. A second `start_har`
   *  adds to the list, and the close-time scrub walks all of it. */
  paths: string[];
  /** epoch ms the recorder was started. */
  startedAt?: number;
  /** Capture mode (full vs minimal). Same semantics as Playwright. */
  mode?: "full" | "minimal";
  /** Content policy — `omit` drops bodies (the default), `embed` inlines
   *  them, `attach` splits them into sidecar files. */
  content?: "embed" | "attach" | "omit";
  /** True while the recording `open_session({har})` started runs. `start_har`
   *  refuses to replace it; `stop_har` stops it like any other. */
  nativeRecord?: boolean;
  /** Scrubs a written file, or deletes it when it cannot be scrubbed, and
   *  says whether the file was there to handle. Set by the session factory,
   *  which knows the capabilities and secrets. */
  finalize?: (path: string) => HarFinalizeOutcome;
  /** The context the running recording belongs to, so teardown can stop it
   *  before the context closes. */
  context?: BrowserContext;
  /** Stops the budget watch of the running recording. */
  unwatch?: () => void;
  /** In-flight stop, so a budget stop and `stop_har` never stop twice. Set
   *  until Playwright's own stop settles, past any deadline of its callers. */
  stopping?: Promise<void>;
  /** Warnings for the agent, drained by `stop_har` and `close_session`. */
  warnings: string[];
  /** Stops the agent did not ask for (the budget, a relaunch), not yet shown on
   *  an `ActionResult`. */
  notices: string[];
}

/** What a finalize step did with one path. `done` is false when the file was
 *  not there yet, so the path stays queued for the close-time pass. */
export interface HarFinalizeOutcome {
  warning: string | null;
  done: boolean;
}

export function newHarRecorderState(): HarRecorderState {
  return { active: false, paths: [], warnings: [], notices: [] };
}

/** The warning for a recording the budget stopped. */
export function harBudgetWarning(path: string, why: HarBudgetExceeded): string {
  const limit =
    why.reason === "entries"
      ? `${why.limits.maxEntries} requests`
      : why.reason === "entry"
        ? `${mib(why.limits.maxEntryBytes)} single-response`
        : `${mib(why.limits.maxBytes)} (${HAR_RECORD_MAX_MB_ENV})`;
  return `HAR recording to "${path}" was stopped at the ${limit} limit, after ${why.entries} requests and about ${mib(why.bytes)}. The file holds what was recorded until then. Call start_har again to record more.`;
}

/** The warning for a recording whose stop waits for a page that does not
 *  respond. */
export function harStopPendingWarning(path: string): string {
  return `HAR recording to "${path}" has not stopped yet, because the page is not responding. The file is written and scrubbed once the page responds or the session closes. Call close_session to end it now.`;
}

/** What may be on disk unscrubbed for a recording to `path`. */
function unscrubbedFiles(state: HarRecorderState): string {
  return state.content === "attach" ? "it and the body files next to it" : "it";
}

/** The warning for a file Playwright had not finished when teardown gave up
 *  waiting. */
function harUnwrittenWarning(path: string, state: HarRecorderState): string {
  return `HAR "${path}" was still not written ${HAR_WRITE_DEADLINE_MS / 1000} seconds after its browser closed, so it is not scrubbed. If the write finishes while the server runs, the file is scrubbed then. Until that happens ${unscrubbedFiles(state)} may hold cookies, authorization headers and secrets in clear: check or delete the files.`;
}

/** Start Playwright's recorder writing to `path`, whose file is made owner-only
 *  and empty first. When the recorder does not start, a file that was already
 *  at `path` keeps its contents and one created here is removed. */
async function openRecorder(
  context: BrowserContext,
  path: string,
  options: Parameters<BrowserContext["tracing"]["startHar"]>[1],
): Promise<void> {
  const existed = existsSync(path);
  // Playwright writes the HAR into an existing file without changing its mode,
  // so the file is created owner-only first. `path` came from resolveHarPath,
  // under BROWX_WORKSPACE.
  if (existed) tightenMode(path, PRIVATE_FILE_MODE);
  else writePrivateFile(path, "");
  try {
    await context.tracing.startHar(path, options);
  } catch (err) {
    if (!existed) {
      try {
        unlinkSync(path);
      } catch {
        /* already gone */
      }
    }
    throw err;
  }
  // Playwright writes the file when the recording stops, so an old recording
  // is emptied only now that there is a new one.
  if (!existed) return;
  try {
    writePrivateFile(path, "");
  } catch {
    // The recorder runs, so it has to be tracked. A file that cannot be
    // written fails the stop, which reports it.
  }
}

/** Start Playwright's HAR recorder on `context` and the budget watch. `state`
 *  describes the new recording only once the recorder runs, so a failed start
 *  leaves no path for the close-time scrub to handle. */
async function beginRecording(
  context: BrowserContext,
  state: HarRecorderState,
  cfg: {
    path: string;
    mode: "full" | "minimal";
    content: "embed" | "attach" | "omit";
    urlFilter?: string | RegExp;
  },
  nativeRecord: boolean,
): Promise<void> {
  const { path } = cfg;
  // WebSocket frames have no budget and land in memory (`embed`) or in a
  // sidecar that grows while the socket is open. Playwright reads this
  // variable when a recorder is created; no browxai tool records frames.
  process.env.PLAYWRIGHT_HAR_NO_WEBSOCKET_FRAMES = "1";
  // Tracked for as long as the path is in `state.paths`, and from before the
  // recorder starts, since it writes sidecar files from its first response.
  const queued = state.paths.includes(path);
  if (!queued) trackHarRecording(path);
  try {
    await openRecorder(context, path, {
      mode: cfg.mode,
      content: cfg.content,
      ...(cfg.urlFilter !== undefined ? { urlFilter: cfg.urlFilter } : {}),
    });
  } catch (err) {
    if (!queued) untrackHarRecording(path);
    throw err;
  }
  state.context = context;
  state.path = path;
  if (!queued) state.paths.push(path);
  state.mode = cfg.mode;
  state.content = cfg.content;
  state.startedAt = Date.now();
  state.nativeRecord = nativeRecord;
  state.active = true;
  const limits = {
    maxEntries: HAR_RECORD_MAX_ENTRIES,
    maxBytes: captureLimitsFrom().harRecordBytes,
    maxEntryBytes: HAR_RECORD_MAX_ENTRY_BYTES,
  };
  const budget = new HarRecordingBudget(limits, (why) => {
    const warning = harBudgetWarning(path, why);
    state.warnings.push(warning);
    state.notices.push(warning);
    void stopHar(context, state).catch(() => undefined);
  });
  state.unwatch = watchHarBudget(context, budget, cfg.content);
}

/** Start the recording `open_session({har})` asked for, right after the
 *  context opens. Marked `nativeRecord` so `start_har` refuses to replace it. */
export async function startSessionHar(
  context: BrowserContext,
  state: HarRecorderState,
  rec: {
    path: string;
    mode: "full" | "minimal";
    content: "embed" | "attach" | "omit";
    urlFilter?: string | RegExp;
  },
): Promise<void> {
  await beginRecording(context, state, rec, true);
}

/** Configuration accepted by `start_har` AND `open_session({har})`. */
export interface HarStartConfig {
  /** Workspace-rooted path. Optional — defaults to
   *  `<workspace>/har/<session-id>-<ISO>.har` when omitted. Path traversal
   *  outside the workspace is rejected (mirrors the storage-state contract). */
  path?: string;
  mode?: "full" | "minimal";
  content?: "embed" | "attach" | "omit";
  /** Optional URL filter (glob or regex) — only matching requests are stored. */
  urlFilter?: string;
}

/** Default HAR filename for an auto-named recording. ISO timestamp with
 *  `:` / `.` mapped to `-` so the name is filesystem-safe on every platform. */
export function defaultHarFilename(sessionId: string, now: Date = new Date()): string {
  const iso = now.toISOString().replace(/[:.]/g, "-");
  const safeId = sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
  return `${safeId}-${iso}.har`;
}

/** Resolve an explicit user-supplied path (workspace-escape rejected) OR
 *  build the default `<workspace>/har/<auto>.har` path. Creates the parent
 *  dir on demand — still under the workspace root by construction. */
export function resolveHarPath(
  workspaceRoot: string,
  sessionId: string,
  userPath: string | undefined,
  tool: string,
): string {
  if (userPath && userPath.toLowerCase().endsWith(".zip")) {
    throw new Error(
      `${tool}: a .zip HAR path is not supported, because the archive cannot be scrubbed on close. Use a .har path.`,
    );
  }
  const resolved = userPath
    ? resolveWorkspaceWritePath(workspaceRoot, userPath, tool)
    : resolveWorkspaceWritePath(workspaceRoot, `har/${defaultHarFilename(sessionId)}`, tool);
  // `resolved` is workspace-rooted by construction (resolveWorkspacePath rejects
  // any escape from `workspaceRoot`); so `dirname(resolved)` is workspace-rooted
  // too — the mkdirSync below never touches cwd. BROWX_WORKSPACE-derived.
  const parent = dirname(resolved);
  if (parent && parent !== resolved && !existsSync(parent)) {
    mkdirSync(parent, { recursive: true });
  }
  return resolved;
}

/** Validate replay HAR file paths supplied to `open_session({hars})`. Each
 *  must resolve under `$BROWX_WORKSPACE` and the file must exist (a typo
 *  silently falling back to live network would defeat the point). */
export function resolveHarReplayPaths(
  workspaceRoot: string,
  hars: readonly string[],
  tool: string,
): string[] {
  const out: string[] = [];
  for (const h of hars) {
    if (typeof h !== "string" || !h) {
      throw new Error(`${tool}: \`hars\` entries must be non-empty workspace-rooted strings`);
    }
    const resolved = resolveWorkspaceReadPath(workspaceRoot, h, tool);
    if (!existsSync(resolved)) {
      throw new Error(`${tool}: HAR replay file not found at "${resolved}"`);
    }
    out.push(resolved);
  }
  return out;
}

/** Begin HAR recording on a live context. Re-calling `start_har` on an
 *  active recorder stops it first (its file is written and scrubbed) and
 *  starts the new one. */
export async function startHar(
  context: BrowserContext,
  state: HarRecorderState,
  workspaceRoot: string,
  sessionId: string,
  cfg: HarStartConfig = {},
): Promise<{
  path: string;
  mode: "full" | "minimal";
  content: "embed" | "attach" | "omit";
  replacedPrior: boolean;
}> {
  if (state.nativeRecord && state.active) {
    throw new Error(
      "start_har: HAR recording was already wired at session creation via " +
        "`open_session({har})`. Call `stop_har` first to write that file, then start a new one.",
    );
  }
  const path = resolveHarPath(workspaceRoot, sessionId, cfg.path, "start_har");
  const replacedPrior = state.active;
  if (replacedPrior) await stopHar(context, state);
  if (state.stopping) throw new Error(`start_har: ${harStopPendingWarning(state.path ?? "")}`);
  const mode = cfg.mode ?? "full";
  const content = cfg.content ?? HAR_DEFAULT_CONTENT;
  await beginRecording(
    context,
    state,
    {
      path,
      mode,
      content,
      ...(cfg.urlFilter !== undefined ? { urlFilter: cfg.urlFilter } : {}),
    },
    false,
  );
  return { path, mode, content, replacedPrior };
}

/** Scrub the file at `path`, and take it off the list when that is done. A file
 *  that was not written yet stays queued. */
function finalizeStopped(state: HarRecorderState, path: string): void {
  if (!state.finalize) return;
  const outcome = state.finalize(path);
  if (outcome.warning) state.warnings.push(outcome.warning);
  if (outcome.done && state.paths.includes(path)) {
    state.paths = state.paths.filter((p) => p !== path);
    untrackHarRecording(path);
  }
}

/** Playwright's stop and the scrub of what it wrote, with no deadline. */
async function runStop(context: BrowserContext, state: HarRecorderState): Promise<void> {
  const path = state.path;
  state.unwatch?.();
  state.unwatch = undefined;
  try {
    await context.tracing.stopHar();
  } catch (err) {
    // The HAR names its body files only once it is whole, so the scrub cannot
    // find the ones this recording wrote.
    if (state.content === "attach")
      state.warnings.push(
        `HAR recording to "${path}" could not be stopped cleanly. Body files it wrote next to that path may be unmasked: check or delete them.`,
      );
    throw err;
  } finally {
    state.active = false;
    state.nativeRecord = false;
  }
  if (path) finalizeStopped(state, path);
}

/** Wait up to `ms` for `stop`. False when it is still running then; a stop
 *  that failed throws its error. */
async function settles(stop: Promise<void>, ms: number): Promise<boolean> {
  try {
    await withDeadline(stop, ms, "har-stop");
    return true;
  } catch (err) {
    if (err instanceof DeadlineError) return false;
    throw err;
  }
}

/** What `stopHar` found. `pending` is set when the stop was still running at
 *  the deadline: the file at `path` is then empty, partial or raw, and must not
 *  be read. */
export interface HarStopResult {
  wasActive: boolean;
  path?: string;
  finalized: boolean;
  nativeRecord: boolean;
  pending?: true;
}

/** Stop HAR recording on a live context: Playwright writes the file, it is
 *  scrubbed through `state.finalize`, and the recorder's memory is freed.
 *  No-op + `{wasActive:false}` when no recorder is active. Waits at most
 *  `deadlineMs`. A stop still running then carries on, and scrubs its file when
 *  it ends. */
export async function stopHar(
  context: BrowserContext,
  state: HarRecorderState,
  deadlineMs: number = HAR_STOP_DEADLINE_MS,
): Promise<HarStopResult> {
  const wasActive = state.active && !state.stopping;
  if (!wasActive && !state.stopping) {
    return { wasActive: false, finalized: false, nativeRecord: false };
  }
  const nativeRecord = wasActive && !!state.nativeRecord;
  // Kept on the state after the stop, so callers can still find the file.
  const path = state.path;
  let stop = state.stopping;
  if (!stop) {
    const started = runStop(context, state);
    const clear = (): void => {
      state.stopping = undefined;
    };
    state.stopping = started;
    void started.then(clear, clear);
    stop = started;
  }
  const finalized = await settles(stop, deadlineMs);
  return {
    wasActive,
    path,
    finalized,
    nativeRecord,
    ...(finalized ? {} : { pending: true as const }),
  };
}

/** Teardown, before the context closes: stop the budget watch, wait for a
 *  stop already in flight, then stop a running recording so its file is
 *  written and scrubbed here. Closing the context with a recorder still
 *  registered lets Playwright write the raw file after the scrub has run.
 *  Returns by `HAR_STOP_DEADLINE_MS`, with `state.stopping` set when the page
 *  held the stop. */
export async function closeHarRecording(state: HarRecorderState): Promise<void> {
  state.unwatch?.();
  state.unwatch = undefined;
  if (state.stopping) await settles(state.stopping, HAR_STOP_DEADLINE_MS).catch(() => undefined);
  else if (state.active && state.context)
    await stopHar(state.context, state).catch(() => undefined);
}

/** Teardown, after the context closed: scrub every file still queued (a stop
 *  that failed, or a file that was not written in time), deleting what cannot
 *  be scrubbed. A file whose stop still runs is left to `scrubWhenWritten`.
 *  Returns the warnings it added to `state.warnings`. */
export function finalizePendingHars(state: HarRecorderState): string[] {
  state.unwatch?.();
  state.unwatch = undefined;
  const unwritten = state.stopping ? state.path : undefined;
  const added: string[] = [];
  for (const path of state.paths) {
    if (path === unwritten) continue;
    const warning = state.finalize
      ? state.finalize(path).warning
      : `HAR "${path}" was not scrubbed: the session had no scrub step. Delete it.`;
    if (warning) added.push(warning);
    untrackHarRecording(path);
  }
  state.paths = state.paths.filter((p) => p === unwritten);
  state.warnings.push(...added);
  return added;
}

/** Teardown gave up on `stop`: warn now, and scrub the file if it is written
 *  after all. Nobody may read the session's warnings by then, so the late ones
 *  go to the server log too. */
function scrubWhenWritten(state: HarRecorderState, stop: Promise<void>): void {
  state.warnings.push(harUnwrittenWarning(state.path ?? "", state));
  const known = new Set(state.warnings);
  const finish = (): void => {
    finalizePendingHars(state);
    for (const w of state.warnings) if (!known.has(w)) log.warn(`late HAR write: ${w}`);
  };
  void stop.then(finish, finish);
}

/** Close a session's browser with nothing left unscrubbed: stop a running
 *  recording first, then `close`, then scrub what is still queued. When the
 *  page held the stop, the close releases it and Playwright writes the raw file
 *  only then, so that write is waited for before the scrub. Every wait on the
 *  recorder has a deadline. Returns the warnings the teardown added. A `close`
 *  that throws is ignored. */
export async function closeWithHar(
  state: HarRecorderState,
  close: () => Promise<void>,
): Promise<string[]> {
  const known = new Set(state.warnings);
  await closeHarRecording(state);
  await close().catch(() => undefined);
  if (state.stopping) await settles(state.stopping, HAR_WRITE_DEADLINE_MS).catch(() => undefined);
  finalizePendingHars(state);
  if (state.stopping) scrubWhenWritten(state, state.stopping);
  return state.warnings.filter((w) => !known.has(w));
}

/** `closeWithHar` for a session that lives on in a new context. A recording
 *  belongs to the context it started on, so it ends here, and the agent is told
 *  on the next action and the next `stop_har` or `close_session`. */
export async function closeForRelaunch(
  state: HarRecorderState,
  close: () => Promise<void>,
): Promise<void> {
  const interrupted = state.active && !state.stopping ? state.path : undefined;
  await closeWithHar(state, close);
  state.context = undefined;
  if (interrupted === undefined) return;
  const warning = `HAR recording to "${interrupted}" was stopped because an extension change relaunched the browser. Call start_har again to record more.`;
  state.warnings.push(warning);
  state.notices.push(warning);
}

/** Take the notices not yet shown on an `ActionResult`. */
export function takeHarNotices(state: HarRecorderState): string[] {
  const out = state.notices;
  state.notices = [];
  return out;
}

/** Take the warnings collected for the agent, leaving none behind. */
export function drainHarWarnings(state: HarRecorderState): string[] {
  const out = state.warnings;
  state.warnings = [];
  return out;
}

/** Best-effort read of a finalized HAR. Used by callers that want the file
 *  inlined when small. Returns `undefined` when the file doesn't yet exist
 *  (HAR not finalized) or is over the inline cap. */
export function readHarIfSmall(
  path: string,
  capBytes: number = HAR_INLINE_CAP_BYTES,
): string | undefined {
  if (!existsSync(path)) return undefined;
  const st = statSync(path);
  if (st.size > capBytes) return undefined;
  return readFileSync(path, "utf8");
}

/** The route handler that keeps a replayed HAR to data and static requests.
 *  Registered after the HAR routes, so it runs first: a request whose resource
 *  type is outside `DATA_RESOURCE_TYPES` goes straight to the network, and
 *  every other request falls back into the HAR routes. Exported for the unit
 *  test. */
export async function harReplayGuard(route: Route): Promise<void> {
  return answerRoute(route, () =>
    isDataResourceType(route.request().resourceType()) ? route.fallback() : route.continue(),
  );
}

/** Apply replay HAR(s) to a live context. Each file is wired with
 *  `notFound:"fallback"` so a request that isn't in the archive falls through
 *  to the live network (the safer default; agents who want a hermetic replay
 *  can route the rest themselves).
 *
 *  A HAR answers with bodies the caller supplied, as `route` does, so it
 *  follows the same rule (`fulfil-policy.ts`): with `scope` `"data"` only data
 *  and static requests are served from the archive, and a page, iframe, script
 *  or worker request goes to the network. `"all"` (the server has `eval`)
 *  serves every match. */
export async function applyHarReplay(
  context: BrowserContext,
  files: readonly string[],
  scope: FulfilScope = "data",
): Promise<void> {
  for (const f of files) {
    await context.routeFromHAR(f, { notFound: "fallback" });
  }
  if (scope === "data" && files.length > 0) await context.route("**/*", harReplayGuard);
}
