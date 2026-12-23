import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";

import { startPluginRuntime } from "../plugin/runtime.js";
import { toToolInput, type ToolInput } from "../plugin/input-schema.js";
import type {
  PluginInputSchema,
  PluginRecord,
  PluginToolHandler,
  PluginToolResponse,
} from "../plugin/types.js";
import { RUNTIME_API_VERSION } from "../plugin/manifest.js";
import { capabilityOffReason, type Capability } from "../util/capabilities.js";
import { isRunningInMacosApp } from "../util/app-context.js";
import { log } from "../util/logging.js";
import type { ToolHost, ToolResponse } from "./host.js";
import { capabilityDisabledHint } from "./capability-hint.js";
import { HUMAN_HOLD_CAPABILITIES } from "./human-hold.js";
import { enterHeldCall, heldCallsFor, type HeldCallDeps } from "./human-hold-inflight.js";
import { activeSecretRegistries, maskToolResponse } from "./host-egress-mask.js";
import { docsUrl } from "../util/docs-links.js";
import { errorResult, jsonResult, type TextResponse } from "./json-result.js";

/** The createServer-owned pieces the plugin runtime needs that the shared
 *  `ToolHost` doesn't surface: the raw MCP server (for plugin-tool
 *  registration) and the per-dispatch metrics/diagnostics noters (plugin tools
 *  ride the same accounting path as core tools, minus the wedge tracker). */
export interface PluginRuntimeDeps {
  server: McpServer;
  noteMetrics: (toolName: string, args: unknown, res: ToolResponse, startedAt: number) => void;
  noteDiagnostics: (toolName: string, args: unknown, res: ToolResponse, startedAt: number) => void;
  /** Told the capabilities each plugin tool declared, so the default `toolList: "enabled"`
   *  listing can leave out the plugin tools the server cannot run. */
  notePluginTool?: (toolName: string, capabilities: readonly Capability[]) => void;
  /** Override app-context detection for capability hints. Defaults to `isRunningInMacosApp()`. */
  runningInApp?: boolean;
}

/** The capability each plugin-info MCP tool gates under (both `read` — they are
 *  pure-read introspection over the loaded-plugin set). The SINGLE SOURCE for
 *  these two rows: `wirePluginRuntime`'s `register` calls read it (colocated
 *  metadata, RFC 0004 P2), and the metadata-collector bootstrap
 *  (`tool-metadata.ts`) reads it to derive the rows WITHOUT running the async
 *  plugin loader. Keyed by tool name. */
export const PLUGIN_INFO_TOOL_CAPABILITY: Readonly<Record<string, Capability>> = {
  plugins_list: "read",
  plugins_info: "read",
};

/** Name every non-first-party plugin whose entry module was imported, with the
 *  capabilities it declared. One that failed to load is named too, since its code
 *  may have run. Plugins run in-process with full Node access and the runtime gates
 *  every trust tier identically, so this is the operator's only unprompted
 *  notice that third-party code is now inside the server process. */
export function warnNonFirstPartyPlugins(imported: ReadonlyArray<PluginRecord>): void {
  const outside = imported.filter((p) => p.manifest.trust !== "kalebtec");
  if (outside.length === 0) return;
  const lines = outside.map((p) => {
    const caps = p.declaredCapabilities.length
      ? p.declaredCapabilities.join(", ")
      : "none declared";
    return `  - ${p.manifest.name}@${p.manifest.version} [${p.manifest.trust}] capabilities: ${caps}${p.status === "loaded" ? "" : " (failed to load, but its code may have run)"}`;
  });
  log.warn(
    `${outside.length} non-first-party plugin(s) loaded in-process with full Node access:\n` +
      `${lines.join("\n")}\n` +
      "browxai does not sandbox plugins and gates every trust tier the same way, so a declared " +
      "capability list is disclosure only. Audit with `plugins_list`. See " +
      docsUrl.pluginGovernance +
      ".",
  );
}

/**
 * Plugin runtime wiring — the LAST step of `createServer`, run after every core
 * `register*Tools(host)` call so the `coreToolNames` snapshot below counts the
 * full core surface as "core" and plugins load on top of it.
 *
 * Plugins are loaded ONCE here. Cycle detection is fatal; everything else
 * (capability mismatch, missing dep, malformed manifest, load-time exception)
 * downgrades the affected plugin to a non-`loaded` status and surfaces on
 * `plugins_list`. `set_config({plugins})` persists into the config store but
 * takes effect on NEXT server restart — mirroring the capability lifecycle.
 *
 * Returns the loaded `PluginRecord[]`; `createServer` assigns it to the
 * `pluginRecords` local that `get_config` reports the live enabled-plugin set
 * from (via the host getter).
 */
export async function wirePluginRuntime(
  host: ToolHost,
  deps: PluginRuntimeDeps,
): Promise<ReadonlyArray<PluginRecord>> {
  const { register, gateCheck, caps, workspace, resolvedConfig, toolHandlers, z } = host;
  // The registries a plugin tool result is masked with, read per call. The
  // registry is only read when `secrets` is on.
  const liveRegistries = () =>
    caps.enabled.has("secrets") ? activeSecretRegistries(true, host.registry.list()) : [];
  const { server, noteMetrics, noteDiagnostics, notePluginTool } = deps;
  const runningInApp = deps.runningInApp ?? isRunningInMacosApp();

  let pluginRecords: ReadonlyArray<PluginRecord> = [];

  /** Every capability each plugin tool's plugin declared. The gate refuses a
   *  call when any one of them is off. */
  const pluginToolCapabilities = new Map<string, readonly Capability[]>();
  /** Per-plugin-tool ownership map (tool → plugin npm name). Mirrors the
   *  runtime's internal liveTools registry so the host-side `ownerOf`
   *  hook can answer "who owns tool X" without crossing the runtime
   *  boundary. */
  const pluginToolOwner = new Map<string, string>();
  /** Per-plugin-tool def cache — keeps the description + the converted input
   *  shape so `plugins_info` can dump the registered fields. */
  const pluginToolDef = new Map<string, { description: string; inputSchema?: z.ZodRawShape }>();
  // Snapshot of core tool names at this point — anything registered
  // BEFORE plugin loading is a core tool from the plugin runtime's point
  // of view.
  const coreToolNames = new Set(Object.keys(toolHandlers));

  // Wrap `gateCheck` for plugin tools by patching the active gate
  // check pipeline. We can't reuse the core `gateCheck` directly — it
  // consults `TOOL_CAPABILITY` for the core surface only. The wrapper
  // injected on every plugin tool registration does the check inline.
  const heldCalls: HeldCallDeps = {
    peek: (id) => host.registry.peek(id),
    list: () => host.registry.list(),
    // Read on use: only a held plugin tool needs it.
    get calls() {
      return heldCallsFor(host.registry);
    },
  };

  const pluginGate = (toolName: string): TextResponse | null => {
    const declared = pluginToolCapabilities.get(toolName) ?? [];
    const cap = declared.find((c) => !caps.enabled.has(c));
    if (cap === undefined) return null; // every declared capability is on, or none declared
    const whyOff = capabilityOffReason(cap, caps);
    return jsonResult({
      ok: false,
      error: `plugin tool "${toolName}" is disabled: its capability "${cap}" is not enabled on this server`,
      requiredCapability: cap,
      activeCapabilities: [...caps.enabled],
      ...(whyOff ? { whyOff } : {}),
      hint: capabilityDisabledHint(cap, { runningInApp, whyOff }),
    });
  };

  /** The object schema a plugin tool's arguments are parsed with, or undefined
   *  for a tool that declared none. */
  const pluginArgSchema = (input: ToolInput | undefined): z.ZodTypeAny | undefined => {
    if (input === undefined) return undefined;
    return input.passthrough ? z.object(input.shape).passthrough() : z.object(input.shape);
  };

  const registerPluginTool = (
    name: string,
    def: { description: string; inputSchema?: PluginInputSchema | undefined },
    handler: PluginToolHandler,
    capabilities: readonly string[],
    ownerPlugin: string,
  ): void => {
    // Convert before recording anything: a malformed declaration throws here
    // and fails the plugin's load, leaving no half-registered tool behind.
    const input = toToolInput(name, def.inputSchema);
    const argSchema = pluginArgSchema(input);
    const heldCapability = heldCapabilityOf(capabilities as readonly Capability[]);
    pluginToolCapabilities.set(name, capabilities as readonly Capability[]);
    // Every declared capability, since the plugin gate refuses when any one is off.
    notePluginTool?.(name, capabilities as readonly Capability[]);
    pluginToolOwner.set(name, ownerPlugin);
    pluginToolDef.set(name, {
      description: def.description,
      ...(input !== undefined ? { inputSchema: input.shape } : {}),
    });
    // Plugin tool handler envelope: capability gate → handler → secret mask →
    // standard metrics + diagnostics wrap. We don't apply the wedge tracker —
    // plugin tools aren't core page-exercising primitives, so the
    // session-wedged stamping path is reserved for browser-touching
    // tools the host owns.
    const wrapped: (args: unknown) => Promise<ToolResponse> = async (args: unknown) => {
      const startedAt = Date.now();
      const gated = pluginGate(name);
      if (gated) return gated;
      // A plugin whose capabilities can drive input refuses while a person
      // answers an await_human prompt on the session the call names. Its
      // `api.callTool` calls land on core wrappers, which check again.
      // The MCP wire parses arguments before dispatch, but `batch`, another
      // plugin's `api.callTool` and the SDK transports call this directly, so
      // the declared schema is applied here for every caller.
      const parsed = argSchema ? argSchema.safeParse(args ?? {}) : undefined;
      if (parsed && !parsed.success) {
        return errorResult(
          `${name}: the arguments do not match the tool's input schema.\n${z.prettifyError(parsed.error)}`,
        );
      }
      // Counted as running until the handler returns, so await_human waits.
      const admitted = heldCapability
        ? enterHeldCall(name, args, heldCapability, heldCalls)
        : { leave: () => undefined };
      if ("refused" in admitted) return admitted.refused;
      let inner: PluginToolResponse;
      try {
        inner = await handler(parsed ? parsed.data : args);
      } catch (e) {
        inner = jsonResult({
          ok: false,
          error: `plugin tool "${name}" threw: ${e instanceof Error ? e.message : String(e)}`,
        });
      } finally {
        admitted.leave();
      }
      // PluginToolResponse content items match ToolResponse exactly — same
      // shape, kept as parallel types only to draw the API boundary. The text,
      // a thrown error's message included, is masked for registered secrets
      // before metrics and diagnostics see it, as core tool results are.
      const out = maskToolResponse({ content: [...inner.content] }, liveRegistries());
      noteMetrics(name, args, out, startedAt);
      noteDiagnostics(name, args, out, startedAt);
      return out;
    };
    toolHandlers[name] = wrapped;
    // The SDK builds its object schema from `inputSchema` and strips every key
    // the schema does not name, so the declared fields are what let arguments
    // reach `wrapped`. The config's schema is a concrete `z.ZodRawShape` so the
    // SDK's conditional callback type resolves and `wrapped` (args narrowed to
    // `unknown`, result a `CallToolResult`) matches with no assertion. Mirrors
    // `host-build.ts`.
    if (input?.passthrough) {
      // `additionalProperties: true`: a raw shape would drop the extra keys, so
      // register a loose object that keeps them.
      server.registerTool(
        name,
        { description: def.description, inputSchema: z.object(input.shape).passthrough() },
        wrapped,
      );
      return;
    }
    const sdkConfig: { description: string; inputSchema?: z.ZodRawShape } = {
      description: def.description,
      ...(input !== undefined ? { inputSchema: input.shape } : {}),
    };
    server.registerTool(name, sdkConfig, wrapped);
  };

  try {
    const result = await startPluginRuntime({
      workspaceRoot: workspace.root,
      enabledCapabilities: caps.enabled,
      extraDeclared: resolvedConfig.plugins,
      host: {
        isCoreTool: (n) => coreToolNames.has(n),
        dispatch: async (n, args) => {
          const fn = toolHandlers[n];
          if (!fn) {
            return jsonResult({ ok: false, error: `dispatch: unknown tool "${n}"` });
          }
          const res = await fn(args);
          return { content: [...res.content] };
        },
        registerTool: registerPluginTool,
        ownerOf: (n) => {
          if (coreToolNames.has(n)) return undefined;
          return pluginToolOwner.get(n);
        },
      },
    });
    pluginRecords = result.plugins;
    const loaded = pluginRecords.filter((p) => p.status === "loaded");
    log.info("plugin runtime: loaded", {
      apiVersion: RUNTIME_API_VERSION,
      pluginsDeclared: pluginRecords.length,
      pluginsLoaded: loaded.length,
      toolsRegistered: result.toolCount,
    });
    for (const p of pluginRecords) {
      if (p.status !== "loaded") {
        log.warn(`plugin runtime: ${p.manifest.name} status=${p.status}: ${p.statusReason ?? ""}`);
      }
    }
    warnNonFirstPartyPlugins(pluginRecords.filter((p) => p.imported === true));
  } catch (e) {
    // Cycle errors and only cycle errors abort startup loudly. All other
    // failures get downgraded inside startPluginRuntime to a per-plugin
    // load-error record.
    log.error(`plugin runtime: fatal: ${e instanceof Error ? e.message : String(e)}`);
    throw e;
  }

  // plugins_list / plugins_info MCP tools ( surface).
  register(
    "plugins_list",
    {
      description:
        'List every declared browxai plugin with its load status: `{name, namespace, version, trust, capabilities, dependsOn, status, declaredAt, enabledAt?, statusReason?, tools, transitiveDeps}`. `trust` is `kalebtec`, `community` or `local`; `kalebtec` needs a plain registry install of the exact `@browxai/*` name recorded in `plugins-lock.json`. `status` is `loaded`, `disabled-by-capability-mismatch` (the plugin declares a capability the server lacks: add it to `BROWX_CAPABILITIES` and restart), `disabled-by-cycle`, `disabled-by-dep-missing` (a `dependsOn` target is missing or fails its version range), `disabled-by-namespace-conflict` or `load-error` (see `statusReason`). The runtime resolves once at server start, so this reports live state, not the current `plugins.json`: compare `get_config({scope:"resolved"}).plugins` and its `pluginsPendingRestart` flag. Use `plugins_info` for one plugin\'s tools.',
      capability: PLUGIN_INFO_TOOL_CAPABILITY.plugins_list,
      inputSchema: {},
    },
    async () => {
      // D3 (RFC 0004 P2): enforce the declared `read` capability at the handler,
      // mirroring the gesture-network per-handler idiom. Without this a direct
      // server dispatch under BROWX_CAPABILITIES=human would EXECUTE this tool
      // despite its derived `read` row (the row alone doesn't gate the handler).
      const g = gateCheck("plugins_list");
      if (g) return g;
      const body = {
        ok: true,
        apiVersion: RUNTIME_API_VERSION,
        plugins: pluginRecords.map((p) => ({
          name: p.manifest.name,
          namespace: p.manifest.browxai.namespace || null,
          version: p.manifest.version,
          trust: p.manifest.trust,
          capabilities: p.declaredCapabilities,
          dependsOn: p.manifest.browxai.dependsOn,
          status: p.status,
          declaredAt: p.declaredAt,
          ...(p.enabledAt ? { enabledAt: p.enabledAt } : {}),
          ...(p.statusReason ? { statusReason: p.statusReason } : {}),
          tools: p.tools,
          transitiveDeps: p.transitiveDeps,
        })),
      };
      return jsonResult(body);
    },
  );

  register(
    "plugins_info",
    {
      description:
        "Dump one plugin's manifest and tool registry: `{name, version, namespace, trust, capabilities, dependsOn, transitiveDeps, status, tools: [{name, description, inputSchema?}]}`, to check what it adds to the running surface. Use `plugins_list` to see every plugin and its status.",
      capability: PLUGIN_INFO_TOOL_CAPABILITY.plugins_info,
      inputSchema: {
        name: z
          .string()
          .describe(
            'npm package name of the plugin, e.g. "@browxai/plugin-example". Names come from `plugins_list`.',
          ),
      },
    },
    async ({ name }: { name: string }) => {
      // D3 (RFC 0004 P2): enforce the declared `read` capability at the handler
      // (see plugins_list above).
      const g = gateCheck("plugins_info");
      if (g) return g;
      const p = pluginRecords.find((r) => r.manifest.name === name);
      if (!p) {
        return jsonResult({
          ok: false,
          error: `plugin "${name}" is not in the declared set`,
          declared: pluginRecords.map((r) => r.manifest.name),
        });
      }
      const tools = p.tools.map((tName) => {
        const def = pluginToolDef.get(tName);
        return {
          name: tName,
          description: def?.description ?? null,
          // Best-effort schema introspection — Zod schemas are runtime
          // objects, but we can surface the field names so the operator
          // sees the input shape. Full JSON-Schema lowering is deferred.
          inputFields: def?.inputSchema ? Object.keys(def.inputSchema).sort() : [],
        };
      });
      const body = {
        ok: true,
        name: p.manifest.name,
        version: p.manifest.version,
        description: p.manifest.description ?? null,
        path: p.manifest.path,
        entryPath: p.manifest.entryPath,
        namespace: p.manifest.browxai.namespace || null,
        trust: p.manifest.trust,
        capabilities: p.declaredCapabilities,
        dependsOn: p.manifest.browxai.dependsOn,
        transitiveDeps: p.transitiveDeps,
        status: p.status,
        statusReason: p.statusReason ?? null,
        declaredAt: p.declaredAt,
        enabledAt: p.enabledAt ?? null,
        apiVersion: p.manifest.browxai.apiVersion,
        browxaiVersion: p.manifest.browxai.browxaiVersion ?? null,
        tools,
      };
      return jsonResult(body);
    },
  );

  return pluginRecords;
}

/** The held capability a plugin declared (`native-desktop` first, since it is
 *  held server-wide), or undefined when it declared none. */
function heldCapabilityOf(capabilities: readonly Capability[]): Capability | undefined {
  if (capabilities.includes("native-desktop")) return "native-desktop";
  return capabilities.find((c) => HUMAN_HOLD_CAPABILITIES.has(c));
}
