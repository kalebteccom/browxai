import { SESSION_ARG } from "./schemas.js";
import type {
  ConfigHost,
  GateHost,
  RegisterHost,
  ServerServicesHost,
  SessionHost,
} from "./host.js";
import type { CaptureTier } from "../replay/schema.js";
import { MAX_EVENT_CAP, MAX_SIZE_CAP_BYTES } from "../replay/log.js";
import type { ReplayStartOptions } from "../replay/session.js";
import { errorResult, jsonResult } from "./json-result.js";

const REPLAY_TIERS: readonly CaptureTier[] = ["actions", "replay", "reexecutable"];
/** The compound-capability arm engaged only when the caller opts in with the
 *  `replay` argument. Passed to `gateCheck`; no direct `caps.enabled` read. */
const REPLAY_EXTRA = ["replay"] as const;

/**
 * Recording-mode tools: `start_recording` / `end_recording` / `record_annotate`.
 * Capture subsequent action tool calls as a draft flow-file, and optionally
 * (`replay: {...}`, gated behind the off-by-default `replay` capability) as a
 * `.browx` session-replay artifact. Split out of `forms-recording-tools`
 * (RFC 0004 P3 / D3 SRP); registered through the shared `ToolHost` seam in the
 * same source order.
 */
export function registerFormsRecordingModeTools(
  host: RegisterHost & GateHost & SessionHost & ServerServicesHost & ConfigHost,
): void {
  const { z, register, gateCheck, entryFor, workspace } = host;

  const replayInputSchema = z
    .object({
      tier: z
        .enum(["actions", "replay", "reexecutable"])
        .optional()
        .describe(
          "Capture depth. `actions` = actions + console + annotations only, no DOM stream. " +
            "`replay` (default) adds the DOM stream + network/WS metadata. `reexecutable` " +
            "adds bodies, the largest tier.",
        ),
      sizeCap: z
        .number()
        .int()
        .positive()
        .max(MAX_SIZE_CAP_BYTES)
        .optional()
        .describe(
          `Byte ceiling for the pre-compression event log (max ${MAX_SIZE_CAP_BYTES}). Truncation → \`size-cap\`.`,
        ),
      eventCap: z
        .number()
        .int()
        .positive()
        .max(MAX_EVENT_CAP)
        .optional()
        .describe(`Event ceiling (max ${MAX_EVENT_CAP}). Truncation → \`event-cap\`.`),
      redaction: z
        .object({
          headers: z.array(z.string().max(256)).max(128).optional(),
          bodyPaths: z.array(z.string().max(256)).max(128).optional(),
        })
        .optional(),
      maskSelectors: z
        .array(z.string().max(1024))
        .max(128)
        .optional()
        .describe(
          "Extra CSS selectors masked in the DOM stream (input[type=password] is always masked).",
        ),
      dir: z
        .string()
        .max(512)
        .optional()
        .describe("Workspace-relative directory for the artifact (defaults to `replays/`)."),
    })
    .optional()
    .describe(
      "Session-replay artifact configuration. **Requires the off-by-default `replay` capability.** " +
        "When set, browxai writes a `.browx` archive on `end_recording`. The archive carries the " +
        "DOM stream, network/WS metadata (bodies at `reexecutable`), console output and action " +
        "calls. **The artifact is as sensitive as the session it recorded** — treat it as production " +
        "data. Registered secrets are masked at capture time, and again over the whole log when " +
        "`end_recording` writes the archive.",
    );

  register(
    "start_recording",
    {
      capability: "human",
      description:
        "Start recording this session's tool calls as a draft flow-file. Each successful navigate, click, fill, press, hover, select or wait_for adds an action step (with the resolved selectorHint when a target was given). Each successful extract, find, snapshot or eval_js adds a read step holding what the call asked for (schema and scope, query, scope, or expression) and, for `find`, the locator it resolved. Page data returned to you is not recorded. Call `end_recording` for a YAML draft, or `export_playwright_script` for a runnable `.spec.ts` that leaves the recording running. `record_annotate` annotates the latest step.\n\nOptional `replay: {...}` also writes a `.browx` session-replay archive (DOM stream, network and WebSocket metadata, console output, action calls). That archive holds real page data and is as sensitive as the session. Requires the `replay` capability (off by default).",
      inputSchema: {
        flowName: z.string().describe('Name of the flow being recorded, e.g. "login-and-search"'),
        replay: replayInputSchema,
        ...SESSION_ARG,
      },
    },
    async ({ flowName, replay, session }) => {
      // Compound gate: the tool's own `human` capability, and — only when the
      // caller opts in via the `replay` argument — the off-by-default `replay`
      // capability. Both refusals ride the same `gateCheck` shape so the
      // metrics classifier buckets them identically as `capability-denied`.
      const g = gateCheck("start_recording", replay ? REPLAY_EXTRA : undefined);
      if (g) return g;
      const entry = await entryFor(session);
      if (!replay) {
        return jsonResult(entry.recorder.start(flowName));
      }
      // Start replay before replacing any existing YAML recording so a failed
      // replay start (e.g. bad dir, already active, CDP attach failure) leaves
      // the recorder untouched.
      let replayInfo: unknown;
      try {
        replayInfo = await entry.replay.start(normalizeReplayOptions(replay), workspace);
      } catch (err) {
        return errorResult(err);
      }
      let r: { ok: true; name: string };
      try {
        r = entry.recorder.start(flowName);
      } catch (err) {
        await entry.replay.abort().catch(() => undefined);
        return errorResult(err);
      }
      return jsonResult({ ...r, replay: replayInfo });
    },
  );

  register(
    "end_recording",
    {
      capability: "human",
      description:
        "Stop the current recording and emit the draft flow-file YAML. Returns `{ name, yaml, stepCount }`, plus `replay: { path, bytes, events, ... }` when `start_recording({replay})` engaged the `.browx` writer; `replay.omittedBodies` counts responses a `reexecutable` replay holds without their body. Review the locators block (entries flagged `stability: medium|low` deserve a second look) and add prerequisites/assertions before committing the flow into a site-docs workspace. A returned `replay.path` points at a `.browx` archive carrying the session's DOM stream + network metadata + console: as sensitive as the session was, so treat it accordingly.",
      inputSchema: { ...SESSION_ARG },
    },
    async ({ session }) => {
      const g = gateCheck("end_recording");
      if (g) return g;
      const entry = await entryFor(session);
      try {
        const yamlPart = entry.recorder.end();
        const payload: Record<string, unknown> = { ...yamlPart };
        if (entry.replay.active()) payload.replay = await entry.replay.end(workspace);
        return jsonResult(payload);
      } catch (e) {
        if (entry.replay.active()) {
          await entry.replay.abort().catch(() => undefined);
        }
        return errorResult(e);
      }
    },
  );

  register(
    "record_annotate",
    {
      capability: "human",
      description:
        "Attach a doc annotation (text, optional arrow position, optional target ref) to the latest recorded step, or to `stepId`. `label` tags a span in an active `.browx` replay artifact; the offline player's coverage view groups spans by it (an acceptance-criterion id, for example). With no recording active this does nothing on the YAML side, and the label still reaches the replay log if one is running.",
      inputSchema: {
        copy: z.string().describe("Annotation text for the flow-file."),
        arrow: z
          .string()
          .optional()
          .describe("Arrow position hint (top|top-left|left|bottom-right|...)"),
        target: z
          .string()
          .optional()
          .describe("Ref to anchor the annotation to (overrides the step's default)"),
        stepId: z.string().optional().describe("Annotate a specific step; default = most-recent"),
        label: z
          .string()
          .optional()
          .describe(
            "Optional acceptance-criterion id / span label. The replay player's coverage " +
              "view groups spans by this. Falls back to `copy` when unset.",
          ),
        phase: z
          .enum(["start", "end"])
          .optional()
          .describe("Replay span phase; defaults to `start`."),
        ...SESSION_ARG,
      },
    },
    async ({ copy, arrow, target, stepId, label, phase, session }) => {
      const g = gateCheck("record_annotate");
      if (g) return g;
      const entry = await entryFor(session);
      const yamlR = entry.recorder.annotate({ stepId, copy, arrow, target });
      if (entry.replay.active()) {
        entry.replay.annotate({ label: label ?? copy, copy, phase: phase ?? "start" });
      }
      return jsonResult(yamlR);
    },
  );
}

function normalizeReplayOptions(input: {
  tier?: string;
  sizeCap?: number;
  eventCap?: number;
  redaction?: { headers?: string[]; bodyPaths?: string[] };
  maskSelectors?: string[];
  dir?: string;
}): ReplayStartOptions {
  const opts: ReplayStartOptions = {};
  if (input.tier && REPLAY_TIERS.includes(input.tier as CaptureTier)) {
    opts.tier = input.tier as CaptureTier;
  }
  if (input.sizeCap) opts.sizeCap = input.sizeCap;
  if (input.eventCap) opts.eventCap = input.eventCap;
  if (input.redaction) opts.redaction = { ...input.redaction };
  if (input.maskSelectors) opts.maskSelectors = input.maskSelectors;
  if (input.dir) opts.dir = input.dir;
  return opts;
}
