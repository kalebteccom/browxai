// Capability toggles: security model. See `docs/threat-model.md` for the
// full design. The gist:
//
//   - Tools group into the coarse categories in `ALL_CAPABILITIES` below. Each is
//     independently enable/disable-able at server start.
//   - Default set (`DEFAULT_CAPABILITIES`): read + navigation + action + human.
//     Every other capability is off by default; opt in via `BROWX_CAPABILITIES`.
//   - The server's startup log lists the active set and prints one warning per
//     enabled capability in `CAPABILITY_WARNINGS` (every off-by-default one except
//     `clipboard` and `file-io`). `browxai doctor` flags `eval` and `byob-attach`
//     as dangerous.
//
// Configuring:
//   BROWX_CAPABILITIES=read,navigation,action,human            # the default
//   BROWX_CAPABILITIES=read                                    # read-only server
//   BROWX_CAPABILITIES=read,navigation,action,human,eval       # opts in to eval_js

import type { Capability } from "./capabilities-helpers.js";

export {
  ALL_CONFIRM_HOOKS,
  CAPABILITY_WARNINGS,
  STRICTER_WHEN_ABSENT,
  confirmHookWarnings,
  resolveConfirmHooks,
  type Capability,
  type CapabilityWarning,
  type CapabilityWarningContext,
  type ConfirmHook,
} from "./capabilities-helpers.js";

export const ALL_CAPABILITIES: readonly Capability[] = [
  "read",
  "navigation",
  "action",
  "human",
  "eval",
  "byob-attach",
  "file-io",
  "network-body",
  "clipboard",
  "secrets",
  "extensions",
  "stealth",
  "captcha",
  "credentials",
  "device-emulation",
  "diagnostics",
  "canvas",
  "replay",
  "native-device",
  "native-desktop",
  "native-secrets",
  "self-approval",
  "human-gate-override",
  "operator-channel",
  "live-view",
];

export const DEFAULT_CAPABILITIES: readonly Capability[] = [
  "read",
  "navigation",
  "action",
  "human",
];

/** The default capability list plus `extra`, comma-joined. `BROWX_CAPABILITIES`
 *  replaces the default set, so a list that opts in to one more capability has
 *  to repeat the defaults. */
export function capabilitiesWith(extra: string): string {
  return [...new Set([...DEFAULT_CAPABILITIES, ...extra.split(",")])].join(",");
}

/** The `BROWX_CAPABILITIES=...` assignment text for the defaults plus `extra`. */
export function capabilitiesAssignment(extra: string): string {
  return `BROWX_CAPABILITIES=${capabilitiesWith(extra)}`;
}

/**
 * Capabilities that USED to be valid and have since been retired. A retired
 * capability is still ACCEPTED in `BROWX_CAPABILITIES` (and the `capabilities`
 * config key): it is ignored with a deprecation warning, never an error, so
 * evolving the capability set can't crash an existing adopter's config.
 * Genuine typos (a name that was never a capability) are still rejected loudly.
 * A retired entry may be dropped entirely only in a major version bump.
 * See the "API evolution" rule in CLAUDE.md.
 *
 * The value is the agent/operator-facing reason + what to do instead.
 */
export const RETIRED_CAPABILITIES: Readonly<Record<string, string>> = {
  unstable:
    "the tools it gated (gestures, route mocking, compound act-and-observe " +
    "tools, visual regions, profile snapshot/restore) were promoted into the " +
    "default stable surface, so it no longer gates anything. Drop it from " +
    "BROWX_CAPABILITIES",
};

/**
 * The per-tool capability assignment is DERIVED (RFC 0004 P2 / D2): it lives at
 * each tool's `host.register({ capability })` call (the single source of truth,
 * src/tools/host.ts), not in a hand-maintained list here. This module owns the
 * closed *vocabulary* (`Capability` / `ALL_CAPABILITIES` above); the per-tool
 * rows are populated from the registration metadata via `declareToolCapability`,
 * collected once by the tools-layer bootstrap (`src/tools/tool-metadata.ts`).
 *
 * A tool with no declared capability is treated as `human` (coordination
 * primitive, always safe): the same permissive default as before, now reachable
 * only for the control-plane primitives that legitimately carry no browser
 * capability (open_session, batch, get_config, ...), never by a silent omission
 * (the completeness fitness test asserts every browser tool declares one).
 */
const TOOL_CAPABILITY_MAP = new Map<string, Capability>();

/** Record one tool's capability assignment from its colocated
 *  `host.register({ capability })` metadata (RFC 0004 P2). Idempotent for an
 *  identical re-declaration; a *conflicting* one throws (two registrations cannot
 *  disagree on one tool's gate). The only writer of the derived map. */
export function declareToolCapability(tool: string, capability: Capability): void {
  const existing = TOOL_CAPABILITY_MAP.get(tool);
  if (existing !== undefined && existing !== capability) {
    throw new Error(
      `declareToolCapability: "${tool}" already declared as "${existing}", got "${capability}"`,
    );
  }
  TOOL_CAPABILITY_MAP.set(tool, capability);
}

/** Lazy-collection seam (RFC 0004 P2). The tools layer installs a collector that
 *  runs the registration metadata once and populates the derived maps;
 *  `capabilities.ts` (a leaf) cannot import the tools layer, so the dependency is
 *  inverted through this setter. Every real entry point (`createServer`, the SDK
 *  client, the CLI, the package entry) reaches the tools-layer bootstrap, which
 *  installs the collector AND eagerly populates the map, so in production a gate
 *  read always sees the full derived rows. */
let toolMetadataCollector: (() => void) | undefined;
let toolMetadataLoaded = false;
let toolMetadataComplete = false;
/** True while the collector is mid-run. A re-entrant read during collection (the
 *  collector's own `resolveCapabilities`/`buildHost` path touches the gate) must
 *  tolerate the partially-populated map WITHOUT tripping the fail-safe; the
 *  collector is installed and running, so the map is about to be complete. */
let toolMetadataCollecting = false;
export function installToolMetadataCollector(collect: () => void): void {
  toolMetadataCollector = collect;
  // A late install (after the first read already ran the empty map) still takes
  // effect: clear the loaded flag so the next read collects.
  toolMetadataLoaded = false;
  toolMetadataComplete = false;
}
function ensureToolMetadataLoaded(): void {
  if (toolMetadataLoaded || toolMetadataCollector === undefined) return;
  const snapshot = new Map(TOOL_CAPABILITY_MAP);
  toolMetadataLoaded = true; // set before running so re-entrant declares don't recurse
  toolMetadataComplete = false;
  toolMetadataCollecting = true;
  try {
    toolMetadataCollector();
    toolMetadataComplete = true;
  } catch (e) {
    toolMetadataLoaded = false;
    toolMetadataComplete = false;
    TOOL_CAPABILITY_MAP.clear();
    for (const [tool, cap] of snapshot) {
      TOOL_CAPABILITY_MAP.set(tool, cap);
    }
    throw e;
  } finally {
    toolMetadataCollecting = false;
  }
}

/**
 * D1 fail-safe (RFC 0004 P2, SECURITY-CRITICAL): the capability gate must NEVER
 * fail OPEN. If a reader hits the derived map while it is empty AND no collector
 * was ever installed, the tools-layer bootstrap did not run, so `isToolEnabled`
 * would otherwise pass EVERYTHING through the permissive `human` default,
 * silently un-gating `eval_js` / `register_secret` / `network_body` / the engine
 * gate. Rather than fail open we throw a structured, actionable error so the
 * misconfiguration is loud and impossible to ship. The guaranteed bootstrap
 * (`tool-metadata.ts`, imported by every real entry point) is the primary
 * mechanism that keeps this throw from firing in production; this is the backstop.
 *
 * The throw is suppressed only DURING collection (the collector's own gate read
 * legitimately sees a partial map), because at that point a collector is
 * installed and running, so the map is about to be complete.
 */
function assertGateBootstrapped(): void {
  if (toolMetadataCollecting) return;
  if (TOOL_CAPABILITY_MAP.size > 0 && (toolMetadataCollector === undefined || toolMetadataComplete))
    return;
  const reason =
    toolMetadataCollector !== undefined && !toolMetadataComplete
      ? "the tool-metadata collector did not complete"
      : "the derived TOOL_CAPABILITY map is empty and no collector was installed";
  throw new Error(
    `browxai capability gate read before the tool-metadata bootstrap ran: ${reason}. Refusing to continue, ` +
      "because an empty or partial map would leave eval_js / register_secret / network_body ungated. " +
      'Import the package entry ("browxai") or call createServer before reading the capability gate.',
  );
}

/** The derived tool->capability map. Reading drives the lazy collection so the
 *  rows declared at registration are present for a standalone caller, then
 *  asserts the gate is bootstrapped (fail-safe: never returns an empty
 *  un-gated map to a consumer). */
export function toolCapabilityMap(): ReadonlyMap<string, Capability> {
  ensureToolMetadataLoaded();
  assertGateBootstrapped();
  return TOOL_CAPABILITY_MAP;
}

/** Back-compat `Record` view of the derived map for the consumers that index it
 *  by name (`TOOL_CAPABILITY[tool]`). A `Proxy` so a read both triggers the lazy
 *  collection and reflects any registration that ran after a prior read. Every
 *  access path that resolves a capability (the by-name `get`, the membership
 *  `has`, key enumeration, and the D2 `Symbol.iterator` Map-parity iterator)
 *  runs the D1 fail-safe: the gate never answers from an empty unbootstrapped
 *  map. */
export const TOOL_CAPABILITY: Record<string, Capability> = new Proxy(
  Object.create(null) as Record<string, Capability>,
  {
    get(_t, key) {
      ensureToolMetadataLoaded();
      // D2: Map-parity iteration: `for (const [tool, cap] of TOOL_CAPABILITY)`
      // and `[...TOOL_CAPABILITY]` delegate to the backing Map's iterator. Bound
      // to the Map so the internal-slot read keeps the right receiver.
      if (key === Symbol.iterator) {
        assertGateBootstrapped();
        return TOOL_CAPABILITY_MAP[Symbol.iterator].bind(TOOL_CAPABILITY_MAP);
      }
      if (typeof key !== "string") return undefined;
      assertGateBootstrapped();
      return TOOL_CAPABILITY_MAP.get(key);
    },
    has(_t, key) {
      ensureToolMetadataLoaded();
      assertGateBootstrapped();
      return typeof key === "string" && TOOL_CAPABILITY_MAP.has(key);
    },
    ownKeys() {
      ensureToolMetadataLoaded();
      assertGateBootstrapped();
      return [...TOOL_CAPABILITY_MAP.keys()];
    },
    getOwnPropertyDescriptor(_t, key) {
      ensureToolMetadataLoaded();
      assertGateBootstrapped();
      if (typeof key === "string" && TOOL_CAPABILITY_MAP.has(key)) {
        return { enumerable: true, configurable: true, value: TOOL_CAPABILITY_MAP.get(key) };
      }
      return undefined;
    },
  },
);

/*
 * Per-tool capability assignments are DERIVED (RFC 0004 P2 / D2) and live at each
 * tool's `host.register({ capability })` call (the single source of truth,
 * src/tools/host.ts), never a hand-maintained list here. The threat-model
 * rationale for each tool's capability is documented canonically in:
 *   - docs/threat-model.md ("The capability set")
 *   - docs/ai-context/architecture/capability-posture-map.md
 * The verbatim pre-P2 mapping appendix that used to sit here has been removed; see
 * those docs (and the colocated registrations) for the authoritative posture.
 */

export interface CapabilityConfig {
  enabled: ReadonlySet<Capability>;
  /** Names of tools rejected at start because their capability isn't enabled. */
  disabledTools: ReadonlyArray<{ tool: string; capability: Capability }>;
  /** Non-fatal startup warnings (e.g. a retired capability was supplied).
   *  The caller (server.ts) logs these; they never abort startup. */
  warnings: readonly string[];
  /** Where the start-time list came from, so a refusal can say why a capability
   *  is off. Set by the server from its config store; absent for a set resolved
   *  from an env alone (a unit test, the metadata collector). */
  sources?: CapabilitySources;
}

/** The inputs to the start-time capability set. The effective set is the saved
 *  list (the `project` layer over the `user` layer) when one exists, else
 *  `ceiling`, and in both cases only the names `ceiling` holds. */
export interface CapabilitySources {
  /** `BROWX_CAPABILITIES` when set, else the default set. */
  ceiling: readonly string[];
  /** True when `BROWX_CAPABILITIES` set `ceiling`. */
  ceilingFromEnv: boolean;
  /** The saved layer whose `capabilities` list won the merge, when one did. */
  saved?: { scope: "user" | "project"; list: readonly string[] };
  /** How a message names the saved config file. Never an absolute home path. */
  configFile: string;
}

/** Why a capability is off: `not-requested` when neither the environment nor
 *  the defaults ask for it, `saved-config` when they do and a saved list leaves
 *  it out, `ceiling` when a saved list asks for it and the start-time list does
 *  not allow it. */
export type CapabilityOffCause = "not-requested" | "saved-config" | "ceiling";

export interface CapabilityOffReason {
  cause: CapabilityOffCause;
  /** One or two sentences naming the source and the fix. Holds capability
   *  names, a config key and the config file label, nothing else. */
  detail: string;
}

/** Why `capability` is missing from the active set, or undefined when it is on
 *  or the set carries no sources. */
export function capabilityOffReason(
  capability: Capability,
  caps: CapabilityConfig,
): CapabilityOffReason | undefined {
  const src = caps.sources;
  if (!src || caps.enabled.has(capability)) return undefined;
  const startList = src.ceilingFromEnv
    ? "BROWX_CAPABILITIES"
    : "the default set (BROWX_CAPABILITIES is not set)";
  const assignment = `BROWX_CAPABILITIES=${[...new Set([...src.ceiling, capability])].join(",")}`;
  const restart = "then restart the server.";
  if (src.saved) {
    const { scope, list } = src.saved;
    const key = `${scope}.capabilities`;
    if (src.ceiling.includes(capability) && !list.includes(capability)) {
      return {
        cause: "saved-config",
        detail:
          `"${capability}" is in ${startList}, but the saved config file ${src.configFile} narrows it: ` +
          `its ${key} list leaves "${capability}" out, and a saved list replaces the start-time list and can only narrow it. ` +
          `Add "${capability}" to ${key} in that file or delete the key, or run reset_config({scope:"${scope}"}) ` +
          `to clear the whole ${scope} layer, ${restart}`,
      };
    }
    if (list.includes(capability)) {
      return {
        cause: "ceiling",
        detail:
          `The saved config file ${src.configFile} lists "${capability}" in ${key}, but ${startList} leaves it out. ` +
          `The start-time list is the operator's ceiling, and a saved list cannot add to it. ` +
          `Set ${assignment} in the server's environment, ${restart}`,
      };
    }
  }
  return {
    cause: "not-requested",
    detail: src.ceilingFromEnv
      ? `"${capability}" is not in BROWX_CAPABILITIES, and that list replaces the default set. Set ${assignment}, ${restart}`
      : `"${capability}" is off by default and BROWX_CAPABILITIES is not set. Set ${assignment} in the server's environment, ${restart}`,
  };
}

export function resolveCapabilities(env: NodeJS.ProcessEnv = process.env): CapabilityConfig {
  const raw = env.BROWX_CAPABILITIES?.trim();
  const list = raw
    ? raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [...DEFAULT_CAPABILITIES];
  const warnings: string[] = [];
  const live: string[] = [];
  const unknown: string[] = [];
  for (const c of list) {
    if (ALL_CAPABILITIES.includes(c as Capability)) {
      live.push(c);
    } else if (Object.prototype.hasOwnProperty.call(RETIRED_CAPABILITIES, c)) {
      // Retired, not unknown: tolerate it so an old config never crashes.
      warnings.push(
        `BROWX_CAPABILITIES: "${c}" is a retired capability: ${RETIRED_CAPABILITIES[c]}. ` +
          `It is ignored and the rest of your config still applies.`,
      );
    } else {
      unknown.push(c);
    }
  }
  if (unknown.length) {
    throw new Error(
      `BROWX_CAPABILITIES: unknown ${unknown.length === 1 ? "capability" : "capabilities"} ${unknown.map((u) => JSON.stringify(u)).join(", ")}. ` +
        `Valid: ${ALL_CAPABILITIES.join(", ")}. Fix the spelling or remove the entry, then restart the server.`,
    );
  }
  const enabled = new Set(live as Capability[]);
  const disabledTools: Array<{ tool: string; capability: Capability }> = [];
  for (const [tool, cap] of toolCapabilityMap()) {
    if (!enabled.has(cap)) disabledTools.push({ tool, capability: cap });
  }
  return { enabled, disabledTools, warnings };
}

/** Whether `capability` is NOT in the active set.
 *
 *  It exists so a caller outside the gate's home files can ask the question
 *  without spelling `caps.enabled.has(...)` itself, which the
 *  `no-inlined-capability-checks` lint rule forbids for good reason: a scattered
 *  gate is a scattered audit surface. The engine-level gate in the session
 *  factory (`EngineEntry.requiresCapability`) is the caller this was added for. */
export function capabilityMissing(capability: Capability, caps: CapabilityConfig): boolean {
  return !caps.enabled.has(capability);
}

/** Capabilities the start-time environment decides alone. A saved
 *  `capabilities` list neither turns one on nor narrows it away. Only the
 *  operator channel: a launcher-hosted safety channel, not an agent power. */
export const START_TIME_CAPABILITIES: readonly Capability[] = ["operator-channel"];

/** The start-time capabilities that are on in `caps`. */
export function startTimeCapabilitiesOn(caps: CapabilityConfig): Capability[] {
  return START_TIME_CAPABILITIES.filter((c) => caps.enabled.has(c));
}

/** `caps` with `capability` on. For a capability the start-time environment
 *  decides alone (`START_TIME_CAPABILITIES`), once the server has acted on that
 *  decision. */
export function withStartTimeCapability(
  caps: CapabilityConfig,
  capability: Capability,
): CapabilityConfig {
  if (caps.enabled.has(capability)) return caps;
  return {
    ...caps,
    enabled: new Set([...caps.enabled, capability]),
    disabledTools: caps.disabledTools.filter((d) => d.capability !== capability),
  };
}

/** Returns true iff the tool is enabled given the active capability set. */
export function isToolEnabled(tool: string, caps: CapabilityConfig): boolean {
  const cap = toolCapabilityMap().get(tool);
  if (!cap) return true; // unknown tool: pass through (human-coordination default)
  return caps.enabled.has(cap);
}
