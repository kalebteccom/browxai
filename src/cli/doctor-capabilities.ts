// `browxai doctor` capabilities rows: a bad name, a list that drops defaults,
// and a saved list that narrows the start-time one.

import {
  ALL_CAPABILITIES,
  DEFAULT_CAPABILITIES,
  resolveCapabilities,
  type Capability,
  type CapabilitySources,
} from "../util/capabilities.js";
import { ConfigStore } from "../util/config-store.js";
import { docsUrl } from "../util/docs-links.js";
import { resolveWorkspace } from "../util/workspace.js";
import type { Check } from "./doctor.js";

export interface CapabilitiesRow {
  row: Check;
  /** The capabilities the server would enable; the defaults when the list is invalid. */
  enabled: ReadonlySet<Capability>;
}

export function capabilitiesRow(env: NodeJS.ProcessEnv = process.env): CapabilitiesRow {
  let resolved;
  try {
    resolved = resolveCapabilities(env);
  } catch (e) {
    return {
      row: {
        name: "capabilities",
        ok: false,
        detail: e instanceof Error ? e.message : String(e),
        fix: `fix BROWX_CAPABILITIES, see ${docsUrl.threatModelConfiguring}`,
      },
      enabled: new Set(DEFAULT_CAPABILITIES),
    };
  }
  const enabled = resolved.enabled;
  const explicit = !!env.BROWX_CAPABILITIES?.trim();
  const dangerous = [...enabled].filter((x) => x === "eval" || x === "byob-attach");
  const missing = DEFAULT_CAPABILITIES.filter((x) => !enabled.has(x));
  const detail =
    `enabled=[${[...enabled].join(", ")}]${explicit ? "" : " (default)"}` +
    (missing.length ? `  ⚠ missing: ${missing.join(", ")}` : "") +
    (dangerous.length ? `  ⚠ dangerous: ${dangerous.join(", ")}` : "");
  const fixes: string[] = [];
  if (missing.length) {
    const full = [
      ...DEFAULT_CAPABILITIES,
      ...[...enabled].filter((x) => !DEFAULT_CAPABILITIES.includes(x)),
    ];
    fixes.push(
      `your list replaces the defaults, so tools are off. Add them back: BROWX_CAPABILITIES=${full.join(",")}`,
    );
  }
  if (dangerous.length) {
    fixes.push(
      `${dangerous.join(",")} on: page text remains untrusted, review ${docsUrl.threatModelCapabilities}`,
    );
  }
  if (!fixes.length && !explicit) {
    fixes.push(
      `see ${docsUrl.threatModelCapabilities} for the full set; default is ${DEFAULT_CAPABILITIES.join(",")}`,
    );
  }
  return {
    row: {
      name: "capabilities",
      ok: true,
      warn: missing.length > 0 ? true : undefined,
      detail,
      fix: fixes.length ? fixes.join("; ") : undefined,
    },
    enabled,
  };
}

/** A warning row when a saved `capabilities` list in `<workspace>/config.json`
 *  leaves out capabilities the start-time list (`BROWX_CAPABILITIES`, else the
 *  defaults) holds, which keeps them off at the next start. Null when no saved
 *  list narrows it. A config file that does not parse is the plugins row's
 *  error to report. */
export function savedCapabilitiesRow(
  env: NodeJS.ProcessEnv = process.env,
  workspaceRoot?: string,
): Check | null {
  let src: CapabilitySources;
  try {
    // A mistyped BROWX_TOOL_LIST, BROWX_TOOL_PROFILE or BROWX_CHROMIUM_SANDBOX is
    // that row's error to report.
    const store = new ConfigStore(workspaceRoot ?? resolveWorkspace(env).root, {
      ...env,
      BROWX_TOOL_LIST: "",
      BROWX_TOOL_PROFILE: "",
      BROWX_CHROMIUM_SANDBOX: "",
    });
    src = store.capabilitySources();
  } catch {
    return null;
  }
  const saved = src.saved;
  if (!saved) return null;
  const missing = src.ceiling.filter(
    (c) => ALL_CAPABILITIES.includes(c as Capability) && !saved.list.includes(c),
  );
  if (missing.length === 0) return null;
  const key = `${saved.scope}.capabilities`;
  return {
    name: "capabilities-saved",
    ok: true,
    warn: true,
    detail: `saved config narrows ${src.ceilingFromEnv ? "BROWX_CAPABILITIES" : "the default capabilities"}: missing ${missing.join(", ")} (${key} in ${src.configFile})`,
    fix: `add them to ${key} in ${src.configFile} or delete the key, or run reset_config({scope:"${saved.scope}"}), then restart the server`,
  };
}
