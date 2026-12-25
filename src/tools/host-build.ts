import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  assertEngineSubInterface,
  assertEngineSupports,
  assertEngineRefuses,
  requireCdp,
  type EngineKind,
  type EngineRefusal,
  type EngineSubInterface,
  requirePage,
} from "../engine/index.js";
import {
  DEFAULT_SESSION_ID,
  SessionDeadError,
  type SessionEntry,
  type SessionRegistry,
} from "../session/registry.js";
import type { RefRegistry } from "../page/refs.js";
import { touchAttachLease } from "../session/attach-pool.js";
import { clampTimeout, DEFAULT_ACTION_TIMEOUT_MS } from "../util/deadline.js";
import { jsonResult, jsonResultWithEstimate, type TextResponse } from "./json-result.js";
import { engineCapabilityRefusal } from "./engine-capability-gate.js";
import { parseToolArgs } from "./tool-input.js";
import { invariant } from "../util/invariant.js";
import type { Workspace } from "../util/workspace.js";
import { type DiagnosticsRecorder } from "../util/diagnostics.js";
import type { ConfigStore, ResolvedConfig } from "../util/config-store.js";
import { type ActionSubstrate } from "../page/action-substrate.js";
import { type CaptureSubstrate } from "../page/capture-substrate.js";
import { type StorageSubstrate } from "../page/storage-substrate.js";
import { type ScriptSubstrate } from "../page/script-substrate.js";
import { type EmulationSubstrate } from "../page/emulation-substrate.js";
import { type TargetSubstrate } from "../page/target-substrate.js";
import { type ElementSubstrate } from "../page/element-substrate.js";
import { engineEntry, type SubstrateBundle, type SubstrateDeps } from "../engine/registry.js";
import { EgressSanitiser } from "../util/egress-sanitiser.js";
import { screenshotSave } from "../page/screenshot-save.js";
import type { ActionContext } from "../page/actionresult.js";
import {
  capabilityMissing,
  capabilityOffReason,
  isToolEnabled,
  declareToolCapability,
  toolCapabilityMap,
  type Capability,
  type CapabilityConfig,
  type ConfirmHook,
} from "../util/capabilities.js";
import { declareDeepTool } from "../engine/tool-gate.js";
import type { BrowxConfig } from "../util/config.js";
import type { PluginRecord } from "../plugin/types.js";
import type { OriginPolicy } from "../policy/origin.js";
import type { ApprovalStore } from "../policy/confirm.js";
import type { CredentialProvider, CredentialsConfig } from "../util/credentials.js";
import type { StartOptions } from "./start-options.js";
import type {
  ToolCallContext,
  ToolHost,
  ToolRegistration,
  ToolResponse,
  WireHandler,
} from "./host.js";
import { buildObservation } from "./host-observation.js";
import { activeSecretRegistries, maskedToolError, maskToolResponse } from "./host-egress-mask.js";
import { askHumanProfileRefusal } from "./ask-human-gate.js";
import { byobAttachRefusal } from "./byob-attach-gate.js";
import { holdAttached, shouldHold, type ByobHoldDeps } from "./byob-hold.js";
import { humanHeld, sessionOf } from "./human-hold.js";
import { enterHeldCall, heldCallsFor, type HeldCallDeps } from "./human-hold-inflight.js";
import { nativeSecretsServerFor } from "./native-secret-hold.js";
import { isRunningInMacosApp } from "../util/app-context.js";
import { capabilityDisabledHint } from "./capability-hint.js";
import { takeHarNotices } from "../page/har.js";
import { failureResult } from "../util/failure.js";
import {
  maybeAttachImplicitWarning,
  noteImplicitSession,
  pendingImplicitSessionId,
} from "./implicit-session-warning.js";

/** The createServer locals the host's closures close over. Each field is the
 *  exact local `createServer` built before the host literal; the closures move
 *  into `buildHost` verbatim and reach these through `deps`. */
export interface HostDeps {
  /** The raw MCP server — `register` wires each tool onto its surface. */
  server: McpServer;
  /** The in-process handler side-table `register` populates and `batch` dispatches. */
  toolHandlers: Record<string, (args: unknown) => Promise<ToolResponse>>;
  /** The masked on-the-wire form of each core tool's handler, filled by `register`
   *  next to `toolHandlers`. A thrown error becomes a masked error result there, as it
   *  does over stdio, so a transport that serves handlers itself (the socket daemon)
   *  calls these. Optional: a host built only to read metadata needs none. */
  wireHandlers?: Record<string, WireHandler>;
  /** The per-session registry — entry lookup + peek for wedge/metrics/diagnostics. */
  registry: SessionRegistry;
  /** Resolved server config (test attributes, timeouts, …). */
  config: BrowxConfig;
  /** Layered config store — the live source for re-resolvable settings. */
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
  /** Live loaded-plugin records — assigned after the host is built; read lazily. */
  pluginRecords: () => ReadonlyArray<PluginRecord>;
  /** The server start options. */
  startOptions: StartOptions;
  /** Structured one-liner alongside an element screenshot. Measures through the
   *  element port — the `import("playwright-core").Locator` this used to name was
   *  the one Playwright type left in `src/tools`, and the reason this module
   *  carried a `no-tools-or-replay-to-playwright-core` exemption. (RFC 0009 P2.) */
  describeTarget: (
    elements: ElementSubstrate,
    refs: RefRegistry,
    target: { ref: string } | { selector: string } | { coords: { x: number; y: number } },
  ) => Promise<string>;
  /** Narrow wire target args to a resolved `ActionTarget`. */
  asTarget: ToolHost["asTarget"];
  /** Override app-context detection for capability hints. Defaults to `isRunningInMacosApp()`. */
  runningInApp?: boolean;
}

/**
 * The composition heart: assemble the shared helper closures + the `ToolHost`
 * literal `createServer` hands to each `registerXxxTools(host)` module. Every
 * closure body is byte-identical to the inline `createServer` version; the
 * createServer locals they close over arrive through `deps`, and the
 * intra-block references between closures (the `*For` ports → ctxFor, …) stay
 * as-is because they all move together. The post-dispatch observation pipeline
 * (`noteWedgeOutcome` / `noteMetrics` / `noteDiagnostics` + the `isWedgeTracked`
 * predicate `register` consults) is built by `buildObservation` and injected
 * here, so this assembler stays lean.
 */
export function buildHost(deps: HostDeps): ToolHost {
  const {
    server,
    toolHandlers,
    wireHandlers,
    registry,
    config,
    configStore,
    resolvedConfig,
    caps,
    confirmHooks,
    originPolicy,
    navigateExtraSchemes,
    approvals,
    workspace,
    diagnostics,
    credentialsResolved,
    pluginRecords,
    startOptions,
    describeTarget,
    asTarget,
  } = deps;
  const runningInApp = deps.runningInApp ?? isRunningInMacosApp();

  // Dispatch is the lease heartbeat: no timer, no sweeper. A session making
  // calls never goes idle, and one that stopped stops renewing immediately.
  const entryFor = async (sessionId?: string): Promise<SessionEntry> => {
    const id = sessionId ?? DEFAULT_SESSION_ID;
    const existed = typeof registry.has === "function" ? registry.has(id) : true;
    const entry = await registry.get(id);
    noteImplicitSession(id, existed);
    const targetId = entry.session.targetId?.();
    if (targetId !== undefined) touchAttachLease(id, targetId);
    return entry;
  };

  // The hold follows the session, so one server can run a managed session
  // beside an attached one and ask only on the attached one.
  const confirmCtxFor = (e: SessionEntry) => ({
    hooks: confirmHooks,
    policy: originPolicy,
    bridge: e.bridge,
    isByob: e.mode === "attached",
    approvals,
    sessionId: e.id,
  });

  /** Structured refusal shape shared by `gateCheck`'s primary and compound
   *  arms — the classifier keys on `requiredCapability` regardless of which
   *  arm produced the shape. */
  const gateRefusal = (
    toolName: string,
    requiredCapability: Capability | null,
    active: Capability[],
    reason?: string,
  ): ToolResponse => {
    const whyOff = requiredCapability ? capabilityOffReason(requiredCapability, caps) : undefined;
    return jsonResult({
      ok: false,
      error: `tool "${toolName}" is disabled: its capability${requiredCapability ? ` "${requiredCapability}"` : ""} is not enabled on this server`,
      requiredCapability,
      activeCapabilities: active,
      ...(reason ? { reason } : {}),
      ...(whyOff ? { whyOff } : {}),
      hint: capabilityDisabledHint(requiredCapability, { runningInApp, whyOff }),
    });
  };

  /** Disabled-tool early-return shape. Used at the top of each handler:
   *    const g = gateCheck("foo"); if (g) return g;
   *  Returns null when the tool is enabled (handler proceeds).
   *
   *  `extra` is the compound-capability arm: a tool whose default gate is one
   *  capability but whose optional feature branch (an argument the caller
   *  opted into: writing to disk, opening a replay artifact writer, etc.)
   *  requires a second. The caller passes the extras only when the arg is
   *  set, so the check stays argument-conditional; the second capability's
   *  refusal uses the same shape as the primary one, so downstream classifiers
   *  (`noteDiagnostics.classifyOutcome`) bucket both as `capability-denied`
   *  without a second code path. Centralised here so tool files never touch
   *  `caps.enabled` themselves — one gate, one refusal shape, one audit
   *  surface. */
  const gateCheck = (toolName: string, extra?: readonly Capability[], reason?: string) => {
    if (!isToolEnabled(toolName, caps)) {
      return gateRefusal(toolName, toolCapabilityMap().get(toolName) ?? null, [...caps.enabled]);
    }
    if (extra) {
      for (const cap of extra) {
        if (!caps.enabled.has(cap)) return gateRefusal(toolName, cap, [...caps.enabled], reason);
      }
    }
    return null;
  };

  /** Engine-dimension early-return shape — the headline of the multi-engine
   *  work. Composes with `gateCheck` (capability dimension): after the tool's
   *  capability is confirmed active and the session is resolved, this refuses a
   *  CDP-deep tool (audit class B + the live-CDP class-C tools) on an engine
   *  that declares no `deep` escape hatch (firefox), with a structured hint —
   *  the same refusal-with-hint pattern `pdf_save`-on-BYOB uses. Returns null
   *  when the engine supports the tool (the fast path on chromium and for every
   *  cross-browser tool).
   *
   *    const eg = engineGate("perf_start", e); if (eg) return eg;
   */
  /** The one engine-refusal envelope, shared by both engine-dimension gates so a
   *  caller classifies "this engine cannot" by shape, never by message text. */
  const engineRefusalText = (engine: EngineKind, refusal: EngineRefusal) => {
    return jsonResultWithEstimate({
      ok: false,
      error: refusal.error,
      engine,
      hint: refusal.hint,
    });
  };

  const engineGate = (toolName: string, e: SessionEntry) => {
    // Two dimensions, one helper, so no call site has to know there are two.
    // `assertEngineSupports` refuses a tool the engine CANNOT run (no raw-CDP
    // escape hatch); `assertEngineRefuses` refuses one it CAN run and must not
    // (`navigate` on an attached Electron app destroys the application's UI).
    const refusal =
      assertEngineSupports(toolName, e.session.engine) ??
      assertEngineRefuses(toolName, e.session.engine);
    return refusal ? engineRefusalText(e.session.engine, refusal) : null;
  };

  /** Sub-interface-dimension early return. `engineGate` covers the `deep:true`
   *  tools; this covers a tool whose implementation needs a sub-interface the
   *  engine never declared (RFC 0004 D5) — e.g. the `verify_*` family's
   *  Playwright-`Page` path on safari. Reads the DECLARATION, so it stays correct
   *  when the accessor it guards is renamed or removed.
   *
   *    const sg = subInterfaceGate("verify_visible", "page", e); if (sg) return sg;
   */
  const subInterfaceGate = (toolName: string, sub: EngineSubInterface, e: SessionEntry) => {
    const refusal = assertEngineSubInterface(toolName, e.session.engine, sub);
    return refusal ? engineRefusalText(e.session.engine, refusal) : null;
  };

  /** Confirm-hook early-return helper. Returns the rejection content if denied, else null. */
  const denyContent = (toolName: string, decision: { reason: string }) =>
    jsonResult({
      ok: false,
      action: { type: toolName },
      error: `policy: ${decision.reason}`,
      hint: "A confirm hook held this action and it was not approved. It is a policy gate, not a selector failure, so don't mark the feature unverified. Ways through, all the operator's call: a human answers `__browx.confirm(true, ticket)` from the DevTools `browxai-…` console context named in the server's stderr prompt (or, when the operator enabled `operator-channel`, the operator answers on that channel instead and DevTools answers are ignored); the operator removes the hook from BROWX_CONFIRM_REQUIRED; or the operator enables the off-by-default `self-approval` capability, after which `approve_actions({ scopes:[…], ttlSeconds })` pre-approves the scope.",
    });

  /** Reconstruct a `selectorHint` string the recorder can write into a flow file
   *  YAML. Mirrors `buildSelectorHint` for `ref`/`named`; passes through `selector`. */
  const hintFromTarget = (
    e: SessionEntry,
    target: { ref?: string; selector?: string; named?: string; coords?: { x: number; y: number } },
  ): { selectorHint: string; stability?: "high" | "medium" | "low" } | undefined => {
    // Coords targets don't correspond to a stable locator the recorder can replay —
    // skip the hint and let the recording layer omit the step's target metadata.
    if (target.coords) return undefined;
    if (target.selector) return { selectorHint: target.selector };
    let ref = target.ref;
    if (target.named) ref = e.refs.refByNameLookup(target.named);
    if (!ref) return undefined;
    const inputs = e.refs.locatorOf(ref);
    if (!inputs) return undefined;
    if (inputs.testId) {
      const attr = inputs.testIdAttr ?? "data-testid";
      return { selectorHint: `[${attr}="${inputs.testId}"]`, stability: "high" };
    }
    // A replayed hint takes the first match, and a name a size cap cut can fit
    // several elements, so the step gets the structural path or no hint.
    if (inputs.cut) {
      return inputs.cssPath ? { selectorHint: inputs.cssPath, stability: "low" } : undefined;
    }
    if (inputs.name)
      return { selectorHint: `role=${inputs.role}[name="${inputs.name}"]`, stability: "medium" };
    return { selectorHint: `role=${inputs.role}`, stability: "low" };
  };

  const ctxFor = (e: SessionEntry): ActionContext => ({
    page: requirePage(e.session),
    // Threaded by presence, not by engine name: an engine that declares the
    // `deep` escape hatch exposes `cdp()`, and the CDP-only action paths refuse
    // when it is absent.
    ...(e.session.cdp ? { cdp: () => requireCdp(e.session) } : {}),
    // The action window mints its per-action network tap from this substrate
    // by engine capability: chromium → the CDP NetworkTap; firefox/webkit → the
    // Playwright context-event tap. So the envelope's network slice is real on
    // every engine, not just chromium.
    network: e.networkSubstrate,
    snapshot: e.snapshotSubstrate,
    refs: e.refs,
    console: e.console,
    pages: () => requirePage(e.session).context().pages(),
    testAttributes: config.testAttributes,
    originPolicy,
    recorder: e.recorder,
    ws: e.ws,
    dialog: e.dialog,
    permission: e.permission,
    notification: e.notification,
    fsPicker: e.fsPicker,
    ...(e.egress ? { egress: e.egress } : {}),
    harNotices: () => takeHarNotices(e.har),
    // pass the secrets registry only when the capability is on; the
    // registry exists per-session regardless (kept on SessionEntry so
    // setters wired at creation can reference it), but the action layer
    // only consults it when the capability gate is open.
    ...(caps.enabled.has("secrets") ? { secrets: e.secrets } : {}),
    // pass the downloads registry only when `file-io` is on. The registry
    // exists per-session regardless (off-by-default state on SessionEntry),
    // but the action-window only consults it when the capability gate is
    // open so a server without `file-io` can never surface a downloads
    // block.
    ...(caps.enabled.has("file-io") ? { downloads: e.downloads } : {}),
  });

  // The five capability ports (actions / capture / storage / script / emulation)
  // are now folded into the engine's `SubstrateBundle` (RFC 0004 D1): the
  // Safari-vs-Playwright choice each selector used to make inline is the engine's
  // own concern, declared once in its `makeSubstrates(deps)`. The Playwright bundle
  // needs the host config the old `actionsFor`/`captureFor` closures closed over
  // (`ctxFor` for the ActionContext; `describeTarget` + the screenshot `save` sink
  // for capture). These deps close over THIS server's boundary — `ctxFor` carries
  // the server's originPolicy / config.testAttributes / caps gating, `save` writes
  // under the server's `workspace.root` — so the composition root threads its OWN
  // per-server set at the `makeSubstrates(deps)` call site (a closure-owned local,
  // NEVER a module-global, so a second `createServer()` in the same process can
  // never overwrite this server's substrate deps). The five host ports then resolve
  // through the bundle keyed on `e.session.engine`, byte-identical to the pre-fold
  // closures.
  const serverSubstrateDeps: SubstrateDeps = {
    ctxFor,
    describeTarget,
    save: (buf, args) => screenshotSave(buf, workspace.root, args),
    secretsFor: (e) => (caps.enabled.has("secrets") ? e.secrets : undefined),
    nativeSecretsFor: nativeSecretsServerFor(caps, confirmCtxFor),
  };
  const substratesFor = (e: SessionEntry): SubstrateBundle =>
    engineEntry(e.session.engine).makeSubstrates(serverSubstrateDeps);
  const actionsFor = (e: SessionEntry): ActionSubstrate => substratesFor(e).actions(e);
  const captureFor = (e: SessionEntry): CaptureSubstrate => substratesFor(e).capture(e);
  const storageFor = (e: SessionEntry): StorageSubstrate => substratesFor(e).storage(e);
  const scriptFor = (e: SessionEntry): ScriptSubstrate => substratesFor(e).script(e);
  const emulationFor = (e: SessionEntry): EmulationSubstrate => substratesFor(e).emulation(e);
  const targetFor = (e: SessionEntry): TargetSubstrate => substratesFor(e).target(e);
  const elementFor = (e: SessionEntry): ElementSubstrate => substratesFor(e).element(e);

  // The egress-masking chokepoint (RFC 0004 P3 / D4). The `secrets`-capability
  // decision is made ONCE here: a `secrets`-off server hands every sink a
  // sanitiser holding a null registry (URL-sanitisation still applies; deep/text
  // secrets-masking is a no-op) — byte-identical to the prior per-sink
  // `caps.enabled.has("secrets") ? e.secrets.applyMaskDeep(x) : x` hand-call.
  const egressFor = (e: SessionEntry): EgressSanitiser =>
    new EgressSanitiser(caps.enabled.has("secrets") ? e.secrets : null);

  // resolve the effective anti-wedge deadline for a call —
  // per-call `timeoutMs` over config `actionTimeoutMs` over the 5000 default,
  // clamped to [1, 3_600_000]. `warning` is non-empty when the caller asked
  // for an over-ceiling (insane) value.
  const cfgActionTimeout = (): number => {
    const v = configStore.resolve().actionTimeoutMs;
    return typeof v === "number" && v > 0 ? v : DEFAULT_ACTION_TIMEOUT_MS;
  };
  const actionTimeout = (args: { timeoutMs?: number }): { ms: number; warning?: string } =>
    clampTimeout(args.timeoutMs, cfgActionTimeout());

  // The post-dispatch OBSERVATION pipeline — the wedge / metrics / diagnostics
  // noters `register`'s wrapper threads each result through, plus the
  // `isWedgeTracked` predicate it consults at registration. Extracted to
  // `host-observation.ts` so `buildHost` stays a lean pure assembler; injected
  // here with the two stores those closures read (`registry` peeked never
  // created from; the `diagnostics` JSONL recorder). Behaviour is byte-identical
  // to the prior inline closures — `noteMetrics` / `noteDiagnostics` keep their
  // host-exposed signatures so the plugin runtime reuses them unchanged.
  const {
    noteWedgeOutcome,
    noteMetrics,
    noteDiagnostics,
    noteReplayCall,
    noteReplayResult,
    isWedgeTracked,
  } = buildObservation({
    registry,
    diagnostics,
  });

  // Wrapper that preserves the inner handler's parameter type for typechecking
  // (destructuring inside each registration still works) but stores a
  // type-erased copy for `batch` dispatch. Page-exercising tools additionally
  // route their result through the wedge tracker; every tool is timed +
  // counted on the session's per-session metrics rollup. When the
  // `diagnostics` capability is on, each dispatch ALSO lands as a JSONL
  // record under $BROWX_WORKSPACE/diagnostics/<sessionId>/<ISO>.jsonl;
  // when off, the recorder is a zero-overhead gate check (no allocations,
  // no file IO).
  // Derived (RFC 0004 P2). Both are populated by `register` from the colocated
  // `{ batchable }` / `{ capability, deep, inputSchema }` metadata each tool
  // declares, so a tool's batchability, capability, deepness, and SDK type all
  // trace back to its one registration call. `BATCH_ALLOWED_TOOLS` replaces the
  // hand-maintained 71-entry literal; `await_human`, `batch`, the recording
  // controls and the config mutators simply never declare `{ batchable: true }`,
  // so they are excluded by construction rather than by an omission a human had
  // to remember. The host exposes the batch set via `batchAllowedTools` and the
  // full registration table via `registrations` (read by the SDK tool-types
  // codegen, D7).
  const BATCH_ALLOWED_TOOLS = new Set<string>();
  const registrations = new Map<string, ToolRegistration>();
  // The registries a tool result is masked with, read per call.
  const liveRegistries = () => activeSecretRegistries(caps.enabled.has("secrets"), registry.list());

  // The pending-prompt hold reads sessions without opening them, and counts the
  // held calls in flight so await_human waits for them.
  const heldCalls: HeldCallDeps = {
    peek: (id) => registry.peek(id),
    list: () => registry.list(),
    calls: heldCallsFor(registry),
  };

  // The attached-session hold every held tool runs through. It is armed only
  // where a session can be attached and the hook is set, so any other server
  // resolves no session before its handler does.
  const hold: ByobHoldDeps = {
    armed: confirmHooks.has("byob_action") && !capabilityMissing("byob-attach", caps),
    entryFor,
    engineGate,
    confirmCtxFor,
    denyContent,
  };

  const register = <S extends z.ZodRawShape = Record<string, never>>(
    name: string,
    def: {
      description: string;
      inputSchema?: S;
      capability?: Capability;
      batchable?: boolean;
      deep?: boolean;
      byobConfirm?: boolean;
      humanHold?: boolean;
      byobPrecheck?: (args: z.infer<z.ZodObject<S>>, e: SessionEntry) => ToolResponse | null;
    },
    handler: (args: z.infer<z.ZodObject<S>>, ctx: ToolCallContext) => Promise<ToolResponse>,
  ): void => {
    // L8/L2: a tool name registers EXACTLY once. The derived central maps
    // (TOOL_CAPABILITY / BATCH_ALLOWED_TOOLS / DEEP_TOOLS) and `toolHandlers` all
    // key on `name`, so a duplicate registration would silently shadow the
    // handler AND desync the derived metadata from the live surface — the exact
    // single-source-of-truth break L2 forbids. Every core family registers
    // disjoint names (the registered-name freeze test pins the set), so this
    // holds; the invariant turns "names are unique" from a convention into an
    // asserted contract at the one seam every registration flows through.
    invariant(!registrations.has(name), `tool "${name}" registered twice`);
    // Colocated metadata → derived central maps (RFC 0004 P2 / D2). The
    // capability/deep facts feed the lower-layer registries; `batchable` feeds the
    // local batch allow-set; the whole record (incl. the zod schema) is kept for
    // the SDK tool-types codegen (D7). The capability gate then reads `TOOL_CAPABILITY`
    // (now derived from these declarations), so the assignment lives only here.
    if (def.capability !== undefined) declareToolCapability(name, def.capability);
    if (def.deep) declareDeepTool(name);
    if (def.batchable) BATCH_ALLOWED_TOOLS.add(name);
    registrations.set(name, {
      description: def.description,
      inputSchema: def.inputSchema,
      capability: def.capability,
      batchable: def.batchable,
      deep: def.deep,
      byobConfirm: def.byobConfirm,
      humanHold: def.humanHold,
    });
    const held = shouldHold(def.capability, def);
    const heldForHuman = humanHeld(def.capability, def);
    const tracked = isWedgeTracked(def.capability ?? "");
    const tracksInflight =
      Boolean(def.inputSchema && "session" in def.inputSchema) &&
      name !== "close_session" &&
      name !== "open_session";
    const wrapped = async (rawArgs: unknown, ctx: ToolCallContext = {}): Promise<ToolResponse> => {
      // Every caller reaches the handler through here: the MCP wire, `batch`, the
      // composing tools and the SDK transports. Only the wire parses before
      // dispatch, so the schema is applied again here for the rest. A tool whose
      // capability is off answers with its gate refusal whatever the arguments.
      const input = parseToolArgs(name, def.inputSchema, rawArgs);
      if (!input.ok) return (def.capability ? gateCheck(name) : null) ?? input.response;
      const args = input.args as z.infer<z.ZodObject<S>>;
      const startedAt = Date.now();
      // Emit action/call before the handler runs so a call that throws or
      // wedges still lands in the replay log. `noteReplayCall` is a no-op
      // when the session has no active recording, so the hot path stays cheap.
      noteReplayCall(name, args);
      // A tool that creates a session lazily can hit the `byob-attach` or the
      // held `ask-human` profile refusal inside the registry; each leaves here as
      // the same structured gate refusal `open_session` returns, for every tool
      // and for `batch` alike.
      // Before the handler: the tool's own capability, then the pending-prompt
      // hold, then the attached-session hold. A handler that forgot any of them
      // still gets all three, a call the capability refuses never reaches a
      // hold, and a call refused for a pending prompt never asks the person.
      const run = async (): Promise<ToolResponse> => {
        try {
          const gated = def.capability !== undefined ? gateCheck(name) : null;
          if (gated) return gated;
          // A held call counts as running from here until its handler returns,
          // so `await_human` never starts under it.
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
              ? await holdAttached(name, args, hold, precheck && ((e) => precheck(args, e)))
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
      // Tool output masks registered secrets: one pass over every text item,
      // before metrics, diagnostics and replay see the result.
      const inner = maskToolResponse(raw, liveRegistries());
      noteMetrics(name, args, inner, startedAt);
      noteDiagnostics(name, args, inner, startedAt);
      noteReplayResult(name, args, inner);
      return inner;
    };
    toolHandlers[name] = wrapped;
    // `toolHandlers` keeps the throwing form: composing tools (`batch`,
    // `act_and_*`) catch an inner tool's error themselves. Over MCP, a throw
    // would become SDK-built error text with no masking, so the callback the
    // server holds builds that same error result here and masks it. The same
    // callback is kept in `wireHandlers` for transports that serve handlers
    // themselves. The SDK passes the request's `extra` second; its `signal`
    // aborts when the client cancels the call, and reaches the handler so a
    // long wait (`await_human`) ends with it.
    const onWire = async (rawArgs: unknown, extra?: ToolCallContext): Promise<ToolResponse> => {
      try {
        return await wrapped(rawArgs, { signal: extra?.signal });
      } catch (err) {
        return maskedToolError(err, liveRegistries());
      }
    };
    if (wireHandlers) wireHandlers[name] = onWire;
    // The SDK's `registerTool` generic cannot relate its conditional-typed
    // callback to a still-generic `S`; widening the config's schema to a concrete
    // `ZodRawShape` lets that conditional resolve, so `wrapped` (whose args are
    // narrowed at the wire boundary above and whose result is a CallToolResult)
    // matches with no assertion.
    const sdkConfig: { description: string; inputSchema?: z.ZodRawShape } = def;
    server.registerTool(name, sdkConfig, onWire);
  };

  // ---------- action tools ----------

  const asActionResultText = async (p: Promise<unknown>) => {
    const r = await p;
    return jsonResult(r);
  };

  /** JSON envelope for the non-action families: stringify with `tokensEstimate`. */
  const okText = (body: Record<string, unknown>) => jsonResultWithEstimate(body);

  /** Same shape for an `ok:false` rejection so callers see a uniform envelope. */
  const errText = (tool: string, err: unknown): TextResponse =>
    jsonResultWithEstimate(failureResult(err, { tool }));

  // The composition seam: bundle the shared state + helper closures into one
  // host and hand it to each per-family tool module. createServer stays the
  // registry composition root; the register() blocks live under src/tools/.
  const host: ToolHost = {
    register,
    entryFor,
    gateCheck,
    engineGate,
    subInterfaceGate,
    confirmCtxFor,
    ctxFor,
    workspace,
    navigateExtraSchemes,
    denyContent,
    asActionResultText,
    okText,
    errText,
    asTarget,
    hintFromTarget,
    actionTimeout,
    cfgActionTimeout,
    actionsFor,
    captureFor,
    storageFor,
    scriptFor,
    emulationFor,
    targetFor,
    elementFor,
    egressFor,
    caps,
    config,
    configStore,
    resolvedConfig,
    startOptions,
    z,
    toolHandlers,
    batchAllowedTools: BATCH_ALLOWED_TOOLS,
    registrations,
    registry,
    diagnostics,
    approvals,
    credentialsResolved,
    noteMetrics,
    noteDiagnostics,
    // `pluginRecords` is assigned after the host literal is built (plugin
    // runtime starts later); expose it lazily so get_config sees the live set.
    get pluginRecords() {
      return pluginRecords();
    },
  };

  return host;
}
