// MCP server wiring. Tools are registered here; their implementations live in
// page/* and helper/*. stdout is the MCP channel — all logging goes via util/logging.ts.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { type EngineKind, warnAndroidDeviceTarget, warnIosDeviceTarget } from "./engine/index.js";
import { engineIsAttachOnly } from "./engine/registry.js";
import { type SessionMode } from "./session/registry.js";
import { warnSandboxAtServerStart } from "./tools/sandbox-start.js";
import { resolveCredentialsProvider } from "./util/credentials.js";
import { resolveConfig } from "./util/config.js";
import { resolveWorkspace } from "./util/workspace.js";
import {
  DiagnosticsRecorder,
  prepareDiagnosticsRoot,
  resolveRetentionDays,
} from "./util/diagnostics.js";
import { ConfigStore, resolvedToEnv } from "./util/config-store.js";
import {
  resolveCapabilities,
  resolveConfirmHooks,
  confirmHookWarnings,
  CAPABILITY_WARNINGS,
  capabilitiesAssignment,
} from "./util/capabilities.js";
import type { PluginRecord } from "./plugin/types.js";
import { resolveOriginPolicy, describePolicy } from "./policy/origin.js";
import { resolveEgressPolicy } from "./policy/egress-policy.js";
import { resolveNavigateExtraSchemes } from "./policy/navigation-scheme.js";
import { ApprovalStore } from "./policy/confirm.js";
import { openServerOperatorChannel } from "./helper/operator-channel.js";
import { log } from "./util/logging.js";
import { PACKAGE_VERSION } from "./util/version.js";
import type { ToolRegistration, ToolResponse, WireHandler } from "./tools/host.js";
import { buildHost } from "./tools/host-build.js";
import { installLogMask } from "./tools/host-egress-mask.js";
import { registerActionTools } from "./tools/action-tools.js";
import { registerReadObserveDomTools } from "./tools/read-observe-dom-tools.js";
import { registerReadObserveExtractTools } from "./tools/read-observe-extract-tools.js";
import { registerReadObserveVerifyTools } from "./tools/read-observe-verify-tools.js";
import { registerReadObserveCaptureTools } from "./tools/read-observe-capture-tools.js";
import { registerReadObserveBufferTools } from "./tools/read-observe-buffer-tools.js";
import { registerReadObserveWatchTools } from "./tools/read-observe-watch-tools.js";
import { registerReadObserveNetworkTools } from "./tools/read-observe-network-tools.js";
import { registerGestureNetworkTools } from "./tools/gesture-network-tools.js";
import { registerDeepPerfTools } from "./tools/deep-perf-tools.js";
import { registerDeepCoverageTools } from "./tools/deep-coverage-tools.js";
import { registerDeepDeterminismTools } from "./tools/deep-determinism-tools.js";
import { registerCaptureReportMarksTools } from "./tools/capture-report-marks-tools.js";
import { registerCaptureReportDiagnosticsTools } from "./tools/capture-report-diagnostics-tools.js";
import { registerCaptureReportUploadTools } from "./tools/capture-report-upload-tools.js";
import { registerCaptureReportExportTools } from "./tools/capture-report-export-tools.js";
import { registerCaptureReportElementExportTools } from "./tools/capture-report-element-export-tools.js";
import { registerCanvasTools } from "./tools/canvas-tools.js";
import { registerStorageTools } from "./tools/storage-tools.js";
import { registerFormsRecordingTools } from "./tools/forms-recording-tools.js";
import { registerSessionPolicyTools } from "./tools/session-policy-tools.js";
import { registerSessionProfileTools } from "./tools/session-profile-tools.js";
import { registerDeviceEmulationTools } from "./tools/device-emulation-tools.js";
import { registerLiveEmulationTools } from "./tools/live-emulation-tools.js";
import { embedderConfig, registerConfigApprovalTools } from "./tools/config-approval-tools.js";
import { registerSecretsCaptchaTools } from "./tools/secrets-captcha-tools.js";
import { registerInputTools } from "./tools/input-tools.js";
import { registerExtensionsBatchTools } from "./tools/extensions-batch-tools.js";
import { registerNativeDeviceTools } from "./tools/native-device-tools.js";
import { registerDesktopTools } from "./tools/desktop-tools.js";
import { wirePluginRuntime } from "./tools/plugin-runtime.js";
import { buildSessionRegistry } from "./tools/session-registry.js";
import type { StartOptions } from "./tools/start-options.js";
// RFC 0004 P2 / D1 (SECURITY-CRITICAL): importing the tool-metadata bootstrap is a
// side effect that EAGERLY populates the derived `TOOL_CAPABILITY` / `DEEP_TOOLS`
// maps. `createServer` calls `resolveCapabilities` BEFORE its own tool
// registrations run; this import guarantees the maps are already populated at that
// point (and that the gate's fail-safe never trips for a server-built process),
// independent of whether the consumer reached us via the package entry.
import "./tools/tool-metadata.js";
// Shared input-schema fragments live in a leaf module so the per-family tool
// modules and this composition root depend on them without an import cycle.
import { SESSION_ARG, TIMEOUT_ARG, ACTION_OPTS, REF_OR_SELECTOR } from "./tools/schemas.js";
// Target-resolution domain helpers extracted to a leaf module so this file stays
// pure composition/wiring; `buildHost` threads them onto the shared ToolHost.
import { describeTarget, asTarget } from "./tools/target-resolve.js";
import { docsUrl } from "./util/docs-links.js";
import { listingTransportFor } from "./transport/listing-trim.js";
import { createToolListing, type ToolListing } from "./util/tool-list.js";
import { isCoreSetProfile, type ToolProfile } from "./util/tool-profile.js";
import { registerToolCatalogTool } from "./tools/tool-catalog-tools.js";

export const NAME = "browxai";
// Derived from package.json — see src/util/version.ts. Never hand-bump.
export const VERSION = PACKAGE_VERSION;

export type { StartOptions };

// Re-exported (imported at the top with the other tool modules) to preserve the
// existing public surface — the definitions now live in `tools/schemas`.
export { SESSION_ARG, TIMEOUT_ARG, ACTION_OPTS, REF_OR_SELECTOR };

export async function createServer(opts: StartOptions = {}): Promise<{
  /** Connects the server. Without an argument it serves stdio; a caller that
   *  drives the server over another transport (an in-memory pair in a test)
   *  passes one, and it gets the same `tools/list` handling. */
  start: (transport?: Transport) => Promise<void>;
  shutdown: () => Promise<void>;
  /** How many sessions are open now. */
  openSessions: () => number;
  /** Reap sessions idle for at least `idleMs` ms (skipping any with in-flight calls). */
  reapIdleSessions: (idleMs: number) => Promise<string[]>;
  /** Whether `tools/list` reports this tool under the `toolList` and `toolProfile`
   *  settings. A tool is left out when `toolList` is `enabled` (the default) and its
   *  capability is off, or when `toolProfile` narrows the listing. */
  isToolListed: (tool: string) => boolean;
  /** `tool_catalog` loads: which tools a load added, and a subscription to each load
   *  that changed the listing (it returns an unsubscribe). */
  toolLoads: Pick<ToolListing, "isLoaded" | "onChange">;
  /** The resolved `toolProfile` active for this server process. */
  toolProfile: ToolProfile;
  /** Each core tool's registered description, capability and schema (no plugin tools). */
  registrations: ReadonlyMap<string, ToolRegistration>;
  /** Programmatic in-process driving seam: the registered MCP tool handlers,
   *  keyed by tool name, each returning the same `{ content: [...] }` shape an
   *  MCP call would. Used by the headless-CI keystone (and any embedder that
   *  wants to drive the surface without the stdio transport). */
  handlers: Record<string, (args: unknown) => Promise<ToolResponse>>;
  /** The handlers as served on the wire: a thrown error becomes a masked error result. */
  wireHandlers: Record<string, WireHandler>;
}> {
  // config flows through the browxai-managed ConfigStore (precedence
  // defaults < env(legacy) < user < project < session). The existing env-driven
  // resolvers consume the *resolved* chain re-expressed as an env shape, so
  // precedence is centralised in the store without rewriting each resolver.
  const workspace = resolveWorkspace();
  // Validate (and create 0700) BROWX_DEFAULT_PROFILE up front, so a bad value
  // fails the start instead of the first browser call.
  if (process.env.BROWX_DEFAULT_PROFILE?.trim()) workspace.defaultProfile();
  const configStore = new ConfigStore(workspace.root, process.env, embedderConfig(opts.config));
  const resolvedConfig = configStore.resolve();
  const cfgEnv = resolvedToEnv(resolvedConfig);
  const config = resolveConfig(cfgEnv);
  // Which tools `tools/list` reports. Read once, like capabilities.
  const toolListMode = resolvedConfig.toolList ?? "enabled";
  const toolProfile = resolvedConfig.toolProfile ?? "full";
  // approvals are session-independent policy state — server-level.
  const approvals = new ApprovalStore();
  //  policy: capabilities, confirm-required hooks, origin allow/blocklist.
  const savedCaps = { ...resolveCapabilities(cfgEnv), sources: configStore.capabilitySources() };
  // The daemon's answer channel, decided by the start-time ceiling. Reads and
  // removes its two environment variables, and throws on an unsafe socket.
  const { operator, caps } = openServerOperatorChannel(savedCaps, configStore.capabilityCeiling());
  const listing = createToolListing(toolListMode, caps, toolProfile);
  const confirmHooks = resolveConfirmHooks(cfgEnv);
  const originPolicy = resolveOriginPolicy(cfgEnv);
  // From the process environment, never the config store: no saved layer adds a scheme.
  const navigateExtraSchemes = resolveNavigateExtraSchemes(process.env);
  const isByob = !!opts.attachCdp;
  log.info("policy", {
    capabilities: [...caps.enabled],
    confirmHooks: [...confirmHooks],
    origins: describePolicy(originPolicy),
    navigateExtraSchemes: [...navigateExtraSchemes],
  });
  for (const w of [...caps.warnings, ...confirmHookWarnings(confirmHooks)]) log.warn(w);
  if (toolListMode === "enabled")
    log.info(
      "toolList is enabled (default): tools/list omits tools whose capability is off. Set toolList to all to list them. Calling one by name still returns its refusal and hint.",
    );
  if (isCoreSetProfile(toolProfile))
    log.info(
      `toolProfile is ${toolProfile}: tools/list reports the core tools, plugin tools and tool_catalog. Every other tool stays callable by name; tool_catalog names them.`,
    );
  if (configStore.readonly)
    log.info(
      "BROWX_CONFIG_READONLY is set; set_config, reset_config and approve_actions are not registered",
    );
  const loosened = configStore.policyAdjustments().filter((k) => k !== "capabilities");
  if (loosened.length)
    log.warn(
      `the saved config asks for looser policy than the server's environment allows (${loosened.join(", ")}); ` +
        "a saved layer can only tighten these keys, so the environment's values hold. See " +
        docsUrl.threatModelConfiguring +
        ".",
    );
  const droppedCaps = configStore.droppedCapabilities();
  if (droppedCaps.length)
    log.warn(
      `the saved config names capabilities beyond BROWX_CAPABILITIES (${droppedCaps.join(", ")}); ` +
        "a saved list can only narrow the start-time set, so they stay off. Set them in BROWX_CAPABILITIES to enable them.",
    );
  // Credentials provider: resolved once at server start. The provider object
  // is constructed even when the capability is off so per-deployment config
  // validation (unknown provider name → warn) happens up front. Per-call
  // failures (missing CLI binary, missing seed, etc.) surface as structured
  // refusals on the tool result — never crash startup.
  const credentialsResolved = resolveCredentialsProvider(cfgEnv);
  for (const w of credentialsResolved.config.warnings) log.warn(w);
  // diagnostics recorder gate + retention window. Resolved up front so both the
  // loud one-time warning (rendered from the table below) and the recorder
  // construction read the same values; the `enabled` flag gates every actual
  // side-effect. OFF → zero allocations beyond a gate check on every tool call.
  const diagnosticsEnabled = caps.enabled.has("diagnostics");
  const diagRetentionDays = resolveRetentionDays(cfgEnv);
  // Loud one-time warnings for every ENABLED off-by-default capability, driven
  // by the CAPABILITY_WARNINGS data table (src/util/capabilities.ts) so this
  // composition root stays wiring-only. The table is ordered; iterating it
  // preserves the emission order and the set of capabilities that warn. The
  // two dynamic rows (credentials provider, diagnostics retention)
  // render from the runtime context.
  for (const { capability, message } of CAPABILITY_WARNINGS) {
    if (!caps.enabled.has(capability)) continue;
    const text =
      typeof message === "function"
        ? message({
            credentialsProvider: credentialsResolved.config.provider,
            diagnosticsRetentionDays: diagRetentionDays,
          })
        : message;
    log.warn(text);
    if (capability === "native-device") {
      warnIosDeviceTarget();
      warnAndroidDeviceTarget();
    }
  }
  if (diagnosticsEnabled) prepareDiagnosticsRoot(workspace.root, diagRetentionDays);
  const diagnostics = new DiagnosticsRecorder({
    enabled: diagnosticsEnabled,
    workspaceRoot: workspace.root,
    retentionDays: diagRetentionDays,
  });
  if (resolvedConfig.disableWebSecurity)
    log.warn(
      "disableWebSecurity is ENABLED: managed and incognito sessions launch with --disable-web-security, which turns off the same-origin policy (SOP) and CORS. Use it only against test or dev sites. Unset BROWX_DISABLE_WEB_SECURITY to turn it off.",
    );
  if (process.env.BROWX_EXTRACT_STRICT === "1")
    log.warn(
      "BROWX_EXTRACT_STRICT=1 — extract() unknown-`x-browx-source`-key warnings are PROMOTED to hard `ok:false` invalid-schema rejections (v0.2.2's partialMisses-only behavior is bypassed). The integer→number coerce and array-`selector`-as-`collection` alias are NOT promoted; only typo-like unknown-key diagnostics are.",
    );
  if (isByob && !caps.enabled.has("byob-attach"))
    log.warn(
      "BROWX_ATTACH_CDP is set but the `byob-attach` capability is disabled, so every attached session will be refused. Add `byob-attach` to BROWX_CAPABILITIES, keeping the defaults in the list " +
        `(${capabilitiesAssignment("byob-attach")}).`,
    );

  // per-session state lives in the SessionRegistry. The "default"
  // session is created lazily on the first browser-touching tool call — so
  // list_tools / discovery still don't launch a browser, and every existing
  // caller that omits `session` keeps working unchanged.
  // The engine every session this server opens runs on. Defaults to chromium;
  // firefox + webkit + android + safari + electron are also wired (the launch
  // path drives each via its adapter). A future-declared engine without an
  // adapter is rejected (engine-not-yet-supported) — there is no silent fallback
  // to chromium.
  const serverEngine: EngineKind = opts.browserType ?? "chromium";
  // The server-level launch mode: BYOB when BROWX_ATTACH_CDP is set, else
  // persistent. An ATTACH-ONLY engine defaults to "attached" regardless —
  // android (the user's real Chrome-on-Android, discovered over adb) and electron
  // (a desktop app the operator launched with a debugging port). Which engines
  // those are is the engine layer's fact, read through `engineIsAttachOnly`, so
  // this line stays engine-agnostic. This is the default a lazily-created session
  // inherits; an explicit open_session can override per id.
  const serverDefaultMode: SessionMode =
    engineIsAttachOnly(serverEngine) || opts.attachCdp ? "attached" : "persistent";
  warnSandboxAtServerStart(resolvedConfig, opts, serverEngine, serverDefaultMode);
  const registry = buildSessionRegistry({
    opts,
    resolvedConfig,
    configStore,
    caps,
    workspace,
    serverEngine,
    serverDefaultMode,
    operator,
    approvals,
    // Env-only, like the scheme list: the private-network switch and the hosts let through.
    egressPolicy: resolveEgressPolicy(process.env),
  });
  const removeLogMask = installLogMask(caps.enabled.has("secrets"), registry);

  const server = new McpServer({ name: NAME, version: VERSION }, { capabilities: { tools: {} } });

  // An initialized MCP client (or `browxai serve --socket` daemon) without a TTY
  // stderr cannot answer a DevTools confirm ticket during an in-flight call, and
  // browxai does not yet implement MCP `elicitInput`. In-process callers such as
  // keystone tests never complete `initialize`, so they keep the DevTools path.
  const hasInteractiveConfirmHost = (): boolean =>
    (!server.server.getClientVersion() && !opts.daemonSocket) || process.stderr.isTTY === true;

  // Side-table of handler functions, populated as we register each tool. Lets
  // the `batch` tool dispatch a whitelist of inner calls without going through
  // the MCP transport. Each handler accepts the inner tool's args and returns
  // the same `{ content: [...] }` shape an MCP call would. `ToolResponse` is the
  // shared seam type (src/tools/host.ts) so extracted tool modules and the
  // composition root agree on the envelope.
  const toolHandlers: Record<string, (args: unknown) => Promise<ToolResponse>> = {};
  const wireHandlers: Record<string, WireHandler> = {};

  // populated AFTER every core tool registration when the plugin
  // runtime fires. Declared here so `get_config({scope:"resolved"})` can
  // reference it via closure (registered before plugin loading runs).
  let pluginRecords: ReadonlyArray<PluginRecord> = [];

  // The composition seam: bundle the shared state + helper closures into one
  // host and hand it to each per-family tool module. createServer stays the
  // registry composition root; the closures + host literal live in buildHost.
  const host = buildHost({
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
    pluginRecords: () => pluginRecords,
    startOptions: opts,
    describeTarget,
    asTarget,
    hasInteractiveConfirmHost,
  });

  registerReadObserveDomTools(host);
  registerReadObserveExtractTools(host);
  registerReadObserveVerifyTools(host);
  registerReadObserveCaptureTools(host);
  registerReadObserveBufferTools(host);
  registerReadObserveWatchTools(host);
  registerReadObserveNetworkTools(host);
  registerActionTools(host);
  registerGestureNetworkTools(host);
  registerDeepPerfTools(host);
  registerDeepCoverageTools(host);
  registerDeepDeterminismTools(host);
  registerCaptureReportMarksTools(host);
  registerCaptureReportDiagnosticsTools(host);
  registerCaptureReportUploadTools(host);
  registerCaptureReportExportTools(host);
  registerCaptureReportElementExportTools(host);
  registerCanvasTools(host);
  registerStorageTools(host);
  registerFormsRecordingTools(host);
  registerSessionPolicyTools(host);
  registerSessionProfileTools(host);
  registerDeviceEmulationTools(host);
  registerLiveEmulationTools(host);
  registerConfigApprovalTools(host);
  registerSecretsCaptchaTools(host);
  registerInputTools(host);

  // The extensions + batch/compound-primitive family registers through the
  // shared ToolHost seam. It MUST run before the coreToolNames capture below
  // so its tools count as core (plugin runtime loads last).
  registerExtensionsBatchTools(host);
  registerNativeDeviceTools(host);
  registerDesktopTools(host);

  // Plugin runtime wiring — the LAST registration step, run after every core
  // `register*Tools(host)` call so the `coreToolNames` snapshot taken inside
  // counts the full core surface as "core" and plugins load on top of it.
  // Returns the loaded records; assigning them to the createServer `let`
  // keeps `get_config` reporting the live enabled-plugin set via the host
  // getter.
  pluginRecords = await wirePluginRuntime(host, {
    server,
    noteMetrics: host.noteMetrics,
    noteDiagnostics: host.noteDiagnostics,
    listing,
  });

  // The discovery tool registers last, so it sees plugin tools too. The `full`
  // profile lists everything, so it does not register there.
  if (isCoreSetProfile(toolProfile)) registerToolCatalogTool(host, listing, toolProfile, server);

  return {
    start: async (inner?: Transport) => {
      await server.connect(listingTransportFor(listing, inner));
      log.info(inner ? "MCP server up" : "MCP server up on stdio");
    },
    shutdown: async () => {
      await registry.closeAll();
      operator?.close();
      await server.close().catch(() => undefined);
      removeLogMask();
    },
    openSessions: () => registry.list().filter((e) => !e.dead).length,
    reapIdleSessions: (idleMs: number) => registry.closeMatching({ idleMs }),
    isToolListed: listing.isListed,
    toolLoads: listing,
    toolProfile,
    registrations: host.registrations,
    handlers: toolHandlers,
    wireHandlers,
  };
}
