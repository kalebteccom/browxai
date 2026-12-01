// `browxai doctor` desktop rows (RFC 0016 section 11): whether the desktop-app
// engines are set up on this machine.
//
// The group appears when `native-desktop` is on or the selected engine is a
// desktop kind. Every row is informational, passing or a warning; none fails
// doctor. The rows print app identities from the operator's own settings and
// never a window title or app content.

import type { Check } from "./doctor.js";
import {
  DESKTOP_APP_ENV,
  DESKTOP_APPS_ENV,
  DESKTOP_ENGINE_FOR,
  desktopAppsFrom,
  desktopLimitsFrom,
  desktopPlatformOf,
  desktopTargetFrom,
  formatDesktopIdentity,
  highReachCategory,
  humanIdleMsFrom,
  quitOnCloseFrom,
  treeCeilingFrom,
  type DesktopPlatform,
  type EngineKind,
} from "../engine/index.js";
import { linuxDesktopHelperRows, type LinuxDoctorDeps } from "./doctor-desktop-linux.js";
import { macosDesktopHelperRows, type MacosDesktopDoctorDeps } from "./doctor-desktop-macos.js";
import { windowsDesktopHelperRows, type WindowsDoctorDeps } from "./doctor-desktop-windows.js";

const NAME = "desktop";

export interface DesktopDoctorDeps {
  env?: NodeJS.ProcessEnv;
  hostPlatform?: string;
  /** Whether `native-desktop` is in the active capability set. */
  capabilityOn: boolean;
  selectedEngine?: EngineKind;
  macos?: MacosDesktopDoctorDeps;
  linux?: LinuxDoctorDeps;
  windows?: WindowsDoctorDeps;
}

const DESKTOP_KINDS: ReadonlySet<string> = new Set(Object.values(DESKTOP_ENGINE_FOR));

const pass = (detail: string): Check => ({ name: NAME, ok: true, detail });
const info = (detail: string): Check => ({ name: NAME, ok: true, info: true, detail });
const warn = (detail: string, fix: string): Check => ({
  name: NAME,
  ok: true,
  warn: true,
  detail,
  fix,
});

function message(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").slice(0, 200);
}

async function helperRowsFor(
  platform: DesktopPlatform,
  deps: DesktopDoctorDeps,
  env: NodeJS.ProcessEnv,
): Promise<Check[]> {
  if (platform === "macos") {
    return macosDesktopHelperRows({ env, ...deps.macos });
  }
  if (platform === "linux") {
    return linuxDesktopHelperRows({ env, ...deps.linux });
  }
  return windowsDesktopHelperRows({ env, ...deps.windows });
}

/** The desktop rows, or none when nothing asks for them. */
export async function desktopChecks(deps: DesktopDoctorDeps): Promise<Check[]> {
  const selected = deps.selectedEngine !== undefined && DESKTOP_KINDS.has(deps.selectedEngine);
  if (!deps.capabilityOn && !selected) return [];
  const env = deps.env ?? process.env;
  const hostPlatform = deps.hostPlatform ?? process.platform;
  const platform = desktopPlatformOf(hostPlatform);
  if (!platform) return [info(`no desktop-app engine serves ${hostPlatform}`)];
  const kind = DESKTOP_ENGINE_FOR[platform];
  const rows: Check[] = [];
  if (!deps.capabilityOn) {
    rows.push(
      warn(
        `the selected engine is ${deps.selectedEngine} and native-desktop is off`,
        "add native-desktop to BROWX_CAPABILITIES (off by default, loud-warned)",
      ),
    );
  }
  rows.push(info(`${kind} serves this OS; the other two desktop kinds refuse here`));
  rows.push(...allowlistRows(env, platform));
  rows.push(settingsRow(env));
  rows.push(...(await helperRowsFor(platform, deps, env)));
  return rows;
}

function allowlistRows(env: NodeJS.ProcessEnv, platform: DesktopPlatform): Check[] {
  let apps;
  try {
    apps = desktopAppsFrom(env, platform);
  } catch (err) {
    return [
      warn(message(err), `fix ${DESKTOP_APPS_ENV}; every desktop session refuses until it parses`),
    ];
  }
  if (apps.length === 0) {
    return [
      warn(
        `${DESKTOP_APPS_ENV} is unset, so every desktop session refuses`,
        `set ${DESKTOP_APPS_ENV} to the exact identities of the apps a session may reach`,
      ),
    ];
  }
  const highReach = apps.filter((id) => highReachCategory(id) !== undefined).length;
  const rows = [
    pass(
      `${DESKTOP_APPS_ENV}: ${apps.map(formatDesktopIdentity).join(", ")}` +
        (highReach > 0
          ? `; ${highReach} on the high-reach list, and each session open on one asks a person`
          : ""),
    ),
  ];
  try {
    const target = desktopTargetFrom(env, platform, apps);
    rows.push(pass(`default target ${formatDesktopIdentity(target)}`));
  } catch (err) {
    rows.push(warn(message(err), `set ${DESKTOP_APP_ENV} to one of the listed apps`));
  }
  return rows;
}

function settingsRow(env: NodeJS.ProcessEnv): Check {
  try {
    const limits = desktopLimitsFrom(env);
    const tree = treeCeilingFrom(env);
    const idle = humanIdleMsFrom(env);
    const quit = quitOnCloseFrom(env);
    return info(
      `limits ${limits.inputsPerSecond}/s, ${limits.input} inputs, ${limits.launch} launches, ` +
        `${limits.focus} focus; snapshot ${tree.maxNodes} nodes, ${tree.maxMs} ms; ` +
        `human pause ${idle} ms; quit on close ${quit ? "on" : "off"}`,
    );
  } catch (err) {
    return warn(message(err), "fix the BROWX_DESKTOP_* variable named above");
  }
}
