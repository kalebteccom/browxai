import { z } from "zod";
import { engineEntry, type SubstrateBundle, type SubstrateDeps } from "../engine/registry.js";
import { declareDeepTool } from "../engine/tool-gate.js";
import type { ActionSubstrate } from "../page/action-substrate.js";
import type { ActionContext } from "../page/actionresult.js";
import type { CaptureSubstrate } from "../page/capture-substrate.js";
import type { ElementSubstrate } from "../page/element-substrate.js";
import type { EmulationSubstrate } from "../page/emulation-substrate.js";
import { screenshotSave } from "../page/screenshot-save.js";
import type { ScriptSubstrate } from "../page/script-substrate.js";
import type { StorageSubstrate } from "../page/storage-substrate.js";
import type { TargetSubstrate } from "../page/target-substrate.js";
import type { SessionEntry } from "../session/registry.js";
import { isRunningInMacosApp } from "../util/app-context.js";
import {
  capabilityMissing,
  capabilityOffReason,
  declareToolCapability,
  isToolEnabled,
  toolCapabilityMap,
  type Capability,
} from "../util/capabilities.js";
import { clampTimeout, DEFAULT_ACTION_TIMEOUT_MS } from "../util/deadline.js";
import { EgressSanitiser } from "../util/egress-sanitiser.js";
import { invariant } from "../util/invariant.js";
import type { ByobHoldDeps } from "./byob-hold.js";
import { capabilityDisabledHint } from "./capability-hint.js";
import {
  asActionResultText,
  buildActionContext,
  checkEngineGate,
  checkSubInterfaceGate,
  createEntryResolver,
  createWrappedToolHandlers,
  denyConfirmContent,
  errText,
  hintFromTarget,
  okText,
  type DispatchRuntime,
  type HostDeps,
  type RegisterToolDef,
} from "./host-build-helpers.js";
import { activeSecretRegistries } from "./host-egress-mask.js";
import { buildObservation } from "./host-observation.js";
import type { ToolCallContext, ToolHost, ToolRegistration, ToolResponse } from "./host.js";
import { heldCallsFor, type HeldCallDeps } from "./human-hold-inflight.js";
import { jsonResult } from "./json-result.js";
import { nativeSecretsServerFor } from "./native-secret-hold.js";

export type { HostDeps };

/**
 * The composition heart: assemble the shared helper closures + the `ToolHost`
 * literal `createServer` hands to each `registerXxxTools(host)` module. Every
 * closure body is behaviorally identical to the inline `createServer` version;
 * the createServer locals arrive through `deps`. The post-dispatch observation
 * pipeline is built by `buildObservation`, and pure dispatch/context helpers
 * live in `host-build-helpers.ts`, so this assembler stays lean.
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
    hasInteractiveConfirmHost,
  } = deps;
  const runningInApp = deps.runningInApp ?? isRunningInMacosApp();

  const entryFor = createEntryResolver(registry);

  // The hold follows the session, so one server can run a managed session
  // beside an attached one and ask only on the attached one.
  const confirmCtxFor = (e: SessionEntry) => ({
    hooks: confirmHooks,
    policy: originPolicy,
    bridge: e.bridge,
    isByob: e.mode === "attached",
    approvals,
    sessionId: e.id,
    ...(hasInteractiveConfirmHost ? { hasInteractiveConfirmHost } : {}),
  });

  /** Structured refusal shape shared by `gateCheck`'s primary and compound
   *  arms; the classifier keys on `requiredCapability` regardless of which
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

  /** Disabled-tool early-return shape. Centralised here so tool files never
   *  touch `caps.enabled` themselves: one gate, one refusal shape, one audit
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

  const engineGate = checkEngineGate;
  const subInterfaceGate = checkSubInterfaceGate;
  const denyContent = denyConfirmContent;

  const ctxFor = (e: SessionEntry): ActionContext =>
    buildActionContext(e, {
      testAttributes: config.testAttributes,
      originPolicy,
      secretsEnabled: caps.enabled.has("secrets"),
      fileIoEnabled: caps.enabled.has("file-io"),
    });

  // The capability ports are folded into the engine's `SubstrateBundle`
  // (RFC 0004 D1). Each server threads its own closure-owned `SubstrateDeps`
  // so multiple `createServer()` instances in one process never interfere.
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

  // The egress-masking chokepoint (RFC 0004 P3 / D4).
  const egressFor = (e: SessionEntry): EgressSanitiser =>
    new EgressSanitiser(caps.enabled.has("secrets") ? e.secrets : null);

  // Resolve the effective anti-wedge deadline for a call: per-call `timeoutMs`
  // over config `actionTimeoutMs` over the 5000 default, clamped to [1, 3_600_000].
  const cfgActionTimeout = (): number => {
    const v = configStore.resolve().actionTimeoutMs;
    return typeof v === "number" && v > 0 ? v : DEFAULT_ACTION_TIMEOUT_MS;
  };
  const actionTimeout = (args: { timeoutMs?: number }): { ms: number; warning?: string } =>
    clampTimeout(args.timeoutMs, cfgActionTimeout());

  const observation = buildObservation({
    registry,
    diagnostics,
  });

  // Derived (RFC 0004 P2): populated by `register` from colocated metadata.
  const BATCH_ALLOWED_TOOLS = new Set<string>();
  const registrations = new Map<string, ToolRegistration>();
  const liveRegistries = () => activeSecretRegistries(caps.enabled.has("secrets"), registry.list());

  const heldCalls: HeldCallDeps = {
    peek: (id) => registry.peek(id),
    list: () => registry.list(),
    calls: heldCallsFor(registry),
  };

  const hold: ByobHoldDeps = {
    armed: confirmHooks.has("byob_action") && !capabilityMissing("byob-attach", caps),
    entryFor,
    engineGate,
    confirmCtxFor,
    denyContent,
  };

  const dispatchRuntime: DispatchRuntime = {
    gateCheck,
    heldCalls,
    hold,
    registry,
    liveRegistries,
    observation,
  };

  const register = <S extends z.ZodRawShape = Record<string, never>>(
    name: string,
    def: RegisterToolDef<S>,
    handler: (args: z.infer<z.ZodObject<S>>, ctx: ToolCallContext) => Promise<ToolResponse>,
  ): void => {
    // L8/L2: a tool name registers EXACTLY once so derived metadata never desyncs.
    invariant(!registrations.has(name), `tool "${name}" registered twice`);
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
    const { wrapped, onWire } = createWrappedToolHandlers(name, def, handler, dispatchRuntime);
    toolHandlers[name] = wrapped;
    if (wireHandlers) wireHandlers[name] = onWire;
    const sdkConfig: { description: string; inputSchema?: z.ZodRawShape } = def;
    server.registerTool(name, sdkConfig, onWire);
  };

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
    noteMetrics: observation.noteMetrics,
    noteDiagnostics: observation.noteDiagnostics,
    get pluginRecords() {
      return pluginRecords();
    },
  };

  return host;
}
