import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";

import { startPluginRuntime } from "../plugin/runtime.js";
import { toToolInput, type ToolInput } from "../plugin/input-schema.js";
import type { PluginInputSchema, PluginRecord, PluginToolHandler } from "../plugin/types.js";
import { RUNTIME_API_VERSION } from "../plugin/manifest.js";
import { capabilityOffReason, type Capability } from "../util/capabilities.js";
import { isRunningInMacosApp } from "../util/app-context.js";
import { log } from "../util/logging.js";
import type { ToolListing } from "../util/tool-list.js";
import type { ToolHost, ToolResponse } from "./host.js";
import { capabilityDisabledHint } from "./capability-hint.js";
import { enterHeldCall, heldCallsFor, type HeldCallDeps } from "./human-hold-inflight.js";
import { activeSecretRegistries, maskToolResponse } from "./host-egress-mask.js";
import { docsUrl } from "../util/docs-links.js";
import { errorResult, jsonResult, type TextResponse } from "./json-result.js";
import {
  RESERVED_TOOL_NAMES,
  heldCapabilityOf,
  isHostZodCompatible,
  normalizePluginResponse,
  safeErrorMessage,
  sanitizeLogText,
} from "./plugin-runtime-helpers.js";

const MAX_PARSE_ERROR_CHARS = 8_192;
const TRUNCATED_SUFFIX = "\n… [truncated]";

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
  listing?: Pick<ToolListing, "notePluginTool" | "forgetPluginTool">;
  /** Override app-context detection for capability hints. Defaults to `isRunningInMacosApp()`. */
  runningInApp?: boolean;
}

/** The capability each plugin-info MCP tool gates under (both `read` — they are
 *  pure-read introspection over the loaded-plugin set). The SINGLE SOURCE for
 *  these two rows: `wirePluginRuntime`'s `register` calls read it (colocated
 *  metadata, RFC 0004 P2), and the metadata-collector bootstrap
 *  (`tool-metadata.ts`) reads it to derive the rows WITHOUT running the async
 *  plugin loader. Keyed by tool name. */
export const PLUGIN_INFO_TOOL_CAPABILITY: Readonly<Record<string, Capability>> = Object.freeze({
  plugins_list: "read",
  plugins_info: "read",
});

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
      ? p.declaredCapabilities.map((c) => sanitizeLogText(c)).join(", ")
      : "none declared";
    return `  - ${sanitizeLogText(p.manifest.name)}@${sanitizeLogText(p.manifest.version)} [${sanitizeLogText(p.manifest.trust)}] capabilities: ${caps}${p.status === "loaded" ? "" : " (failed to load, but its code may have run)"}`;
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
  const { server, noteMetrics, noteDiagnostics, listing } = deps;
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
  /** The MCP server's handle per plugin tool, which is how one is removed. */
  const pluginToolHandle = new Map<string, RegisteredTool>();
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

  const pluginGate = (
    toolName: string,
    fallbackCaps?: readonly Capability[],
  ): TextResponse | null => {
    const declared = pluginToolCapabilities.get(toolName) ?? fallbackCaps;
    if (declared === undefined) {
      return jsonResult({
        ok: false,
        error: `plugin tool "${toolName}" is disabled: declared capabilities are unavailable`,
      });
    }
    const idx = declared.findIndex(
      (c) => typeof c !== "string" || c.length === 0 || !caps.enabled.has(c),
    );
    if (idx === -1) return null; // every declared capability is on, or none declared
    const cap = declared[idx];
    if (typeof cap !== "string" || cap.length === 0) {
      return jsonResult({
        ok: false,
        error: `plugin tool "${toolName}" is disabled: invalid declared capability entry`,
      });
    }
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

  /** Guarded per-call metrics/diagnostics reporting so a throwing hook never
   *  rejects a completed or refused plugin call. */
  const recordMetricsAndDiagnostics = (
    toolName: string,
    callArgs: unknown,
    out: ToolResponse,
    startedAt: number,
  ): void => {
    try {
      noteMetrics(toolName, callArgs, out, startedAt);
    } catch (e) {
      log.warn(
        `plugin runtime: noteMetrics failed for ${sanitizeLogText(toolName)}: ${sanitizeLogText(safeErrorMessage(e))}`,
      );
    }
    try {
      noteDiagnostics(toolName, callArgs, out, startedAt);
    } catch (e) {
      log.warn(
        `plugin runtime: noteDiagnostics failed for ${sanitizeLogText(toolName)}: ${sanitizeLogText(safeErrorMessage(e))}`,
      );
    }
  };

  const hostUsesZod4 = "_zod" in z.string();

  /** The object schema a plugin tool's arguments are parsed with; tools that
   *  omit `inputSchema` get an empty object schema so extra keys are stripped. */
  const pluginArgSchema = (name: string, input: ToolInput | undefined): z.ZodTypeAny => {
    if (input === undefined) return z.object({});
    for (const [key, field] of Object.entries(input.shape)) {
      if (!isHostZodCompatible(field, hostUsesZod4)) {
        throw new Error(
          `plugin tool "${name}": inputSchema field "${key}" is not compatible with host zod ${hostUsesZod4 ? 4 : 3}`,
        );
      }
    }
    return input.passthrough ? z.object(input.shape).passthrough() : z.object(input.shape);
  };

  const registerPluginTool = (
    name: string,
    def: { description: string; inputSchema?: PluginInputSchema | undefined },
    handler: PluginToolHandler,
    capabilities: readonly string[],
    ownerPlugin: string,
  ): void => {
    if (typeof name !== "string" || name.length === 0) {
      throw new Error("plugin tool registration failed: tool name must be a non-empty string");
    }
    if (RESERVED_TOOL_NAMES.has(name)) {
      throw new Error(`plugin tool "${name}": reserved property name is not allowed`);
    }
    if (
      coreToolNames.has(name) ||
      Object.hasOwn(PLUGIN_INFO_TOOL_CAPABILITY, name) ||
      Object.hasOwn(toolHandlers, name) ||
      pluginToolOwner.has(name)
    ) {
      throw new Error(`plugin tool "${name}": collides with an already-registered tool`);
    }
    if (def === null || typeof def !== "object" || typeof def.description !== "string") {
      throw new Error(`plugin tool "${name}": def.description must be a string`);
    }
    if (typeof handler !== "function") {
      throw new Error(`plugin tool "${name}": handler must be a function`);
    }
    if (typeof ownerPlugin !== "string" || ownerPlugin.length === 0) {
      throw new Error(`plugin tool "${name}": ownerPlugin must be a non-empty string`);
    }
    if (!Array.isArray(capabilities)) {
      throw new Error(`plugin tool "${name}": capabilities must be an array of non-empty strings`);
    }
    // Materialize sparse arrays before checking so holes cannot bypass validation.
    const denseCaps = Array.from(capabilities);
    if (!denseCaps.every((c) => typeof c === "string" && c.length > 0)) {
      throw new Error(`plugin tool "${name}": capabilities must be an array of non-empty strings`);
    }
    // Defensive frozen copy so post-registration mutation of the caller's array
    // cannot alter the gate or listing.
    const declaredCaps: readonly Capability[] = Object.freeze([
      ...new Set(denseCaps),
    ] as Capability[]);
    // Convert and verify compatibility before mutating any state: a malformed
    // declaration throws here and leaves no half-registered tool behind.
    const input = toToolInput(name, def.inputSchema);
    const argSchema = pluginArgSchema(name, input);
    const heldCapability = heldCapabilityOf(declaredCaps);
    // Plugin tool handler envelope: capability gate → schema parse → await_human
    // hold → handler → response validation → secret mask → standard metrics +
    // diagnostics wrap. We don't apply the wedge tracker — plugin tools aren't
    // core page-exercising primitives, so the session-wedged stamping path is
    // reserved for browser-touching tools the host owns.
    const wrapped: (args: unknown) => Promise<ToolResponse> = async (args: unknown) => {
      const startedAt = Date.now();
      let effectiveArgs: unknown = args;
      let out: ToolResponse;
      try {
        const gated = pluginGate(name, declaredCaps);
        if (gated) {
          out = maskToolResponse(gated, liveRegistries());
          recordMetricsAndDiagnostics(name, args, out, startedAt);
          return out;
        }
        // A plugin whose capabilities can drive input refuses while a person
        // answers an await_human prompt on the session the call names. Its
        // `api.callTool` calls land on core wrappers, which check again.
        // The MCP wire parses arguments before dispatch, but `batch`, another
        // plugin's `api.callTool` and the SDK transports call this directly, so
        // the declared schema is applied here for every caller.
        const parsed = argSchema.safeParse(args === undefined ? {} : args);
        if (!parsed.success) {
          const pretty = z.prettifyError(parsed.error);
          const details =
            pretty.length > MAX_PARSE_ERROR_CHARS
              ? `${pretty.slice(0, MAX_PARSE_ERROR_CHARS)}${TRUNCATED_SUFFIX}`
              : pretty;
          return maskToolResponse(
            errorResult(`${name}: the arguments do not match the tool's input schema.\n${details}`),
            liveRegistries(),
          );
        }
        effectiveArgs = parsed.data;
        // Counted as running until the handler returns, so await_human waits.
        const admitted = heldCapability
          ? enterHeldCall(name, effectiveArgs, heldCapability, heldCalls)
          : { leave: () => undefined };
        if ("refused" in admitted) {
          out = maskToolResponse(admitted.refused, liveRegistries());
          recordMetricsAndDiagnostics(name, effectiveArgs, out, startedAt);
          return out;
        }
        let inner: unknown;
        try {
          inner = await handler(effectiveArgs);
        } catch (e) {
          inner = jsonResult({
            ok: false,
            error: `plugin tool "${name}" threw: ${safeErrorMessage(e)}`,
          });
        } finally {
          admitted.leave();
        }
        // PluginToolResponse content items match ToolResponse structurally, but
        // plugins are untrusted JS at runtime — validate and strip extra keys
        // before masking secrets and handing the result to metrics/diagnostics.
        out = maskToolResponse(normalizePluginResponse(name, inner), liveRegistries());
      } catch (e) {
        const fallback = jsonResult({
          ok: false,
          error: `plugin tool "${name}" failed: ${safeErrorMessage(e)}`,
        });
        try {
          out = maskToolResponse(fallback, liveRegistries());
        } catch {
          out = jsonResult({
            ok: false,
            error: `plugin tool "${name}" failed: [secret masking failed]`,
          });
        }
      }
      recordMetricsAndDiagnostics(name, effectiveArgs, out, startedAt);
      return out;
    };
    // Register with McpServer BEFORE committing any host maps / toolHandlers /
    // the listing so a throwing registerTool leaves zero dirty state behind.
    // The SDK builds its object schema from `inputSchema` and strips every key
    // the schema does not name; always passing `inputSchema` (even `{}` when
    // omitted) ensures McpServer always invokes `wrapped(args, extra)` and
    // never passes RequestHandlerExtra as `args`. Mirrors `host-build.ts`.
    let registered: RegisteredTool;
    if (input?.passthrough) {
      // `additionalProperties: true`: a raw shape would drop the extra keys, so
      // register a loose object that keeps them.
      registered = server.registerTool(
        name,
        { description: def.description, inputSchema: z.object(input.shape).passthrough() },
        wrapped,
      );
    } else {
      const sdkConfig: { description: string; inputSchema: z.ZodRawShape } = {
        description: def.description,
        inputSchema: input !== undefined ? input.shape : {},
      };
      registered = server.registerTool(name, sdkConfig, wrapped);
    }
    pluginToolHandle.set(name, registered);
    pluginToolCapabilities.set(name, declaredCaps);
    pluginToolOwner.set(name, ownerPlugin);
    pluginToolDef.set(name, {
      description: def.description,
      ...(input !== undefined ? { inputSchema: input.shape } : {}),
    });
    toolHandlers[name] = wrapped;
    // Every declared capability, since the plugin gate refuses when any one is off.
    listing?.notePluginTool(name, declaredCaps);
  };

  /** Take back a tool `registerPluginTool` registered: on the MCP server, in every
   *  host map and in the listing. Any other name, a core tool included, is left alone. */
  const unregisterPluginTool = (name: string): void => {
    if (!pluginToolOwner.has(name)) return;
    // The host maps go first: they decide whether a call runs.
    Reflect.deleteProperty(toolHandlers, name);
    pluginToolCapabilities.delete(name);
    pluginToolOwner.delete(name);
    pluginToolDef.delete(name);
    listing?.forgetPluginTool(name);
    const handle = pluginToolHandle.get(name);
    pluginToolHandle.delete(name);
    handle?.remove();
  };

  try {
    const result = await startPluginRuntime({
      workspaceRoot: workspace.root,
      enabledCapabilities: caps.enabled,
      extraDeclared: resolvedConfig.plugins,
      host: {
        isCoreTool: (n) => coreToolNames.has(n),
        dispatch: async (n, args) => {
          const fn = Object.hasOwn(toolHandlers, n) ? toolHandlers[n] : undefined;
          if (typeof fn !== "function") {
            return jsonResult({ ok: false, error: `dispatch: unknown tool "${n}"` });
          }
          const res = await fn(args);
          if (typeof res !== "object" || res === null || !Array.isArray(res.content)) {
            return jsonResult({
              ok: false,
              error: `dispatch: tool "${n}" returned an invalid response`,
            });
          }
          return { content: [...res.content] };
        },
        registerTool: registerPluginTool,
        unregisterTool: unregisterPluginTool,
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
        log.warn(
          `plugin runtime: ${sanitizeLogText(p.manifest.name)} status=${sanitizeLogText(p.status)}: ${sanitizeLogText(p.statusReason ?? "")}`,
        );
      }
    }
    warnNonFirstPartyPlugins(pluginRecords.filter((p) => p.imported === true));
  } catch (e) {
    // Cycle errors and only cycle errors abort startup loudly. All other
    // failures get downgraded inside startPluginRuntime to a per-plugin
    // load-error record.
    log.error(`plugin runtime: fatal: ${sanitizeLogText(safeErrorMessage(e))}`);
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
        "Dump one plugin's manifest and tool registry: `{name, version, namespace, trust, capabilities, dependsOn, transitiveDeps, status, tools: [{name, description, inputFields}]}`, to check what it adds to the running surface. Use `plugins_list` to see every plugin and its status.",
      capability: PLUGIN_INFO_TOOL_CAPABILITY.plugins_info,
      inputSchema: {
        name: z
          .string()
          .max(256)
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
