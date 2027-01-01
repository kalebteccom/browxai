// The `toolList` config key: which tools `tools/list` reports.
//
// `enabled` (default) lists only the tools the server can run. A tool that is left
// out still answers a call by name with the same refusal and hint: this module
// changes what is listed and nothing about what is callable.
// `all` lists every registered tool, including the ones whose capability is off. A
// disabled tool refuses at call time with a hint that says how to enable it, so an
// agent that sees it listed can learn what to ask the operator for.
//
// The capability behind each tool is the one the call-time gate reads:
// `isToolEnabled` for core tools, and the capability a plugin declared for its own
// tools. Capabilities are read once at server start, so the capability answer does
// not change while the server runs. `browxai bridge` sends `tools/list_changed` to its
// client after it reconnects to a restarted daemon.
//
// The `toolProfile` key (src/util/tool-profile.ts) narrows the same listing. A tool
// is listed when it passes the `toolList` mode first and then the profile, so `core`
// or `agy-compact` with `toolList: all` lists the core tools even where their
// capability is off.
//
// Lazy loading: under `core` or `agy-compact`, `tool_catalog` can add tools the profile
// left out to the listing while the server runs (`load`). Only a tool whose capability
// is on can be loaded, in either `toolList` mode, so loading never lists a tool the
// server cannot run. A loaded tool stays listed until the server stops, and every
// listener registered with `onChange` hears about it, so each connected client gets a
// `notifications/tools/list_changed`. The set is per process: in a `browxai serve`
// daemon a load shows in every connected client's listing, as the profile itself does.

import {
  capabilityMissing,
  isToolEnabled,
  type Capability,
  type CapabilityConfig,
} from "./capabilities.js";
import { isCoreTool, TOOL_CATALOG_TOOL, type ToolProfile } from "./tool-profile.js";

export const TOOL_LIST_MODES = ["all", "enabled"] as const;
export type ToolListMode = (typeof TOOL_LIST_MODES)[number];

export function isToolListMode(value: unknown): value is ToolListMode {
  return typeof value === "string" && (TOOL_LIST_MODES as readonly string[]).includes(value);
}

/** Parse a `BROWX_TOOL_LIST` value. Unset or blank gives `undefined`; an unknown
 *  value throws, so a typo stops the server at start. */
export function parseToolList(
  raw: string | undefined,
  source = "BROWX_TOOL_LIST",
): ToolListMode | undefined {
  const value = raw?.trim().toLowerCase();
  if (!value) return undefined;
  if (isToolListMode(value)) return value;
  throw new Error(
    `${source}: unknown value ${JSON.stringify(raw?.trim())}. Valid: ${TOOL_LIST_MODES.join(", ")}. ` +
      "Fix the spelling or remove the entry, then restart the server.",
  );
}

export interface ToolListing {
  readonly mode: ToolListMode;
  readonly profile: ToolProfile;
  /** Whether `tools/list` should report this tool. Always true in `all` mode with
   *  the `full` profile. */
  isListed: (tool: string) => boolean;
  /** Record the capabilities a plugin declared for one of its tools (empty for none). */
  notePluginTool: (tool: string, capabilities: readonly Capability[]) => void;
  /** Undo `notePluginTool` for a tool that was unregistered. */
  forgetPluginTool: (tool: string) => void;
  /** Whether the call-time gate lets this tool run: its capability is on, or for a
   *  plugin tool every capability it declared is on, as the plugin gate requires.
   *  Independent of the `toolList` mode and the profile. */
  isRunnable: (tool: string) => boolean;
  /** Whether a `load` added this tool to the listing. */
  isLoaded: (tool: string) => boolean;
  /** Add tools the profile left out to the listing. Each must be runnable, or nothing
   *  is added and this throws. Returns the names that were not listed before; when
   *  there is one or more, every `onChange` listener runs once. */
  load: (tools: readonly string[]) => string[];
  /** Run `listener` after each `load` that changed the listing. Returns an unsubscribe. */
  onChange: (listener: () => void) => () => void;
}

export function createToolListing(
  mode: ToolListMode,
  caps: CapabilityConfig,
  profile: ToolProfile = "full",
): ToolListing {
  const pluginTools = new Map<string, readonly Capability[]>();
  const loaded = new Set<string>();
  const listeners = new Set<() => void>();
  const isRunnable = (tool: string): boolean => {
    const declared = pluginTools.get(tool);
    if (declared !== undefined) return declared.every((c) => !capabilityMissing(c, caps));
    return isToolEnabled(tool, caps);
  };
  const passesMode = (tool: string): boolean => mode === "all" || isRunnable(tool);
  // Plugin tools stay listed under every profile: the operator installed them on purpose.
  const passesProfile = (tool: string): boolean =>
    profile === "full" ||
    pluginTools.has(tool) ||
    tool === TOOL_CATALOG_TOOL ||
    isCoreTool(tool) ||
    loaded.has(tool);
  const isListed = (tool: string): boolean => passesMode(tool) && passesProfile(tool);
  return {
    mode,
    profile,
    isListed,
    notePluginTool: (tool, capabilities) => {
      pluginTools.set(tool, [...capabilities]);
    },
    forgetPluginTool: (tool) => {
      pluginTools.delete(tool);
      loaded.delete(tool);
    },
    isRunnable,
    isLoaded: (tool) => loaded.has(tool),
    load: (tools) => {
      const blocked = tools.filter((tool) => !isRunnable(tool));
      if (blocked.length > 0)
        throw new Error(`cannot load ${blocked.join(", ")}: the capability is off`);
      const added = [...new Set(tools)].filter((tool) => !isListed(tool));
      for (const tool of added) loaded.add(tool);
      // A listener that throws (a client gone mid-send) must not keep the rest from hearing.
      if (added.length > 0)
        for (const listener of [...listeners]) {
          try {
            listener();
          } catch {
            // The listing changed either way; the client reads it on its next tools/list.
          }
        }
      return added;
    },
    onChange: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
