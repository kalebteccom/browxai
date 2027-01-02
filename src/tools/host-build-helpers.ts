// Cohesive pure helpers and per-tool dispatch wrapper assembly for `buildHost`.
// Keeps `src/tools/host-build.ts` focused on capability-gate ownership,
// substrate wiring, and `ToolHost` composition.

import type { RefusalCode } from "../util/refusal-code.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";
import {
  assertEngineRefuses,
  assertEngineSubInterface,
  assertEngineSupports,
  requireCdp,
  requirePlaywright,
  requirePlaywrightPage,
  type EngineKind,
  type EngineRefusal,
  type EngineSubInterface,
} from "../engine/index.js";
import type { ActionContext } from "../page/actionresult.js";
import { locatorRole } from "../page/aria-role.js";
import type { ElementSubstrate } from "../page/element-substrate.js";
import { takeHarNotices } from "../page/har.js";
import type { RecordingHint } from "../page/recording.js";
import { refFrameOf } from "../page/ref-frames.js";
import type { RefRegistry } from "../page/refs.js";
import type { PluginRecord } from "../plugin/types.js";
import type { ApprovalStore } from "../policy/confirm.js";
import type { OriginPolicy } from "../policy/origin.js";
import { touchAttachLease } from "../session/attach-pool.js";
import {
  DEFAULT_SESSION_ID,
  SessionDeadError,
  type SessionEntry,
  type SessionRegistry,
} from "../session/registry.js";
import type { Capability, CapabilityConfig, ConfirmHook } from "../util/capabilities.js";
import type { BrowxConfig } from "../util/config.js";
import type { ConfigStore, ResolvedConfig } from "../util/config-store.js";
import type { CredentialProvider, CredentialsConfig } from "../util/credentials.js";
import type { DiagnosticsRecorder } from "../util/diagnostics.js";
import { failureResult } from "../util/failure.js";
import type { SecretRegistry } from "../util/secrets.js";
import type { Workspace } from "../util/workspace.js";
import { askHumanProfileRefusal } from "./ask-human-gate.js";
import { byobAttachRefusal } from "./byob-attach-gate.js";
import { holdAttached, shouldHold, type ByobHoldDeps } from "./byob-hold.js";
import { engineCapabilityRefusal } from "./engine-capability-gate.js";
import { maskedToolError, maskToolResponse } from "./host-egress-mask.js";
import type { Observation } from "./host-observation.js";
import type { ToolCallContext, ToolHost, ToolResponse, WireHandler } from "./host.js";
import { enterHeldCall, type HeldCallDeps } from "./human-hold-inflight.js";
import { humanHeld, sessionOf } from "./human-hold.js";
import {
  maybeAttachImplicitWarning,
  noteImplicitSession,
  pendingImplicitSessionId,
} from "./implicit-session-warning.js";
import { inToolCall } from "./replay-nesting.js";
import { jsonResult, jsonResultWithEstimate, type TextResponse } from "./json-result.js";
import type { StartOptions } from "./start-options.js";
import { parseToolArgs } from "./tool-input.js";

/** The createServer locals the host's closures close over. Each field is the
 *  exact local `createServer` built before the host literal; the closures move
 *  into `buildHost` verbatim and reach these through `deps`. */
export interface HostDeps {
  /** The raw MCP server; `register` wires each tool onto its surface. */
  server: McpServer;
  /** The in-process handler side-table `register` populates and `batch` dispatches. */
  toolHandlers: Record<string, (args: unknown) => Promise<ToolResponse>>;
  /** The masked on-the-wire form of each core tool's handler, filled by `register`
   *  next to `toolHandlers`. A thrown error becomes a masked error result there, as it
   *  does over stdio, so a transport that serves handlers itself (the socket daemon)
   *  calls these. Optional: a host built only to read metadata needs none. */
  wireHandlers?: Record<string, WireHandler>;
  /** The per-session registry: entry lookup + peek for wedge/metrics/diagnostics. */
  registry: SessionRegistry;
  /** Resolved server config (test attributes, timeouts, ...). */
  config: BrowxConfig;
  /** Layered config store: the live source for re-resolvable settings. */
  configStore: ConfigStore;
  /** The once-resolved config snapshot taken at server start. */
  resolvedConfig: ResolvedConfig;
  /** Resolved capability policy (active set + warnings). */
  caps: CapabilityConfig;
  /** Confirm-required hooks (origin/byob confirm gating). */
  confirmHooks: ReadonlySet<ConfirmHook>;
  /** Origin allow/blocklist policy. */
  originPolicy: OriginPolicy;
  /** Extra schemes the navigation tools open (`BROWX_NAVIGATE_EXTRA_SCHEMES`). */
  navigateExtraSchemes: ReadonlySet<string>;
  /** Session-independent pre-approval store. */
  approvals: ApprovalStore;
  /** Resolved workspace (root dir for file-io-bound captures and archives). */
  workspace: Workspace;
  /** The diagnostics JSONL recorder. */
  diagnostics: DiagnosticsRecorder;
  /** The credentials provider resolved once at server start. */
  credentialsResolved: { provider: CredentialProvider; config: CredentialsConfig };
  /** Live loaded-plugin records; assigned after the host is built and read lazily. */
  pluginRecords: () => ReadonlyArray<PluginRecord>;
  /** The server start options. */
  startOptions: StartOptions;
  /** Structured one-liner alongside an element screenshot, measured through
   *  `ElementSubstrate` (RFC 0009 P2). */
  describeTarget: (
    elements: ElementSubstrate,
    refs: RefRegistry,
    target: { ref: string } | { selector: string } | { coords: { x: number; y: number } },
  ) => Promise<string>;
  /** Narrow wire target args to a resolved `ActionTarget`. */
  asTarget: ToolHost["asTarget"];
  /** Override app-context detection for capability hints. Defaults to `isRunningInMacosApp()`. */
  runningInApp?: boolean;
  /** False when an initialized MCP host has no interactive channel for DevTools
   *  confirm tickets (no TTY stderr; browxai does not yet implement `elicitInput`). */
  hasInteractiveConfirmHost?: () => boolean;
}

export interface RegisterToolDef<S extends z.ZodRawShape = Record<string, never>> {
  description: string;
  inputSchema?: S;
  capability?: Capability;
  batchable?: boolean;
  deep?: boolean;
  byobConfirm?: boolean;
  humanHold?: boolean;
  byobPrecheck?: (args: z.infer<z.ZodObject<S>>, e: SessionEntry) => ToolResponse | null;
}

export interface DispatchRuntime {
  readonly gateCheck: (
    toolName: string,
    extra?: readonly Capability[],
    reason?: string,
  ) => ToolResponse | null;
  readonly heldCalls: HeldCallDeps;
  readonly hold: ByobHoldDeps;
  readonly registry: SessionRegistry;
  readonly liveRegistries: () => readonly SecretRegistry[];
  readonly observation: Observation;
}

export interface ActionContextOptions {
  readonly testAttributes: string[];
  readonly originPolicy: OriginPolicy;
  readonly secretsEnabled: boolean;
  readonly fileIoEnabled: boolean;
}

/** Dispatch is the lease heartbeat: no timer, no sweeper. A session making
 *  calls never goes idle, and one that stopped stops renewing immediately. */
export function createEntryResolver(
  registry: SessionRegistry,
): (sessionId?: string) => Promise<SessionEntry> {
  return async (sessionId?: string): Promise<SessionEntry> => {
    const id = sessionId ?? DEFAULT_SESSION_ID;
    const existed = typeof registry.has === "function" ? registry.has(id) : true;
    const entry = await registry.get(id);
    noteImplicitSession(id, existed);
    const targetId = entry.session.targetId?.();
    if (targetId !== undefined) touchAttachLease(id, targetId);
    return entry;
  };
}

/** The one engine-refusal envelope, shared by both engine-dimension gates so a
 *  caller classifies "this engine cannot" by shape, never by message text. */
function engineRefusalText(engine: EngineKind, refusal: EngineRefusal): TextResponse {
  return jsonResultWithEstimate({
    ok: false,
    error: refusal.error,
    engine,
    hint: refusal.hint,
  });
}

/** Engine-dimension early return: refuses a CDP-deep tool on an engine with no
 *  `deep` escape hatch, or a tool the engine explicitly refuses. */
export function checkEngineGate(toolName: string, e: SessionEntry): TextResponse | null {
  const refusal =
    assertEngineSupports(toolName, e.session.engine) ??
    assertEngineRefuses(toolName, e.session.engine);
  return refusal ? engineRefusalText(e.session.engine, refusal) : null;
}

/** Sub-interface-dimension early return (RFC 0004 D5): refuses a tool whose
 *  implementation requires a sub-interface the engine never declared. */
export function checkSubInterfaceGate(
  toolName: string,
  sub: EngineSubInterface,
  e: SessionEntry,
): TextResponse | null {
  const refusal = assertEngineSubInterface(toolName, e.session.engine, sub);
  return refusal ? engineRefusalText(e.session.engine, refusal) : null;
}

/** Confirm-hook early-return helper. Returns the rejection content if denied. */
export function denyConfirmContent(toolName: string, decision: { reason: string }): TextResponse {
  return jsonResult({
    ok: false,
    action: { type: toolName },
    error: `policy: ${decision.reason}`,
    refusalCode: "confirm-denied" satisfies RefusalCode,
    hint: "A confirm hook held this action and it was not approved. It is a policy gate, not a selector failure, so don't mark the feature unverified. Ways through, all the operator's call: a human answers `__browx.confirm(true, ticket)` from the DevTools `browxai-…` console context named in the server's stderr prompt (or, when the operator enabled `operator-channel`, the operator answers on that channel instead and DevTools answers are ignored); the operator removes the hook from BROWX_CONFIRM_REQUIRED; or the operator enables the off-by-default `self-approval` capability, after which `approve_actions({ scopes:[…], ttlSeconds })` pre-approves the scope.",
  });
}

/** Reconstruct a `selectorHint` string the recorder can write into a flow file
 *  YAML. Mirrors `buildSelectorHint` for `ref`/`named`; passes through `selector`. */
export function hintFromTarget(
  e: SessionEntry,
  target: {
    ref?: string;
    selector?: string;
    named?: string;
    contextRef?: string;
    coords?: { x: number; y: number };
  },
): RecordingHint | undefined {
  if (target.coords) return undefined;
  if (target.selector) {
    return {
      selectorHint: target.selector,
      ...(target.contextRef ? { lostScope: "context" as const } : {}),
    };
  }
  let ref = target.ref;
  if (target.named) ref = e.refs.refByNameLookup(target.named);
  if (!ref) return undefined;
  const hint = hintFromRef(e, ref);
  return hint && refFrameOf(e.refs, ref) ? { ...hint, lostScope: "frame" } : hint;
}

function hintFromRef(e: SessionEntry, ref: string): RecordingHint | undefined {
  const inputs = e.refs.locatorOf(ref);
  if (!inputs) return undefined;
  if (inputs.testId) {
    const attr = inputs.testIdAttr ?? "data-testid";
    return { selectorHint: `[${attr}=${JSON.stringify(inputs.testId)}]`, stability: "high" };
  }
  if (inputs.cut) {
    return inputs.cssPath ? { selectorHint: inputs.cssPath, stability: "low" } : undefined;
  }
  if (inputs.name) {
    const name = JSON.stringify(inputs.name);
    return { selectorHint: `role=${locatorRole(inputs.role)}[name=${name}]`, stability: "medium" };
  }
  return { selectorHint: `role=${locatorRole(inputs.role)}`, stability: "low" };
}

/** Assemble the per-session `ActionContext` for action/observe/compound tools. */
export function buildActionContext(e: SessionEntry, opts: ActionContextOptions): ActionContext {
  return {
    page: requirePlaywrightPage(e.session),
    ...(e.session.cdp ? { cdp: () => requireCdp(e.session) } : {}),
    network: e.networkSubstrate,
    snapshot: e.snapshotSubstrate,
    refs: e.refs,
    console: e.console,
    pages: () => requirePlaywright(e.session).context.pages(),
    testAttributes: opts.testAttributes,
    originPolicy: opts.originPolicy,
    recorder: e.recorder,
    ws: e.ws,
    dialog: e.dialog,
    permission: e.permission,
    notification: e.notification,
    fsPicker: e.fsPicker,
    ...(e.egress ? { egress: e.egress } : {}),
    harNotices: () => takeHarNotices(e.har),
    ...(opts.secretsEnabled ? { secrets: e.secrets } : {}),
    ...(opts.fileIoEnabled ? { downloads: e.downloads } : {}),
  };
}

/** Build the in-process (`wrapped`) and masked wire (`onWire`) handlers for a
 *  single registered tool, preserving arg parsing, capability/hold gating,
 *  replay/wedge/metrics/diagnostics hooks, and secret masking. */
export function createWrappedToolHandlers<S extends z.ZodRawShape = Record<string, never>>(
  name: string,
  def: RegisterToolDef<S>,
  handler: (args: z.infer<z.ZodObject<S>>, ctx: ToolCallContext) => Promise<ToolResponse>,
  runtime: DispatchRuntime,
): {
  wrapped: (rawArgs: unknown, ctx?: ToolCallContext) => Promise<ToolResponse>;
  onWire: WireHandler;
} {
  const { gateCheck, heldCalls, hold, registry, liveRegistries, observation } = runtime;
  const { noteWedgeOutcome, noteMetrics, noteDiagnostics, noteReplayCall, noteReplayResult } =
    observation;
  const held = shouldHold(def.capability, def);
  const heldForHuman = humanHeld(def.capability, def);
  const tracked = observation.isWedgeTracked(def.capability ?? "");
  const tracksInflight =
    Boolean(def.inputSchema && "session" in def.inputSchema) &&
    name !== "close_session" &&
    name !== "open_session";

  const dispatch = async (rawArgs: unknown, ctx: ToolCallContext): Promise<ToolResponse> => {
    const input = parseToolArgs(name, def.inputSchema, rawArgs);
    if (!input.ok) {
      return maskToolResponse(
        (def.capability ? gateCheck(name) : null) ?? input.response,
        liveRegistries(),
      );
    }
    const args = input.args as z.infer<z.ZodObject<S>>;
    const startedAt = Date.now();
    const nested = noteReplayCall(name, args);
    const run = async (): Promise<ToolResponse> => {
      try {
        const gated = def.capability !== undefined ? gateCheck(name) : null;
        if (gated) return gated;
        const admitted = heldForHuman
          ? enterHeldCall(name, args, def.capability, heldCalls)
          : { leave: () => undefined };
        if ("refused" in admitted) return admitted.refused;
        const implicitId = pendingImplicitSessionId(tracksInflight, args, registry);
        const leaveCall =
          tracksInflight && typeof registry.trackCall === "function"
            ? registry.trackCall(sessionOf(args))
            : () => undefined;
        try {
          const precheck = def.byobPrecheck;
          const refused = held
            ? await holdAttached(
                name,
                args,
                hold,
                precheck && ((e) => precheck(args, e)),
                ctx.signal,
              )
            : null;
          if (refused) return refused;
          const out = await handler(args, ctx);
          return maybeAttachImplicitWarning(out, implicitId, registry);
        } finally {
          leaveCall();
          admitted.leave();
        }
      } catch (err) {
        if (err instanceof SessionDeadError) {
          return jsonResult(
            failureResult(err, { code: err.code, session: err.sessionId, hint: err.hint }),
          );
        }
        const refusal =
          askHumanProfileRefusal(gateCheck, err) ??
          byobAttachRefusal(gateCheck, err) ??
          engineCapabilityRefusal(gateCheck, err);
        if (refusal) return refusal;
        throw err;
      }
    };
    const raw = tracked ? await noteWedgeOutcome(args, await run()) : await run();
    const inner = maskToolResponse(raw, liveRegistries());
    noteMetrics(name, args, inner, startedAt);
    noteDiagnostics(name, args, inner, startedAt);
    noteReplayResult(name, args, inner, nested);
    return inner;
  };
  const wrapped = (rawArgs: unknown, ctx: ToolCallContext = {}): Promise<ToolResponse> =>
    inToolCall(() => dispatch(rawArgs, ctx));

  const onWire: WireHandler = async (
    rawArgs: unknown,
    extra?: ToolCallContext,
  ): Promise<ToolResponse> => {
    try {
      return await wrapped(rawArgs, { signal: extra?.signal });
    } catch (err) {
      return maskedToolError(err, liveRegistries());
    }
  };

  return { wrapped, onWire };
}

export async function asActionResultText(p: Promise<unknown>): Promise<TextResponse> {
  const r = await p;
  return jsonResult(r);
}

/** JSON envelope for the non-action families: stringify with `tokensEstimate`. */
export function okText(body: Record<string, unknown>): TextResponse {
  return jsonResultWithEstimate(body);
}

/** Same shape for an `ok:false` rejection so callers see a uniform envelope. */
export function errText(tool: string, err: unknown): TextResponse {
  return jsonResultWithEstimate(failureResult(err, { tool }));
}
