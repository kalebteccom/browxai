import { z } from "zod";
import type { ToolHost } from "./host.js";
import type { ConfigLayer } from "../util/config-store.js";
import { capabilityMissing, type Capability } from "../util/capabilities.js";
import { policyWidening } from "../util/config-ceiling.js";
import { ConfigWriteError } from "../util/config-file-write.js";
import { TOOL_LIST_MODES } from "../util/tool-list.js";
import { TOOL_PROFILES } from "../util/tool-profile.js";
import { CHROMIUM_SANDBOX_MODES } from "../util/chromium-sandbox.js";
import { workspaceFileLabel } from "../util/workspace.js";
import { jsonResult } from "./json-result.js";
import {
  MAX_APPROVE_SCOPES,
  MAX_ARRAY_ITEMS,
  MAX_STRING_LEN,
  MAX_VIEWPORT_DIM,
  buildResolvedConfigBody,
  invalidPolicyValues,
  startTimePending,
  validatePatchEnvelope,
} from "./config-approval-helpers.js";

const CONFIG_PATCH_SCHEMA = {
  testAttributes: z.array(z.string().max(MAX_STRING_LEN)).max(MAX_ARRAY_ITEMS).optional(),
  capabilities: z.array(z.string().max(MAX_STRING_LEN)).max(MAX_ARRAY_ITEMS).optional(),
  confirmRequired: z.array(z.string().max(MAX_STRING_LEN)).max(MAX_ARRAY_ITEMS).optional(),
  allowedOrigins: z.array(z.string().max(MAX_STRING_LEN)).max(MAX_ARRAY_ITEMS).optional(),
  blockedOrigins: z.array(z.string().max(MAX_STRING_LEN)).max(MAX_ARRAY_ITEMS).optional(),
  headless: z.boolean().optional(),
  actionTimeoutMs: z.number().int().positive().max(3_600_000).optional(),
  disableWebSecurity: z.boolean().optional(),
  channel: z.string().max(MAX_STRING_LEN).optional(),
  defaultDevice: z.string().max(MAX_STRING_LEN).optional(),
  defaultViewport: z
    .object({
      width: z.number().int().positive().max(MAX_VIEWPORT_DIM),
      height: z.number().int().positive().max(MAX_VIEWPORT_DIM),
    })
    .optional(),
  hideOverlaySelectors: z.array(z.string().max(MAX_STRING_LEN)).max(MAX_ARRAY_ITEMS).optional(),
  plugins: z.array(z.string().max(MAX_STRING_LEN)).max(MAX_ARRAY_ITEMS).optional(),
  toolList: z.enum(TOOL_LIST_MODES).optional(),
  toolProfile: z.enum(TOOL_PROFILES).optional(),
  chromiumSandbox: z.enum(CHROMIUM_SANDBOX_MODES).optional(),
  unstable: z.record(z.string(), z.unknown()).optional(),
};

/** The config store options for the SDK's `config` option, which is checked like
 *  a `set_config` patch. Throws on a key or value the store would not take. */
export function embedderConfig(raw: Record<string, unknown> | undefined): {
  sessionPatch?: ConfigLayer;
} {
  if (raw === undefined) return {};
  const parsed = z.strictObject(CONFIG_PATCH_SCHEMA).safeParse(raw);
  if (!parsed.success) {
    const why = parsed.error.issues.map((i) => `${i.path.join(".") || "config"}: ${i.message}`);
    throw new Error(`browxai: invalid \`config\` option. ${why.join("; ")}`);
  }
  const invalid = validatePatchEnvelope(raw) ?? invalidPolicyValues(parsed.data);
  if (invalid)
    throw new Error(`browxai: invalid \`config\` option. ${invalid.key}: ${invalid.reason}`);
  return { sessionPatch: parsed.data };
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
  // live inside `buildResolvedConfigBody` instead.
  const { register, caps, configStore, approvals, gateCheck } = host;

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
        path: workspaceFileLabel(host.workspace.root, "config.json"),
        hint: "Nothing was saved. Fix or remove the file named in `path`, then try again. The server keeps running on the config it read at start.",
      });
    }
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
      if (!scope || scope === "resolved") {
        return jsonResult(buildResolvedConfigBody(host, configStore.resolve()));
      }
      return jsonResult({ scope, config: configStore.getLayer(scope) });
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
          'Persist a config patch into the `user` or `project` layer of the browxai-managed config store (`<workspace>/config.json`). Arrays replace; `unstable.*` shallow-merges. Refuses defaults/env/session scopes. Live-re-resolved keys (`actionTimeoutMs`, `chromiumSandbox`, `disableWebSecurity`, `channel`, `headless`, `defaultDevice`, `defaultViewport`, `hideOverlaySelectors`, `unstable`) apply to sessions opened after this call (the default session re-resolves lazily). Restart-required keys (`capabilities`, `plugins`, `toolList`, `toolProfile`, `allowedOrigins`, `blockedOrigins`, `confirmRequired`, `testAttributes`) are read once at server start and apply after restart. Policy keys can only TIGHTEN against the server environment: `capabilities` must be a subset of the active set (else `error: "capabilities-not-widenable"`); `confirmRequired` add only (`native_device_app` / `native_desktop_app` may be removed, never added past the environment), `allowedOrigins` narrow only, `blockedOrigins` add only, `disableWebSecurity` off only unless BROWX_DISABLE_WEB_SECURITY=1, `plugins` a subset of BROWX_PLUGINS, `chromiumSandbox` at least the level BROWX_CHROMIUM_SANDBOX sets (off < auto < on, and auto when it is unset), so `off` needs the environment (else `error: "policy-not-loosenable"`). Saved layers are clamped the same way at every start. `toolList` (`enabled`, the default, lists only the tools the server can run; `all` lists every tool) and `toolProfile` (`full`, `core` or `agy-compact`) set what `tools/list` reports. `chromiumSandbox` (`auto`, the default, turns Chromium\'s OS sandbox on when the host supports it; `on` requires it; `off` launches without it) applies to sessions opened after the call.',
        inputSchema: {
          scope: z.enum(["user", "project"]).describe("Which persistent layer to write."),
          patch: z
            .object(CONFIG_PATCH_SCHEMA)
            .describe("Partial config — only the keys you want to override."),
        },
      },
      async ({ scope, patch }) => {
        const envelopeErr = validatePatchEnvelope(patch);
        if (envelopeErr) {
          return refusal({ ok: false, error: "invalid-config-value", ...envelopeErr });
        }
        if (patch.capabilities !== undefined && patch.capabilities.length === 0) {
          return refusal({
            ok: false,
            error: "invalid-config-value",
            key: "capabilities",
            value: "[]",
            reason: "cannot be empty; name at least one capability to keep",
          });
        }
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
        const invalid = invalidPolicyValues(patch);
        if (invalid) return refusal({ ok: false, error: "invalid-config-value", ...invalid });
        const loosening = policyWidening(patch, configStore.ceiling());
        if (Object.keys(loosening).length) {
          return refusal({
            ok: false,
            error: "policy-not-loosenable",
            loosening,
            hint: "`set_config` can only tighten policy keys: add confirm hooks and blocked origins, narrow allowed origins and plugins, turn disableWebSecurity off, raise chromiumSandbox toward on. Loosening one is the operator's decision, made in the server's environment (BROWX_CONFIRM_REQUIRED, BROWX_ALLOWED_ORIGINS, BROWX_BLOCKED_ORIGINS, BROWX_DISABLE_WEB_SECURITY, BROWX_PLUGINS, BROWX_CHROMIUM_SANDBOX).",
          });
        }
        if (patch.confirmRequired !== undefined && patch.confirmRequired.length === 0) {
          return refusal({
            ok: false,
            error: "invalid-config-value",
            key: "confirmRequired",
            value: "[]",
            reason: "cannot be empty; an empty list falls back to the default hooks on restart",
          });
        }
        const failed = persisted(() => configStore.setLayer(scope, patch));
        if (failed) return failed;
        const resolved = configStore.resolve();
        return jsonResult({
          ok: true,
          scope,
          written: Object.keys(patch),
          resolved,
          ...startTimePending(host.resolvedConfig, resolved),
        });
      },
    );

    register(
      "reset_config",
      {
        description:
          "Clear a persistent config layer (`user` or `project`) entirely. Built-in defaults, env, the other persistent layer, and `session` remain. Restart-required keys keep their start-time values until restart.",
        inputSchema: { scope: z.enum(["user", "project"]).describe("Persistent layer to clear.") },
      },
      async ({ scope }) => {
        const failed = persisted(() => configStore.resetLayer(scope));
        if (failed) return failed;
        const resolved = configStore.resolve();
        return jsonResult({
          ok: true,
          cleared: scope,
          resolved,
          ...startTimePending(host.resolvedConfig, resolved),
        });
      },
    );

    register(
      "approve_actions",
      {
        batchable: true,
        capability: "self-approval",
        description:
          'Pre-approve one or more confirm-required scopes for a time window, so the confirm hooks for those scopes pass without asking the human. Requires the `self-approval` capability (off by default): the hooks exist to stop the agent\'s own actions, so the operator opts in at server start. Without it the call is refused with `requiredCapability:"self-approval"`. Each grant and use is logged. A scope with no grant still asks the human. `file_download` and `file_upload` are reserved no-ops (no tool consults them yet). `native_device_app`, `native_desktop_app`, and `native_secret_type` cannot be pre-approved (they always ask a person). Keep `ttlSeconds` short.',
        inputSchema: {
          scopes: z
            .array(
              z.enum(["navigate_off_allowlist", "byob_action", "file_download", "file_upload"]),
            )
            .min(1)
            .max(MAX_APPROVE_SCOPES)
            .describe(
              "Confirm scope names to grant (same vocabulary as BROWX_CONFIRM_REQUIRED). `file_download` and `file_upload` are reserved no-ops (no tool consults them yet); `native_device_app`, `native_desktop_app`, and `native_secret_type` cannot be pre-approved and always ask a person.",
            ),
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
        const uniqueScopes = [...new Set(scopes)];
        for (const scope of uniqueScopes) approvals.grant(scope, ttl);
        return jsonResult({
          ok: true,
          granted: uniqueScopes,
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
