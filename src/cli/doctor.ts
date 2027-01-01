// `browxai doctor` — environment + connectivity health-check ().
//
// Prints a short summary by default: one ✓/✗ line per area, failures first, each
// with its next step. `--verbose` prints every row (− marks purely informational
// rows, which get an `enable with:` line when their lane is not ready; ⚠ marks a
// warning with a fix line, which never fails doctor). Exits 0 iff no check
// fails, 1 otherwise, 2 for a bad flag. Writes to stdout (this is a CLI
// subcommand, not the MCP server — stdout is fine here).

import { existsSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DoctorFacts } from "../doctor/findings-from.js";
import { loadFindingsRegistry } from "../doctor/findings-registry.js";
import type { SetupRecordRead } from "../setup/setup-record-file.js";
import type { Capability } from "../util/capabilities.js";
import { confirmHookRows } from "./doctor-confirm-hooks.js";
import { resolveConfig } from "../util/config.js";
import { sanitizeUrlsInText } from "../util/url-sanitizer.js";
import { resolveOriginPolicy, describePolicy } from "../policy/origin.js";
import { resolveWorkspace } from "../util/workspace.js";
import { ConfigStore } from "../util/config-store.js";
import { pluginChecks } from "./doctor-plugins.js";
import { probeCdp } from "./doctor-cdp.js";
import { attachCapabilityCheck, cdpAttachRow } from "./doctor-attach.js";
import { capabilitiesRow, savedCapabilitiesRow } from "./doctor-capabilities.js";
import { toolListRow } from "./doctor-tool-list.js";
import { toolProfileRow } from "./doctor-tool-profile.js";
import { chromiumSandboxRow } from "./doctor-chromium-sandbox.js";
import { macosAppCheckDetailed } from "./doctor-macos-daemon.js";
import { windowsAppCheck } from "./doctor-windows-app.js";
import { runtimeRow } from "./doctor-runtime.js";
import { iosDeviceChecks } from "./doctor-ios-device.js";
import { androidDeviceChecks, androidPinchChecks } from "./doctor-android-device.js";
import { desktopChecks } from "./doctor-desktop.js";
import { probeWindowsEnv } from "./doctor-windows-env.js";
import {
  chromeCheck,
  chromiumCheck,
  configuredChannel,
  firefoxCheck,
  webkitCheck,
  androidCheck,
  safariCheck,
  electronCheck,
} from "./doctor-engines.js";
import {
  DESKTOP_ENGINE_FOR,
  IMPLEMENTED_ENGINES,
  resolveEngineSelection,
  UnknownEngineError,
  type EngineKind,
} from "../engine/index.js";
import { docsUrl } from "../util/docs-links.js";
import { resolveCliLang } from "./cli-lang.js";
import { findInstalledChrome } from "./chrome-launch.js";
import { DOCTOR_USAGE, parseDoctorArgs } from "./doctor-args.js";
import type { ClientConfigSnapshot } from "./doctor-clients.js";
import { collectDoctorState, probeCommandPath } from "./doctor-facts.js";
import type { RunDoctorFixOptions } from "./doctor-fix.js";
import { finishDoctor } from "./doctor-report.js";
import type { ClientSystem } from "./init-clients.js";
import { appWrapperOf, runningAppBundle, type CommandRunner } from "./macos-app.js";
import { runtimeLauncherFor } from "./runtime-layout.js";
import {
  realExecutable,
  realPaths,
  SHORT_COMMAND,
  type ExecutableLookup,
} from "./short-command.js";
import { DEFAULT_LANG, type Lang } from "../i18n/locale.js";
import { createTranslator } from "../i18n/translate.js";
import { isBundledChannel } from "../session/chromium-launch-posture.js";

export { DOCTOR_USAGE, parseDoctorArgs, type DoctorOpts } from "./doctor-args.js";

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
  /** How to turn on an opt-in lane that is not ready. Printed as `enable with:`
   *  under an informational row, and only when the row sets it. */
  enable?: string;
  /** Informational row — printed with − instead of ✓/✗; never fails doctor. */
  info?: boolean;
  /** Warning row: ok, so it never fails doctor, but printed with ⚠ and its
   *  `fix` line. */
  warn?: boolean;
  /** Stable finding code from `src/doctor/findings.json` when this row raised one. */
  findingCode?: string;
}

/** Seams a test or the command registration can set. */
export interface DoctorDeps {
  /** The language of the catalog lines. English by default; the command
   *  registration passes the one the process resolved. */
  lang?: Lang;
  /** Whether the first `browxai` on PATH is one of `own`. */
  onPath?: (own: readonly string[]) => boolean;
  /** Override setup record reading in tests. */
  readRecord?: () => SetupRecordRead;
  /** Override client config inspection in tests. */
  clientSystem?: ClientSystem;
  /** Override stdin TTY detection for `--fix` tests. */
  stdinIsTTY?: boolean;
  /** Override colour/dim output detection. */
  colour?: boolean;
  /** Override fix action dependencies in tests. */
  fixDeps?: Partial<RunDoctorFixOptions["context"]>;
  /** Override external command runner for probes. */
  runCommand?: CommandRunner;
  /** Override binary lookup on PATH. */
  lookupBinary?: ExecutableLookup;
  /** Deterministic test override: bypasses live probes with supplied checks and facts. */
  snapshot?: {
    readonly checks: readonly Check[];
    readonly facts: DoctorFacts;
    readonly completedOnce: boolean;
    readonly clients?: ClientConfigSnapshot;
    readonly providerName?: string;
    readonly detailsByCode?: Record<string, string[]>;
    readonly appBundle?: string;
    readonly appLauncher?: string;
    readonly command?: string;
  };
}

export async function runDoctor(
  args: readonly string[] = [],
  deps: DoctorDeps = {},
): Promise<number> {
  const opts = parseDoctorArgs(args);
  if (!opts) {
    process.stderr.write(DOCTOR_USAGE);
    return 2;
  }
  const lang =
    opts.lang !== undefined
      ? resolveCliLang({ flag: opts.lang, env: process.env, readRecord: deps.readRecord }).lang
      : (deps.lang ?? DEFAULT_LANG);
  const { t } = createTranslator(lang);
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const distCli = resolve(__dirname, "../cli.js");
  const launcher = runtimeLauncherFor(distCli, process.env);
  const registry = loadFindingsRegistry();

  if (deps.snapshot) {
    return finishDoctor({
      opts,
      lang,
      distCli,
      launcher,
      registry,
      checks: deps.snapshot.checks.map((c) => ({ ...c })),
      facts: deps.snapshot.facts,
      completedOnce: deps.snapshot.completedOnce,
      clients: deps.snapshot.clients ?? { connected: [], stale: [], ownServer: [], entries: [] },
      providerName: deps.snapshot.providerName,
      detailsByCode: deps.snapshot.detailsByCode,
      appBundle: deps.snapshot.appBundle,
      appLauncher: deps.snapshot.appLauncher,
      own: realPaths([distCli, launcher]),
      commandOnPath: deps.snapshot.facts["command.onPath"] === true,
      command: deps.snapshot.command ?? "browxai",
      stdinIsTTY: deps.stdinIsTTY,
      colour: deps.colour,
      fixDeps: deps.fixDeps,
    });
  }

  /** A path, shown only under `--verbose`. */
  const where = (path: string): string =>
    opts.verbose ? ` ${t("detail.location", { path })}` : "";
  const checks: Check[] = [];

  // 0. Node version. package.json `engines` is >=22; npm only warns on a
  // mismatch, so doctor is where an older Node gets named.
  const nodeVersion = process.versions.node;
  const nodeMajor = Number(nodeVersion.split(".")[0]);
  if (nodeMajor >= 22) {
    checks.push({ name: "node", ok: true, detail: `v${nodeVersion}` });
  } else {
    checks.push({
      name: "node",
      ok: false,
      detail: `v${nodeVersion}, browxai needs Node 22 or later`,
      fix: "install Node 22 or later (nodejs.org, or `nvm install 22`) and reinstall browxai",
    });
  }

  // 1. dist/cli.js built? The age only means something in a source checkout,
  // where a stale build is a real failure mode. An installed package ships
  // dist/ and no src/, and doctor is already running from it, so it gets no row.
  const isSourceCheckout = existsSync(resolve(__dirname, "../../src/cli.ts"));
  const distCliExists = existsSync(distCli);
  if (distCliExists) {
    if (isSourceCheckout) {
      const age = Math.floor((Date.now() - statSync(distCli).mtimeMs) / 86_400_000);
      checks.push({ name: "build", ok: true, detail: `dist/cli.js exists (${age}d old)` });
    }
  } else {
    checks.push({
      name: "build",
      ok: false,
      detail: `${t("doctor.install.incomplete.body")}${where(distCli)}`,
      fix: t("doctor.fix.reinstall"),
    });
  }

  // 1b. macOS only: does browxai run from the signed Browxai app, and what does its
  // signature say, and does the app's daemon answer on its socket? No row elsewhere.
  // Informational: it warns, it never fails doctor.
  const macosApp = await macosAppCheckDetailed({ verbose: opts.verbose, lang });
  if (macosApp) checks.push(macosApp.row);

  // 1b2. Windows only: MSIX package state, signature kind, StartupTask status,
  // seal key strength, and daemon pipe reachability (RFC 0028 section 7.3).
  // Informational or warning only; never fails doctor.
  const windowsApp = await windowsAppCheck();
  if (windowsApp) checks.push(windowsApp);

  // 1c. Whether browxai runs from a runtime directory that updates it, and what
  // that runtime's updater last found. Reads local files only.
  checks.push(runtimeRow());

  // 2. $BROWX_WORKSPACE writable?
  let workspaceWritable = false;
  let workspaceRoot: string | undefined;
  try {
    const ws = resolveWorkspace();
    workspaceRoot = ws.root;
    const probe = ws.sub("doctor-probe");
    if (existsSync(probe)) {
      workspaceWritable = true;
      checks.push({ name: "workspace", ok: true, detail: `${ws.root} (writable)` });
    } else {
      checks.push({
        name: "workspace",
        ok: false,
        detail: `${t("doctor.workspace.not-writable.body")}${where(ws.root)}`,
        fix: "check permissions; set BROWX_WORKSPACE to a writable dir",
      });
    }
  } catch (e) {
    checks.push({
      name: "workspace",
      ok: false,
      detail: sanitizeUrlsInText(e instanceof Error ? e.message : String(e)),
      fix: "set BROWX_WORKSPACE to an absolute path you own",
    });
  }

  // 3. BROWX_TEST_ATTRIBUTES configured (default or explicit).
  const config = resolveConfig();
  const explicit = !!process.env.BROWX_TEST_ATTRIBUTES;
  checks.push({
    name: "test-attrs",
    ok: true,
    detail: `${config.testAttributes.join(",")}${explicit ? " (BROWX_TEST_ATTRIBUTES set)" : " (default)"}`,
    fix: explicit
      ? undefined
      : "set BROWX_TEST_ATTRIBUTES if your codebase uses non-default conventions (e.g. add `data-type`)",
  });

  // 4. BROWX_ATTACH_CDP — if set, can we reach it?
  const cdpEnv = process.env.BROWX_ATTACH_CDP?.trim();
  if (cdpEnv) {
    checks.push(cdpAttachRow(cdpEnv, await probeCdp(cdpEnv)));
  } else {
    // Not configured. Probe the default port anyway — adopters with a Chrome
    // already running may want to be told "you could attach to that, you know."
    const reachable = await probeCdp("http://127.0.0.1:9222");
    if (reachable.ok) {
      checks.push({
        name: "cdp-attach",
        ok: true,
        detail: `BROWX_ATTACH_CDP unset, but a Chrome is reachable at 127.0.0.1:9222 (${reachable.version}). To attach to it, use the \`browxai-attached\` MCP entry that \`browxai init\` writes.`,
      });
    } else {
      checks.push({
        name: "cdp-attach",
        ok: true,
        detail:
          "BROWX_ATTACH_CDP is not set, so browxai launches its own browser (managed mode). Nothing to attach to.",
      });
    }
  }

  // 5. Capabilities ( security model).
  const capabilities = capabilitiesRow();
  const enabledCapabilities: ReadonlySet<Capability> = capabilities.enabled;
  checks.push(capabilities.row);
  const narrowed = capabilities.row.ok ? savedCapabilitiesRow() : null;
  if (narrowed) checks.push(narrowed);
  if (capabilities.row.ok) {
    const attachWarn = attachCapabilityCheck(cdpEnv, enabledCapabilities);
    if (attachWarn) checks.push(attachWarn);
  }

  // 6. Confirm-required hooks.
  checks.push(...confirmHookRows());

  // 6b. Which tools `tools/list` reports.
  checks.push(toolListRow());

  // 6c. How many tools `tools/list` reports.
  checks.push(toolProfileRow());

  // 7. Origin policy.
  try {
    const policy = resolveOriginPolicy();
    const noAllowlist = policy.allowed.length === 0;
    checks.push({
      name: "origins",
      ok: true,
      detail: describePolicy(policy),
      fix: noAllowlist
        ? "no allowlist set, so navigation is not limited to chosen sites. Set BROWX_ALLOWED_ORIGINS to limit it, see " +
          docsUrl.threatModelOrigins
        : undefined,
    });
  } catch (e) {
    checks.push({
      name: "origins",
      ok: false,
      detail: sanitizeUrlsInText(e instanceof Error ? e.message : String(e)),
      fix:
        "BROWX_ALLOWED_ORIGINS / BROWX_BLOCKED_ORIGINS: comma-separated absolute URLs (https://app.example.com or https://*.example.com), see " +
        docsUrl.threatModelOrigins,
    });
  }

  // 8. Browser for managed mode. A session with no channel launches the
  // installed Google Chrome and is refused without it; channel "chromium" is the
  // opt-in for the bundled build. So doctor fails on a missing Chrome when no
  // channel is configured, and on a missing bundled build when "chromium" is.
  // 8a2/8a3 follow with the opt-in firefox + webkit binary probes. All are
  // per-engine availability probes — see src/cli/doctor-engines.ts.
  const channel = configuredChannel();
  const installedChrome = findInstalledChrome();
  checks.push(chromeCheck(() => installedChrome, channel));
  const bundledChromium = await chromiumCheck(isBundledChannel(channel));
  checks.push(bundledChromium);
  const browserAvailable =
    installedChrome !== undefined || (bundledChromium.ok && bundledChromium.enable === undefined);
  // 8a1. Whether those launches run with Chromium's OS sandbox on this host.
  checks.push(chromiumSandboxRow());
  checks.push(await firefoxCheck());
  checks.push(await webkitCheck());

  // 8a4. Android availability (opt-in fourth engine — `browserType:"android"`).
  // The full-fidelity real-profile BYOB lane: real Chrome-on-Android over adb +
  // CDP. Informational — Android is opt-in + needs a physically
  // connected device, so a missing adb / no device / closed Chrome NEVER fails
  // doctor; it just reports how far the chain reaches (adb present → device ready
  // → Chrome socket reachable). Probes without opening a session: lists devices,
  // and if one is ready, forwards the socket + probes /json/version, then removes
  // the forward.
  checks.push(await androidCheck());

  // 8a4b. Safari availability (opt-in engine, macOS only). Informational: a
  // missing safaridriver or a non-macOS host reports how to enable it and never
  // fails doctor.
  checks.push(safariCheck());

  // 8a5. Electron availability (opt-in attach-only engine — a running desktop
  // Electron app over its `--remote-debugging-port`). Informational, and it
  // exists because this lane's whole risk is the operator not being sure what
  // BROWX_ATTACH_CDP points at. Reads `/json/version` off the endpoint and names
  // the app + Electron version from the protocol; opens no session and holds no
  // CDP handle. Unset endpoint, unreachable endpoint, and "that is ordinary
  // Chrome" are all reported states, never failures.
  checks.push(await electronCheck());

  // 8b. SELECTED browser engine. Resolves the operator's choice from
  // `BROWX_ENGINE`, falling back to chromium (see src/engine/select.ts). Doctor
  // rejects `--engine` in its own argument parser, so only the env var counts
  // here. Reports which engine the server WOULD
  // run on, and points at the per-engine availability row above (chromium /
  // firefox / webkit / android / safari / electron — those checks always run) so
  // the operator can see the selected engine's readiness in one glance. Chromium + Firefox + WebKit +
  // Android are wired; the seam lets each engine be an adapter (see src/engine/).
  // An invalid selection is reported here (and never fails doctor — it's the same
  // structured "implemented engines: …" message the server prints, surfaced as a
  // ✗ so the operator sees it). Informational otherwise.
  let selectedEngine: EngineKind = "chromium";
  let engineSelectionError: string | undefined;
  try {
    selectedEngine = resolveEngineSelection([]) ?? "chromium";
  } catch (e) {
    engineSelectionError = sanitizeUrlsInText(
      e instanceof UnknownEngineError ? e.message : e instanceof Error ? e.message : String(e),
    );
  }
  if (engineSelectionError) {
    checks.push({
      name: "engine",
      ok: false,
      detail: engineSelectionError,
      fix: `set BROWX_ENGINE (or --engine) to one of: ${IMPLEMENTED_ENGINES.join(", ")}`,
    });
  } else {
    const explicit = !!process.env.BROWX_ENGINE?.trim();
    // The availability row matching the selected engine ran above (chromium ✓,
    // firefox/webkit/android −). Name it so doctor's engine line is self-contained.
    const readinessRow =
      selectedEngine === "chromium"
        ? "see `chromium` row above"
        : `see \`${selectedEngine}\` row above`;
    checks.push({
      name: "engine",
      ok: true,
      info: true,
      detail:
        `${selectedEngine}${explicit ? "" : " (default)"}, ${readinessRow}; ` +
        `implemented: ${IMPLEMENTED_ENGINES.join(", ")}`,
    });
  }

  // 8c. The ios-app engine's physical-device target. Rows only when
  // BROWX_IOS_TARGET is `device` or the selected engine is `ios-app`. They warn,
  // they never fail doctor.
  checks.push(...(await iosDeviceChecks({ iosEngineSelected: selectedEngine === "ios-app" })));

  // 8c2. The android-app engine's physical-device lane (RFC 0017 section 5).
  // Rows only when BROWX_ANDROID_DEVICE_ALLOWLIST is non-empty or the selected
  // engine is `android-app`. Every row warns or informs; none fails doctor.
  checks.push(
    ...(await androidDeviceChecks({
      androidAppEngineSelected: selectedEngine === "android-app",
    })),
  );
  checks.push(
    ...androidPinchChecks({
      androidAppEngineSelected: selectedEngine === "android-app",
    }),
  );

  // 8d. The desktop-app engines (RFC 0016 section 11). Rows only when
  // native-desktop is on or a desktop kind is selected. They never fail doctor.
  const desktopRows = await desktopChecks({
    capabilityOn: enabledCapabilities.has("native-desktop"),
    selectedEngine,
  });
  checks.push(...desktopRows);

  // 8e. Windows only: host facts for the `windows.*` findings (long paths,
  // PowerShell policy, the browxai.cmd shim, session kind, OneDrive, the
  // desktop helper's signature). Nothing is probed on macOS or Linux.
  const windowsEnv = probeWindowsEnv({
    workspaceRoot,
    desktopActive:
      enabledCapabilities.has("native-desktop") || selectedEngine === DESKTOP_ENGINE_FOR.windows,
  });

  // 9. Plugins — declaration / install drift / lock health / manifest
  // sanity. Pure inspection of the same files the runtime's resolution
  // stage reads; doctor NEVER executes a plugin's register module.
  try {
    const ws = resolveWorkspace();
    // A mistyped BROWX_TOOL_LIST, BROWX_TOOL_PROFILE or BROWX_CHROMIUM_SANDBOX is
    // that row's error to report.
    const store = new ConfigStore(ws.root, {
      ...process.env,
      BROWX_TOOL_LIST: "",
      BROWX_TOOL_PROFILE: "",
      BROWX_CHROMIUM_SANDBOX: "",
    });
    checks.push(
      ...pluginChecks({
        workspaceRoot: ws.root,
        enabledCapabilities,
        extraDeclared: store.resolve().plugins,
      }),
    );
  } catch (e) {
    checks.push({
      name: "plugins",
      ok: false,
      detail: sanitizeUrlsInText(e instanceof Error ? e.message : String(e)),
      fix: "inspect <workspace>/plugins.json, plugins-lock.json and plugins/node_modules/ by hand",
    });
  }

  // Collect structured facts + findings from the shared registry, then print or fix.
  const app = macosApp?.app ?? runningAppBundle();
  const own = realPaths([distCli, launcher, app === undefined ? undefined : appWrapperOf(app)]);
  const commandPath =
    deps.onPath !== undefined
      ? { onPath: deps.onPath(own), shadowed: false }
      : probeCommandPath({
          pathValue: process.env.PATH,
          platform: process.platform,
          own,
          lookup: deps.lookupBinary ?? realExecutable,
        });
  const installKind = app !== undefined ? "app" : launcher !== undefined ? "runtime" : "npm";
  const state = collectDoctorState({
    platform: process.platform,
    nodeMajor,
    distCliExists,
    installKind,
    macosApp,
    workspaceWritable,
    browserAvailable,
    enabledCapabilities,
    savedListNarrows: narrowed !== null,
    desktopRows,
    commandPath,
    env: process.env,
    clientSystem: deps.clientSystem,
    readRecord: deps.readRecord,
    run: deps.runCommand,
    lookupBinary: deps.lookupBinary,
    windowsEnv,
  });

  const command = !commandPath.onPath
    ? "npx -y browxai"
    : app === undefined
      ? SHORT_COMMAND
      : `${SHORT_COMMAND} bridge`;

  return finishDoctor({
    opts,
    lang,
    distCli,
    launcher,
    registry,
    checks,
    facts: state.facts,
    completedOnce: state.completedOnce,
    clients: state.clients,
    providerName: state.providerName,
    detailsByCode: state.detailsByCode,
    appBundle: app,
    appLauncher: macosApp?.launcher,
    workspace: workspaceRoot,
    own,
    commandOnPath: commandPath.onPath === true,
    command,
    stdinIsTTY: deps.stdinIsTTY,
    colour: deps.colour,
    fixDeps: deps.fixDeps,
  });
}
