import { withDeadline } from "../util/deadline.js";
import {
  startHar,
  stopHar,
  harWritesBodies,
  drainHarWarnings,
  harStopPendingWarning,
  HAR_INLINE_CAP_BYTES,
} from "../page/har.js";
import { DEFAULT_SESSION_ID } from "../session/registry.js";
import { resolveWorkspaceReadPath } from "../util/workspace.js";
import {
  executeGetVideo,
  executeStopVideo,
  readBoundedRegularFileNoFollow,
} from "./video-tool-helpers.js";
import { SESSION_ARG } from "./schemas.js";
import { fileWriteGate } from "./file-write-gate.js";
import { jsonResult } from "./json-result.js";
import type {
  RegisterHost,
  GateHost,
  SessionHost,
  ConfigHost,
  EnvelopeHost,
  StorageHost,
  ActionHost,
  ServerServicesHost,
} from "./host.js";
import { requirePlaywright } from "../engine/index.js";

const SCRUB_FAILURE_PHRASES = [
  "could not be scrubbed",
  "was not scrubbed",
  "left in place",
] as const;

/** Read a finalized, scrubbed HAR for inline return via single-fd `O_NOFOLLOW`.
 *  Appends a warning and returns `undefined` if validation or read fails. */
function readInlineHarSafely(
  workspaceRoot: string,
  r: { path?: string; pending?: true; finalized: boolean },
  warnings: string[],
): string | undefined {
  if (!r.path || r.pending || !r.finalized) return undefined;
  if (warnings.some((w) => SCRUB_FAILURE_PHRASES.some((p) => w.includes(p)))) return undefined;
  try {
    const safePath = resolveWorkspaceReadPath(workspaceRoot, r.path, "stop_har");
    const buf = readBoundedRegularFileNoFollow(safePath, HAR_INLINE_CAP_BYTES);
    return buf !== undefined ? buf.toString("utf8") : undefined;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    warnings.push(`HAR "${r.path}" could not be inlined safely: ${detail}`);
    return undefined;
  }
}

function stopHarHint(r: { pending?: true; wasActive: boolean }): string {
  if (r.pending) {
    return "The page is not responding, so the .har file is not written yet. Do not read it. Call `close_session` to end the recording, or `stop_har` again later.";
  }
  return r.wasActive
    ? "The .har file is written and scrubbed. To record again in this session, call `start_har`."
    : "No HAR recorder was active.";
}

/**
 * Per-session artifact KV + HAR record/replay + video recording tools:
 * artifact_save / artifact_get / artifact_list, start_har / stop_har, stop_video /
 * get_video. Split out of `storage-tools` by cohesive family (RFC 0004 P3 / D3
 * SRP); registered through the shared `ToolHost` seam in the same source order.
 */
export function registerStorageArtifactHarVideoTools(
  host: RegisterHost &
    GateHost &
    SessionHost &
    ConfigHost &
    EnvelopeHost &
    StorageHost &
    ActionHost &
    ServerServicesHost,
): void {
  const {
    z,
    register,
    gateCheck,
    entryFor,
    registry,
    okText,
    errText,
    workspace,
    cfgActionTimeout,
  } = host;

  // ---- per-session artifact KV ----------------------------------------------
  //
  // Session-scoped workspace primitives. First-class save/get/list of string
  // or binary payloads (the "build your own library over time" loop). Before
  // this, agents round-tripped scripts/files/blobs through `name_ref`/
  // `name_region` — both ref-typed and a poor fit for raw bytes.
  //
  // Capability split: `artifact_save` → `action` plus `file-io` (writes a file);
  // `artifact_get` / `artifact_list` → `read`. Workspace-rooted at
  // `$BROWX_WORKSPACE/.artifacts/<sessionId>/<name>`. Name restricted
  // (no separators / `..` / leading dots). Capacity-bounded (200 entries,
  // 50 MiB); oldest-write evicted. The on-disk dir is wiped on session
  // teardown — sessions that never wrote an artifact leave no trace.

  register(
    "artifact_save",
    {
      capability: "action",
      // Not held in an attached session: Writes a file in the workspace artifact store. Nothing in the browser changes.
      byobConfirm: false,
      description:
        'Save a text or binary artifact to the session\'s key-value store at `$BROWX_WORKSPACE/.artifacts/<sessionId>/<name>`. `name` is letters, digits and `._-` only (no separators, `..` or leading dot). `content` is text by default (`encoding:"utf8"`); pass `encoding:"base64"` for binary. Saving an existing name overwrites it. The store holds 200 entries or 50 MiB per session; past either cap the oldest-written entry is evicted. Artifacts are deleted on `close_session`. Read back with `artifact_get`, list with `artifact_list`. Returns `{ ok, name, size, mtime, path }`. Requires the `file-io` capability (off by default).',
      inputSchema: {
        name: z
          .string()
          .describe(
            "Artifact name. Letters/digits/`._-` only — no separators, no `..`, no leading dot.",
          ),
        content: z
          .string()
          .describe(
            'Content to store. Text by default; pass `encoding:"base64"` for binary payloads.',
          ),
        encoding: z
          .enum(["utf8", "base64"])
          .optional()
          .describe("How `content` is encoded. Default `utf8` (text). Use `base64` for binary."),
        ...SESSION_ARG,
      },
    },
    async ({ name, content, encoding, session }) => {
      const g = gateCheck("artifact_save");
      if (g) return g;
      const fg = fileWriteGate(gateCheck, "artifact_save", "the artifact as a file");
      if (fg) return fg;
      try {
        const e = await entryFor(session);
        const info = e.artifacts.save(name, content, encoding ?? "utf8");
        return okText({
          ok: true,
          name: info.name,
          size: info.size,
          mtime: info.mtime,
          path: e.artifacts.pathFor(name),
        });
      } catch (err) {
        return errText("artifact_save", err);
      }
    },
  );

  register(
    "artifact_get",
    {
      capability: "read",
      description:
        "Read back a session artifact saved with `artifact_save`. `encoding` is `utf8` (default, text) or `base64` (faithful for binary). An unknown name errors: check `artifact_list`. Returns `{ ok, name, content, size, mtime, encoding }`.",
      inputSchema: {
        name: z.string().describe("Artifact name (as passed to `artifact_save`)."),
        encoding: z
          .enum(["utf8", "base64"])
          .optional()
          .describe("Return encoding. Default `utf8`; use `base64` for binary payloads."),
        ...SESSION_ARG,
      },
    },
    async ({ name, encoding, session }) => {
      const g = gateCheck("artifact_get");
      if (g) return g;
      try {
        const e = await entryFor(session);
        const r = e.artifacts.get(name, encoding ?? "utf8");
        return okText({
          ok: true,
          name,
          content: r.content,
          size: r.size,
          mtime: r.mtime,
          encoding: r.encoding,
        });
      } catch (err) {
        return errText("artifact_get", err);
      }
    },
  );

  register(
    "artifact_list",
    {
      capability: "read",
      description:
        "List this session's artifacts, sorted by name: `{ ok, count, artifacts: [{ name, size, mtime }] }`. The store holds 200 entries or 50 MiB per session and is cleared on `close_session`.",
      inputSchema: { ...SESSION_ARG },
    },
    async ({ session }) => {
      const g = gateCheck("artifact_list");
      if (g) return g;
      try {
        const e = await entryFor(session);
        const artifacts = e.artifacts.list();
        return okText({ ok: true, count: artifacts.length, artifacts });
      } catch (err) {
        return errText("artifact_list", err);
      }
    },
  );

  // ---- HAR record / replay ---------------------------------------------------
  //
  // Full-session reproducibility — capture every request the page made into a
  // HAR file, then later replay with `open_session({hars:[file]})` so XHR/fetch
  // are served from the archive. Recording sits under capability `action`
  // plus `file-io` (writes a file). Replay is wired at `open_session` time (no separate tool).
  //
  // Finalize timing. Playwright's `tracing.startHar` recorder writes the file
  // when it stops: `stop_har`, the recording budget, or `close_session`. The
  // file is scrubbed right after, or deleted when it cannot be scrubbed.

  /** The second-capability refusal for a `start_har` call, or null. Bodies on
   *  disk are response content, the same thing `network_body` returns, so they
   *  need the same capability; the file itself needs `file-io`. */
  const harRefusal = (content: "embed" | "attach" | "omit" | undefined) => {
    if (harWritesBodies(content)) {
      const bodies = gateCheck(
        "start_har",
        ["network-body"],
        `start_har content "${content}" writes request and response bodies; pass content:"omit" or enable network-body`,
      );
      if (bodies) return bodies;
    }
    return fileWriteGate(gateCheck, "start_har", "a HAR file");
  };

  /** Attached sessions share a browser context with other tabs, so HAR
   *  recording via `tracing.startHar` would capture unrelated tabs. */
  const harAttachedRefusal = (e: { id: string; mode: string }) =>
    e.mode === "attached"
      ? jsonResult({
          ok: false,
          code: "byob-har-unsupported",
          session: e.id,
          error:
            '`start_har` is not supported on attached sessions: context-wide HAR capture would record unrelated browser tabs. Open a managed session (open_session({mode:"persistent"}) or {mode:"incognito"}) to record a HAR.',
        })
      : null;

  register(
    "start_har",
    {
      capability: "action",
      batchable: true,
      // A call the capability arms or attached policy refuse is refused before the hold asks a human.
      byobPrecheck: ({ content }, e) => harRefusal(content) ?? harAttachedRefusal(e),
      description:
        'Start recording a HAR on the current session (Playwright `tracing.startHar`). `stop_har` writes the file; a recording still running is written when the session closes (`close_session`). Calling it again while recording stops and writes the earlier file, then starts the new one. `open_session({har})` records from the start of a session instead. Bodies are omitted by default (`content:"omit"`); `embed` and `attach` write bodies to disk and need the `network-body` capability (off by default). The file is rewritten with the values of cookie, authorization, API key and token headers emptied (names kept) and registered secrets masked in headers, URLs and text bodies; without `network-body` request bodies are emptied too. A file that cannot be scrubbed (too large to parse) is deleted, with a warning. The recording stops itself after 50,000 requests, about 256 MiB recorded (`BROWX_HAR_RECORD_MAX_MB`) or one decoded body over 64 MiB, with a warning on the next action result and the next `stop_har` or `close_session` result. WebSocket frames are not recorded. Paths are workspace-rooted `.har` files: a path outside the workspace or a `.zip` path is rejected. Requires the `file-io` capability (off by default).',
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe(
            "Workspace-rooted .har file path. Default: `<workspace>/har/<session-id>-<ISO>.har`. Rejected if it escapes `$BROWX_WORKSPACE`; a .zip path is refused (use .har).",
          ),
        mode: z
          .enum(["full", "minimal"])
          .optional()
          .describe(
            "`full` (default) records full HAR; `minimal` records only what `routeFromHAR` needs for replay.",
          ),
        content: z
          .enum(["embed", "attach", "omit"])
          .optional()
          .describe(
            "Body persistence: `omit` (default, no bodies), `embed` (inline), `attach` (sidecar files). `embed` and `attach` need the `network-body` capability.",
          ),
        urlFilter: z
          .string()
          .optional()
          .describe(
            "Optional URL glob (`**/api/**`), not a regex: only matching requests are stored.",
          ),
        ...SESSION_ARG,
      },
    },
    async ({ path, mode, content, urlFilter, session }) => {
      const g = gateCheck("start_har");
      if (g) return g;
      const armed = harRefusal(content);
      if (armed) return armed;
      try {
        const e = await entryFor(session);
        const attached = harAttachedRefusal(e);
        if (attached) return attached;
        const r = await withDeadline(
          startHar(requirePlaywright(e.session).context, e.har, workspace.root, e.id, {
            path,
            mode,
            content,
            urlFilter,
          }),
          cfgActionTimeout(),
          "start_har",
        );
        const warnings = drainHarWarnings(e.har);
        return okText({
          ok: true,
          session: e.id,
          path: r.path,
          mode: r.mode,
          content: r.content,
          replacedPrior: r.replacedPrior,
          ...(warnings.length > 0 ? { warnings } : {}),
          finalizesOn: "stop_har",
          hint: "Call `stop_har` to write and scrub the file (or `close_session`). Until then the file at `path` is absent. Re-call `start_har` to write this one and record to another path.",
        });
      } catch (err) {
        return errText("start_har", err);
      }
    },
  );

  register(
    "stop_har",
    {
      capability: "action",
      // Not held in an attached session: Ends a capture and writes the file. `start_har` is the held half.
      byobConfirm: false,
      batchable: true,
      description:
        "Stop HAR recording on the current session, including one `open_session({har})` started: the file is written and scrubbed now, and the recorder's memory is freed. Returns the path, an inline `har` field when the file is under about 256 KB, and `warnings` when the recording budget stopped it earlier or the file could not be scrubbed and was deleted. When the page does not respond, it returns `pending:true` by the action timeout: the file is then written and scrubbed once the page responds or the session closes. To record again in the same session, call `start_har`.",
      inputSchema: { ...SESSION_ARG },
    },
    async ({ session }) => {
      const g = gateCheck("stop_har");
      if (g) return g;
      try {
        const sessionId = session ?? DEFAULT_SESSION_ID;
        if (!registry.peek(sessionId)) {
          return okText({
            ok: true,
            session: sessionId,
            wasActive: false,
            finalized: false,
            nativeRecord: false,
          });
        }
        const e = await entryFor(session);
        // `stopHar` bounds its own wait and says when the stop is still running.
        const r = await stopHar(requirePlaywright(e.session).context, e.har, cfgActionTimeout());
        const warnings = drainHarWarnings(e.har);
        if (r.pending) warnings.push(harStopPendingWarning(r.path ?? ""));
        const inline = readInlineHarSafely(workspace.root, r, warnings);
        return okText({
          ok: true,
          session: e.id,
          wasActive: r.wasActive,
          ...(r.path ? { path: r.path } : {}),
          finalized: r.finalized,
          nativeRecord: r.nativeRecord,
          ...(r.pending ? { pending: true } : {}),
          ...(inline !== undefined
            ? { har: inline, inlineBytes: Buffer.byteLength(inline, "utf8") }
            : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
          hint: stopHarHint(r),
        });
      } catch (err) {
        return errText("stop_har", err);
      }
    },
  );

  // ---- Session video recording ----------------------------------------------
  //
  // Playwright's `recordVideo` is a context-creation primitive — there is no
  // public runtime start. Mirror of the native `recordHar` path: the recorder
  // is wired by `open_session({recordVideo})` and finalized on context.close
  // (which `close_session` triggers). `stop_video` signals intent — it
  // surfaces the constraint instead of pretending to flush mid-context.
  // `get_video` reads the finalized .webm. Both gated by `file-io`.

  register(
    "stop_video",
    {
      capability: "file-io",
      // Not held in an attached session: Ends a recording. An attached session cannot record one.
      byobConfirm: false,
      batchable: true,
      description:
        "Stop or mark the session's video recording for finalization. On browser engines, Playwright writes the .webm only when the session closes (`close_session`), so this sets `pendingFinalize:true` and returns the reserved target path. On native mobile engines (`android-app`, `ios-app` Simulator), this stops the recorder immediately, pulls and cleans up Android segments (ordered MP4 files, no ffmpeg concat), and returns the finalized segment list. Refused on attached sessions, physical iPhones (`ios-device-video-unsupported`), Safari, and desktop engines (`desktop-video-unsupported`). Requires the `file-io` capability (off by default).",
      inputSchema: { ...SESSION_ARG },
    },
    async ({ session }) => {
      const g = gateCheck("stop_video");
      if (g) return g;
      try {
        const sessionId = session ?? DEFAULT_SESSION_ID;
        const live = registry.peek(sessionId);
        return await executeStopVideo(
          live ? await entryFor(session) : undefined,
          { okText, errText },
          { session: sessionId, registry },
        );
      } catch (err) {
        return errText("stop_video", err);
      }
    },
  );

  register(
    "get_video",
    {
      capability: "file-io",
      // Not held in an attached session: Reads a recorded video file. An attached session cannot record one.
      byobConfirm: false,
      batchable: true,
      description:
        'Read the session\'s recorded video. Browser `.webm` exists after `close_session`; native mobile `.mp4` segments exist after `stop_video` or `close_session`. `format:"path"` (default) returns path(s) and byte sizes (`segments[]` in capture order on native engines, with no ffmpeg concat). `format:"bytes"` also inlines a single file as base64 when under ~1 MiB; larger or multi-segment captures return `tooLargeToInline:true`. Refused on attached sessions, physical iPhones (`ios-device-video-unsupported`), Safari, and desktop engines (`desktop-video-unsupported`). Requires the `file-io` capability (off by default).',
      inputSchema: {
        format: z
          .enum(["path", "bytes"])
          .optional()
          .describe(
            "`path` (default) returns absolute path + size. `bytes` additionally inlines a single file as base64 when under ~1 MiB.",
          ),
        ...SESSION_ARG,
      },
    },
    async ({ format, session }) => {
      const g = gateCheck("get_video");
      if (g) return g;
      try {
        return await executeGetVideo(
          { format, session },
          { registry, entryFor, workspaceRoot: workspace.root, okText, errText },
        );
      } catch (err) {
        return errText("get_video", err);
      }
    },
  );
}
