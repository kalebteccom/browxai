import type { ToolHost } from "./host.js";
import {
  capabilityMissing,
  resolveConfirmHooks,
  startTimeCapabilitiesOn,
  type Capability,
} from "../util/capabilities.js";
import { policyWidening } from "../util/config-ceiling.js";
import { ConfigWriteError } from "../util/config-file-write.js";
import { declaredPluginNames, pluginPaths } from "../plugin/resolver.js";
import { resolveOriginPolicy } from "../policy/origin.js";
import { TOOL_LIST_MODES } from "../util/tool-list.js";
import { TOOL_PROFILES } from "../util/tool-profile.js";
import { CHROMIUM_SANDBOX_MODES } from "../util/chromium-sandbox.js";
import { jsonResult } from "./json-result.js";

/** The first unparseable origin or unknown confirm hook in a patch, or null.
 *  Each entry is checked on its own; a comma inside one is refused because the
 *  start-time resolvers read these lists comma-joined. */
function invalidPolicyValues(patch: {
  allowedOrigins?: string[];
  blockedOrigins?: string[];
  confirmRequired?: string[];
}): { key: string; value: string; reason: string } | null {
  for (const key of ["allowedOrigins", "blockedOrigins"] as const) {
    for (const value of patch[key] ?? []) {
      if (value.includes(","))
        return {
          key,
          value,
          reason: "an entry cannot contain a comma; pass one origin per array item",
        };
      try {
        resolveOriginPolicy(
          key === "allowedOrigins"
            ? { BROWX_ALLOWED_ORIGINS: value }
            : { BROWX_BLOCKED_ORIGINS: value },
        );
      } catch (e) {
        return { key, value, reason: e instanceof Error ? e.message : String(e) };
      }
    }
  }
  for (const value of patch.confirmRequired ?? []) {
    try {
      if (value.includes(","))
        throw new Error("an entry cannot contain a comma; pass one hook per array item");
      resolveConfirmHooks({ BROWX_CONFIRM_REQUIRED: value });
    } catch (e) {
      return { key: "confirmRequired", value, reason: e instanceof Error ? e.message : String(e) };
    }
  }
  return null;
}

/**
 * Config-store + pre-approval tools — the browxai-managed layered config store
 * (`get_config` / `set_config` / `reset_config`) and the session-independent
 * pre-approval grants (`approve_actions` / `list_approvals`). Registered through
 * the shared `ToolHost` seam.
 */
export function registerConfigApprovalTools(host: ToolHost): void {
  // NOTE: `pluginRecords` is NOT destructured here — `host.pluginRecords` is a
  // LIVE getter (host-build.ts) populated AFTER this tool is registered (the
  // plugin runtime starts later). Destructuring would snapshot the empty
  // pre-load array, so get_config would always report `plugins: []`. Read it
  // live inside the handler instead.
  const { z, register, caps, configStore, approvals, gateCheck } = host;

  // ---------- config store ----------

  const refusal = (body: Record<string, unknown>) => jsonResult(body);

  /** Run one config-store write. A file the store will not overwrite (a link,
   *  another user's, malformed, changing under it) is a refusal, not a silent
   *  success: the file and the store's copy are both left as they were. */
  const persisted = (write: () => void) => {
    try {
      write();
      return null;
    } catch (e) {
      if (!(e instanceof ConfigWriteError)) throw e;
      return refusal({
        ok: false,
        error: e.code,
        reason: e.reason,
        path: e.path,
        hint: "Nothing was saved. Fix or remove the file named in `path`, then try again. The server keeps running on the config it read at start.",
      });
    }
  };

  const CONFIG_PATCH_SCHEMA = {
    testAttributes: z.array(z.string()).optional(),
    capabilities: z.array(z.string()).optional(),
    confirmRequired: z.array(z.string()).optional(),
    allowedOrigins: z.array(z.string()).optional(),
    blockedOrigins: z.array(z.string()).optional(),
    headless: z.boolean().optional(),
    actionTimeoutMs: z.number().int().positive().max(3_600_000).optional(),
    disableWebSecurity: z.boolean().optional(),
    channel: z.string().optional(),
    defaultDevice: z.string().optional(),
    defaultViewport: z
      .object({ width: z.number().int().positive(), height: z.number().int().positive() })
      .optional(),
    hideOverlaySelectors: z.array(z.string()).optional(),
    plugins: z.array(z.string()).optional(),
    toolList: z.enum(TOOL_LIST_MODES).optional(),
    toolProfile: z.enum(TOOL_PROFILES).optional(),
    chromiumSandbox: z.enum(CHROMIUM_SANDBOX_MODES).optional(),
    unstable: z.record(z.string(), z.unknown()).optional(),
  };

  register(
    "get_config",
    {
      batchable: true,
      description:
        "Show browxai configuration. By default it returns the fully resolved view (precedence: built-in defaults, then env `BROWX_*`, then the user, project and session layers). Pass `scope` to see one raw pre-merge layer. Change config with `set_config` and `reset_config`, not by editing files or env.",
      inputSchema: {
        scope: z
          .enum(["defaults", "env", "user", "project", "session", "resolved"])
          .optional()
          .describe("Which layer to show. Omit or 'resolved' for the merged view."),
      },
    },
    async ({ scope }) => {
      let body: Record<string, unknown>;
      if (!scope || scope === "resolved") {
        const resolved = configStore.resolve();
        // `capabilities` in the resolved view is the LIVE enforced set — what
        // tool gating actually uses — not the freshly re-resolved config.
        // Those diverge after a `set_config({capabilities})` until a restart;
        // reporting the re-resolved value here would lie to the agent.
        const live = [...caps.enabled].sort();
        // A start-time capability (the operator channel) holds whatever the
        // saved list says, so leaving it out of a saved list changes nothing
        // after a restart either.
        const persisted = [
          ...new Set([...resolved.capabilities, ...startTimeCapabilitiesOn(caps)]),
        ].sort();
        // the LIVE enabled plugin set is whatever the runtime
        // loaded at server start (status === "loaded"). A restart is pending
        // when the set declared now (plugins.json plus the resolved config)
        // differs from the set declared at start, which has one record per
        // plugin whether it loaded or not. Comparing with the loaded set
        // instead would flag a plugin that failed, or that only the file
        // names, and no restart would clear it.
        const livePlugins = host.pluginRecords
          .filter((p) => p.status === "loaded")
          .map((p) => p.manifest.name)
          .sort();
        const startPlugins = host.pluginRecords.map((p) => p.manifest.name).sort();
        const persistedPlugins = declaredPluginNames(
          pluginPaths(host.workspace.root),
          resolved.plugins,
        );
        // `toolList` is read once at start too: report the live value, and flag
        // a saved one that differs.
        const liveToolList = host.resolvedConfig.toolList ?? "enabled";
        const persistedToolList = resolved.toolList ?? "enabled";
        // `toolProfile` is read once at start as well, and reported the same way.
        const liveToolProfile = host.resolvedConfig.toolProfile ?? "full";
        const persistedToolProfile = resolved.toolProfile ?? "full";
        body = {
          scope: "resolved",
          config: {
            ...resolved,
            capabilities: live,
            plugins: livePlugins,
            toolList: liveToolList,
            toolProfile: liveToolProfile,
          },
        };
        if (liveToolList !== persistedToolList) {
          body.toolListPendingRestart = {
            active: liveToolList,
            persisted: persistedToolList,
            note: "`toolList` was changed via set_config or the environment, but the server reads it once at start. The change applies after you restart the browxai server. `tools/list` follows `active` until then.",
          };
        }
        if (liveToolProfile !== persistedToolProfile) {
          body.toolProfilePendingRestart = {
            active: liveToolProfile,
            persisted: persistedToolProfile,
            note: "`toolProfile` was changed via set_config or the environment, but the server reads it once at start. The change applies after you restart the browxai server. `tools/list` follows `active` until then.",
          };
        }
        if (live.join(",") !== persisted.join(",")) {
          body.capabilitiesPendingRestart = {
            active: live,
            persisted,
            note: "`capabilities` was changed via set_config or the environment, but the server resolves it once at start. The change applies after you restart the browxai server. Tool gating enforces `active` until then.",
          };
        }
        if (startPlugins.join(",") !== persistedPlugins.join(",")) {
          body.pluginsPendingRestart = {
            active: livePlugins,
            persisted: persistedPlugins,
            note: "The declared plugins were changed via set_config, the environment or plugins.json, but the server resolves them once at start. The change applies after you restart the browxai server. Plugin tool registration enforces `active` until then.",
          };
        }
      } else {
        body = { scope, config: configStore.getLayer(scope) };
      }
      return jsonResult(body);
    },
  );

  // `BROWX_CONFIG_READONLY=1` leaves the three tools that change policy
  // unregistered, so they are absent from tools/list and no harness can offer
  // them to the model: `set_config`, `reset_config` and `approve_actions`. An
  // embedder that manages config itself sets it. `ConfigStore` also refuses
  // writes in this mode, as a second layer.
  if (!configStore.readonly) {
    register(
      "set_config",
      {
        description:
          'Persist a config patch into the `user` or `project` layer of the browxai-managed config store (`<workspace>/config.json`). Arrays replace; `unstable.*` shallow-merges. Takes effect for sessions opened after this call (the default session re-resolves lazily). Refuses defaults/env/session scopes. Policy keys can only TIGHTEN against the server environment: `capabilities` must be a subset of the active set (else `error: "capabilities-not-widenable"`); `confirmRequired` add only (`native_device_app` may be removed, never added past the environment), `allowedOrigins` narrow only, `blockedOrigins` add only, `disableWebSecurity` off only unless BROWX_DISABLE_WEB_SECURITY=1, `plugins` a subset of BROWX_PLUGINS, `chromiumSandbox` at least the level BROWX_CHROMIUM_SANDBOX sets (off < auto < on, and auto when it is unset), so `off` needs the environment (else `error: "policy-not-loosenable"`). Saved layers are clamped the same way at every start. `toolList` (`enabled`, the default, lists only the tools the server can run; `all` lists every tool) and `toolProfile` (`full`, `core` or `agy-compact`) set what `tools/list` reports, read once at server start. `chromiumSandbox` (`auto`, the default, turns Chromium\'s OS sandbox on when the host supports it; `on` requires it; `off` launches without it) applies to sessions opened after the call.',
        inputSchema: {
          scope: z.enum(["user", "project"]).describe("Which persistent layer to write."),
          patch: z
            .object(CONFIG_PATCH_SCHEMA)
            .describe("Partial config — only the keys you want to override."),
        },
      },
      async ({ scope, patch }) => {
        // A saved `capabilities` list is clamped to BROWX_CAPABILITIES at every
        // start, so it can only narrow. Refuse a widening patch outright, so the
        // caller learns that now instead of at the next restart.
        const widening = (patch.capabilities ?? []).filter((c) =>
          capabilityMissing(c as Capability, caps),
        );
        if (widening.length) {
          return refusal({
            ok: false,
            error: "capabilities-not-widenable",
            widening,
            activeCapabilities: [...caps.enabled].sort(),
            hint: "`set_config` can only narrow `capabilities` to a subset of the active set. Enabling a capability is the operator's decision: add it to BROWX_CAPABILITIES and restart the server.",
          });
        }
        // Values the next start parses. A bad one would crash that start
        // (server.ts resolves the origin policy and confirm hooks from them).
        const invalid = invalidPolicyValues(patch);
        if (invalid) return refusal({ ok: false, error: "invalid-config-value", ...invalid });
        // The other policy keys: the same rule against the env ceiling.
        const loosening = policyWidening(patch, configStore.ceiling());
        if (Object.keys(loosening).length) {
          return refusal({
            ok: false,
            error: "policy-not-loosenable",
            loosening,
            hint: "`set_config` can only tighten policy keys: add confirm hooks and blocked origins, narrow allowed origins and plugins, turn disableWebSecurity off, raise chromiumSandbox toward on. Loosening one is the operator's decision, made in the server's environment (BROWX_CONFIRM_REQUIRED, BROWX_ALLOWED_ORIGINS, BROWX_BLOCKED_ORIGINS, BROWX_DISABLE_WEB_SECURITY, BROWX_PLUGINS, BROWX_CHROMIUM_SANDBOX).",
          });
        }
        const failed = persisted(() => configStore.setLayer(scope, patch));
        if (failed) return failed;
        return jsonResult({
          ok: true,
          scope,
          written: Object.keys(patch),
          resolved: configStore.resolve(),
        });
      },
    );

    register(
      "reset_config",
      {
        description:
          "Clear a persistent config layer (`user` or `project`) entirely. The built-in defaults + env layer remain.",
        inputSchema: { scope: z.enum(["user", "project"]).describe("Persistent layer to clear.") },
      },
      async ({ scope }) => {
        const failed = persisted(() => configStore.resetLayer(scope));
        if (failed) return failed;
        return jsonResult({ ok: true, cleared: scope, resolved: configStore.resolve() });
      },
    );

    // ---------- session pre-approvals ----------

    register(
      "approve_actions",
      {
        batchable: true,
        capability: "self-approval",
        description:
          'Pre-approve one or more confirm-required scopes for a time window, so the confirm hooks for those scopes pass without asking the human. Requires the `self-approval` capability (off by default): the hooks exist to stop the agent\'s own actions, so the operator opts in at server start. Without it the call is refused with `requiredCapability:"self-approval"`. Each grant and use is logged. A scope with no grant still asks the human. Keep `ttlSeconds` short.',
        inputSchema: {
          scopes: z
            .array(
              z.enum(["navigate_off_allowlist", "byob_action", "file_download", "file_upload"]),
            )
            .min(1)
            .describe("Confirm scope names to grant. Same vocabulary as BROWX_CONFIRM_REQUIRED."),
          ttlSeconds: z
            .number()
            .int()
            .positive()
            .max(24 * 60 * 60)
            .optional()
            .describe(
              "Lifetime of the grant in seconds. Default 3600 (1 hour). Hard cap 86400 (24h).",
            ),
        },
      },
      async ({ scopes, ttlSeconds }) => {
        const g = gateCheck("approve_actions");
        if (g) return g;
        const ttl = ttlSeconds ?? 3600;
        for (const scope of scopes) approvals.grant(scope, ttl);
        return jsonResult({
          ok: true,
          granted: scopes,
          ttlSeconds: ttl,
          expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
          note: "Each call into a granted scope is logged. Subsequent approve_actions calls for the same scope reset the TTL.",
        });
      },
    );
  }

  register(
    "list_approvals",
    {
      batchable: true,
      description:
        "List live pre-approvals from `approve_actions`: scope, grantedAt, expiresAt, uses, remainingMs.",
      inputSchema: {},
    },
    async () => jsonResult({ approvals: approvals.list() }),
  );
}
