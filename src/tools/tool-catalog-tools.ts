// The `tool_catalog` discovery tool.
//
// Registered only when the `toolProfile` config key narrows the listing (`core`
// or `agy-compact`). It names every tool the server registers and `tools/list`
// leaves out, grouped by capability, with a one-line summary each, and says how
// to reach them. The tool belongs to no capability, so the capability gate always
// lets it run. Under the `full` profile the profile leaves nothing out, so it is
// not registered and the default listing has no discovery tool.
//
// The omitted set is computed from the same predicate `tools/list` uses
// (`ToolListing.isListed`), at call time, so the two cannot disagree. One optional
// `capability` argument narrows the reply to a single group of that set. A name that
// is not a group of the set throws an error that lists the valid groups with counts.
//
// The optional `load` argument adds named tools to the listing while the server runs
// and the server sends `notifications/tools/list_changed`, so a client that honours it
// sees them on its next `tools/list`. Loading changes the listing only. A tool whose
// capability is off cannot be loaded, so a load never lists a tool the gate would
// refuse, and a call runs through the same gate whether or not the tool was loaded.

import { z } from "zod";
import { capabilityMissing, type Capability } from "../util/capabilities.js";
import { summaryOf } from "../util/tool-compact.js";
import { isCompactProfile, TOOL_CATALOG_TOOL, type ToolProfile } from "../util/tool-profile.js";
import type { ToolListing } from "../util/tool-list.js";
import type { ConfigHost, RegisterHost, ServerServicesHost } from "./host.js";
import { jsonResult } from "./json-result.js";

/** Group label for tools that declare no capability (session lifecycle, `batch`, config). */
export const NO_CAPABILITY = "none";
/** Group label for a tool with no registration record: a plugin tool. */
export const PLUGIN_GROUP = "plugin";

export { summaryOf };

/** The most tool names one `load` call takes. */
export const MAX_LOAD = 200;
const TOO_MANY = `tool_catalog: load takes at most ${MAX_LOAD} tool names per call. Split the list.`;

type CatalogHost = RegisterHost & ConfigHost & ServerServicesHost;
type CatalogListing = Pick<ToolListing, "isListed" | "isRunnable" | "load" | "onChange">;

/** The slice of the SDK's `McpServer` the list-changed notice goes through. */
export interface ListChangedNotifier {
  isConnected: () => boolean;
  server: { sendToolListChanged: () => Promise<void> };
}

export function registerToolCatalogTool(
  host: CatalogHost,
  listing: CatalogListing,
  profile: ToolProfile = "core",
  notifier?: ListChangedNotifier,
): void {
  const description = isCompactProfile(profile)
    ? "List tools omitted from this profile, grouped by capability, or `load` some into tools/list. Full docs: docs/tool-reference.md or `browxai tools <name>`."
    : "List the tools this server registers but `tools/list` leaves out under the `core` profile, grouped by capability, with a one-line summary each. Every one stays callable by name, through the same capability gate. Takes one optional `capability` to list a single group. `load` adds named tools to `tools/list` now and sends a list-changed notice; a tool whose capability is off cannot be loaded.";

  // A load changes the listing, so tell the connected stdio client. A `browxai serve`
  // daemon subscribes each socket client's server the same way (src/cli/serve-client.ts).
  listing.onChange(() => {
    if (notifier?.isConnected()) void notifier.server.sendToolListChanged().catch(() => undefined);
  });

  host.register(
    TOOL_CATALOG_TOOL,
    {
      description,
      inputSchema: {
        capability: z
          .string()
          .optional()
          .describe("Group to list: a capability name, `none` or `plugin`. Omit for all groups."),
        load: z
          .array(z.string())
          .min(1)
          .max(MAX_LOAD, TOO_MANY)
          .optional()
          .describe("Tool names to add to tools/list for the rest of this server run."),
      },
    },
    async ({ capability: only, load }) => {
      if (load === undefined) return catalogReply(host, listing, profile, only);
      if (only !== undefined) throw new Error("tool_catalog: pass capability or load, not both.");
      return loadReply(host, listing, profile, load);
    },
  );
}

/** The omitted tools, grouped by capability: every group, or the one `only` names. */
function catalogReply(
  host: CatalogHost,
  listing: CatalogListing,
  profile: ToolProfile,
  only: string | undefined,
) {
  const { registrations, caps, toolHandlers } = host;
  const groups = new Map<string, Array<{ name: string; summary: string }>>();
  let omitted = 0;
  for (const name of Object.keys(toolHandlers).sort()) {
    if (listing.isListed(name)) continue;
    const reg = registrations.get(name);
    const group = reg ? (reg.capability ?? NO_CAPABILITY) : PLUGIN_GROUP;
    const rows = groups.get(group) ?? [];
    rows.push({ name, summary: reg ? summaryOf(reg.description) : "A plugin tool." });
    groups.set(group, rows);
    omitted += 1;
  }
  const ordered = [...groups.keys()].sort((a, b) => {
    const last = (g: string) => (g === NO_CAPABILITY || g === PLUGIN_GROUP ? 1 : 0);
    return last(a) - last(b) || a.localeCompare(b);
  });
  if (only !== undefined && !groups.has(only)) {
    const valid = ordered.map((g) => `${g} (${groups.get(g)?.length ?? 0})`).join(", ");
    throw new Error(
      `tool_catalog: "${only}" is not a group of omitted tools. Valid groups, with tool counts: ${valid}. Omit capability to list every group.`,
    );
  }
  const shown = only === undefined ? ordered : [only];
  return jsonResult({
    profile,
    omitted: only === undefined ? omitted : (groups.get(only)?.length ?? 0),
    ...(only === undefined ? {} : { capability: only }),
    note:
      "These tools are registered and callable by name, through the same capability gate as every listed tool. " +
      "Each summary is only the first sentence; run `browxai tools <name>` (or read docs/tool-reference.md) for the full description and caveats. " +
      "A group with enabled false needs its capability added to BROWX_CAPABILITIES first. " +
      "Pass load with tool names to add them to tools/list now. " +
      "To list the tools the server can run, set BROWX_TOOL_PROFILE=full (or toolProfile to full with set_config) and restart the browxai server. " +
      "Tools whose capability is off stay out of the listing until BROWX_TOOL_LIST=all is set too.",
    groups: shown.map((capability) => ({
      capability,
      enabled:
        capability === NO_CAPABILITY ||
        (capability !== PLUGIN_GROUP && !capabilityMissing(capability as Capability, caps)),
      tools: groups.get(capability),
    })),
  });
}

/** Add `names` to the listing. All or nothing: an unknown name, or a tool whose
 *  capability is off, throws before anything is loaded. */
function loadReply(
  host: CatalogHost,
  listing: CatalogListing,
  profile: ToolProfile,
  names: string[],
) {
  // The schema enforces min/max/type on the wire; a direct in-process call gets the same answer.
  if (!Array.isArray(names) || names.length === 0) {
    throw new Error("tool_catalog: load requires at least one tool name.");
  }
  if (names.length > MAX_LOAD) throw new Error(TOO_MANY);
  if (!names.every((n) => typeof n === "string" && n.length > 0)) {
    throw new Error("tool_catalog: load tool names must be non-empty strings.");
  }
  const unknown = [...new Set(names.filter((name) => !Object.hasOwn(host.toolHandlers, name)))];
  if (unknown.length > 0) {
    const shown = unknown
      .slice(0, 10)
      .map((name) => (name.length > 64 ? `${name.slice(0, 64)}…` : name))
      .join(", ");
    const more = unknown.length > 10 ? ` (+${unknown.length - 10} more)` : "";
    throw new Error(
      `tool_catalog: no tool named ${shown}${more}. Call tool_catalog without load to see the names.`,
    );
  }
  const blocked = names.filter((name) => !listing.isRunnable(name));
  if (blocked.length > 0) {
    const needs = blocked
      .map((name) => `${name} (${host.registrations.get(name)?.capability ?? PLUGIN_GROUP})`)
      .join(", ");
    throw new Error(
      `tool_catalog: cannot load ${needs}: the capability is off, so the server would refuse the call. Nothing was loaded. The operator adds the capability to BROWX_CAPABILITIES and restarts the server.`,
    );
  }
  const loaded = listing.load(names);
  const alreadyListed = [...new Set(names)].filter((name) => !loaded.includes(name));
  return jsonResult({
    profile,
    loaded,
    alreadyListed,
    listChanged: loaded.length > 0,
    note: "Loaded tools stay in tools/list until the server stops. The server sent notifications/tools/list_changed when the list changed; a client that ignores it can still call these tools by name.",
  });
}
