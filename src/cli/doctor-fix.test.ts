import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findingsFrom, type DoctorFacts } from "../doctor/findings-from.js";
import { loadFindingsRegistry } from "../doctor/findings-registry.js";
import {
  MACOS_DESKTOP_HELPER_APP_REL,
  MACOS_HELPER_SOCKET_ENV,
  macosHelperStopMarkerPath,
} from "../engine/index.js";
import { resolveFindings, type ResolvedFinding } from "./doctor-findings.js";
import {
  CLI_FIX_HANDLERS,
  MACOS_SETTINGS_URLS,
  OFFICIAL_DOWNLOAD_URL,
  runDoctorFix,
  type FixContextOverrides,
} from "./doctor-fix.js";
import type { ClientConfigSnapshot } from "./doctor-clients.js";
import type { Lang } from "../i18n/locale.js";

const REGISTRY = loadFindingsRegistry();
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function findingsFor(facts: DoctorFacts, lang: Lang = "en"): ResolvedFinding[] {
  return resolveFindings(findingsFrom(REGISTRY, facts, "cli"), lang);
}

interface HarnessOptions {
  code?: string;
  facts: DoctorFacts;
  lang?: Lang;
  platform?: NodeJS.Platform;
  stdinIsTTY?: boolean;
  verbose?: boolean;
  appBundle?: string;
  appLauncher?: string;
  clients?: ClientConfigSnapshot;
  overrides?: FixContextOverrides;
  /** What codesign reports as the helper's team. */
  helperTeam?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/** plutil and codesign answers for a signed app and helper. */
function helperAnswer(file: string, args: readonly string[], helperTeam: string) {
  const helper = String(args.at(-1)).includes("Desktop Helper.app");
  const id = helper ? "com.kalebtec.browxai.desktop-helper" : "com.kalebtec.browxai";
  if (file === "/usr/bin/plutil") return { status: 0, stdout: id, stderr: "" };
  const team = helper ? helperTeam : "TEAM123456";
  const facts = `Identifier=${id}\nTeamIdentifier=${team}\nCodeDirectory v=1 flags=0x10000(runtime)\n`;
  return { status: 0, stdout: "", stderr: facts };
}

async function runHarness(opts: HarnessOptions) {
  let out = "";
  let err = "";
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  const findings = findingsFor(opts.facts, opts.lang ?? "en");
  const status = await runDoctorFix({
    code: opts.code,
    registry: REGISTRY,
    findings,
    context: {
      platform: opts.platform ?? "darwin",
      env: opts.env ?? {},
      home: opts.home ?? "/tmp/browxai-fix-home",
      distCli: "/opt/browxai/dist/cli.js",
      execPath: "/opt/node/bin/node",
      appBundle: opts.appBundle,
      appLauncher: opts.appLauncher,
      ownRealPaths: ["/opt/browxai/dist/cli.js"],
      commandOnPath: false,
      clients: opts.clients ?? { connected: [], stale: [], ownServer: [], entries: [] },
      verbose: opts.verbose ?? false,
      stdinIsTTY: opts.stdinIsTTY ?? true,
      lang: opts.lang ?? "en",
      out: (s) => void (out += s),
      err: (s) => void (err += s),
      run: (file, args) => {
        calls.push({ file, args });
        return { status: 0, stdout: "", stderr: "" };
      },
      helperRun: async (file, args) => {
        if (file === "/usr/bin/open") calls.push({ file, args });
        return helperAnswer(file, args, opts.helperTeam ?? "TEAM123456");
      },
      confirm: async () => true,
      uid: () => 501,
      ...opts.overrides,
    },
  });
  return { status, out, err, calls };
}

describe("doctor --fix closed action parity", () => {
  it("has 1:1 bidirectional parity with cliFixActions in findings.json and rejects prototype keys", async () => {
    const handlerKeys = Object.keys(CLI_FIX_HANDLERS);
    const registryActions = REGISTRY.cliFixActions;
    expect(handlerKeys.length).toBe(registryActions.length);
    for (const action of registryActions) {
      expect(Object.hasOwn(CLI_FIX_HANDLERS, action), action).toBe(true);
    }
    for (const key of handlerKeys) {
      expect(registryActions.includes(key), key).toBe(true);
    }

    // Prototype property names must never dispatch as fix actions
    let out = "";
    const protoFinding: ResolvedFinding = {
      spec: REGISTRY.findings[0]!,
      code: "install.node-too-old",
      area: "install",
      severity: "blocking",
      step: null,
      title: "t",
      body: "b",
      fix: "manual fix",
      fixAction: "toString",
    };
    const status = await runDoctorFix({
      code: "install.node-too-old",
      registry: REGISTRY,
      findings: [protoFinding],
      context: {
        platform: "linux",
        env: {},
        home: "/tmp/h",
        distCli: "/opt/browxai/dist/cli.js",
        execPath: "/opt/node/bin/node",
        ownRealPaths: [],
        commandOnPath: false,
        clients: { connected: [], stale: [], ownServer: [], entries: [] },
        verbose: false,
        stdinIsTTY: true,
        lang: "en",
        out: (s) => void (out += s),
        err: () => undefined,
      },
    });
    expect(status).toBe(1);
    expect(out).toContain("This finding can't be fixed automatically.");
  });
});

describe("doctor --fix <code> dispatch and validation", () => {
  it("returns 2 on an unknown finding code in en and es", async () => {
    const en = await runHarness({ code: "no.such-code", facts: { platform: "linux" }, lang: "en" });
    expect(en.status).toBe(2);
    expect(en.err).toContain("Unknown finding code: no.such-code.");

    const es = await runHarness({ code: "no.such-code", facts: { platform: "linux" }, lang: "es" });
    expect(es.status).toBe(2);
    expect(es.err).toContain("Código de hallazgo desconocido: no.such-code.");
  });

  it("returns 0 no-op when the finding is not active on this machine", async () => {
    const res = await runHarness({
      code: "command.not-on-path",
      facts: { platform: "linux", "command.onPath": true },
      lang: "en",
    });
    expect(res.status).toBe(0);
    expect(res.out).toContain("Nothing to fix for command.not-on-path.");
  });

  it("returns 1 and prints the localized instruction when a finding is not auto-fixable", async () => {
    const en = await runHarness({
      code: "browser.unavailable",
      facts: { platform: "linux", "browser.available": false },
      lang: "en",
    });
    expect(en.status).toBe(1);
    expect(en.out).toContain("This finding can't be fixed automatically.");
    expect(en.out).toContain("Google Chrome");

    const es = await runHarness({
      code: "browser.unavailable",
      facts: { platform: "linux", "browser.available": false },
      lang: "es",
    });
    expect(es.status).toBe(1);
    expect(es.out).toContain("Este hallazgo no se puede corregir automáticamente.");
  });

  it("runs service-register, service-start, and service-restart with pinned argv (never bootout)", async () => {
    const launcher = "/Applications/Browxai.app/Contents/MacOS/browxai-launcher";
    const reg = await runHarness({
      code: "service.not-registered",
      facts: { platform: "macos", "service.registered": false, "service.needsApproval": false },
      appLauncher: launcher,
    });
    expect(reg.status).toBe(0);
    expect(reg.calls).toEqual([{ file: launcher, args: ["login-item", "register"] }]);

    const start = await runHarness({
      code: "service.not-running",
      facts: { platform: "macos", "service.registered": true, "service.running": false },
      appLauncher: launcher,
    });
    expect(start.status).toBe(0);
    expect(start.calls).toEqual([{ file: launcher, args: ["login-item", "start"] }]);

    const restart = await runHarness({
      code: "service.not-answering",
      facts: {
        platform: "macos",
        "service.registered": true,
        "service.running": true,
        "service.answering": false,
      },
      appLauncher: launcher,
    });
    expect(restart.status).toBe(0);
    expect(restart.calls).toEqual([
      { file: "/bin/launchctl", args: ["kill", "SIGTERM", "gui/501/com.kalebtec.browxai.agent"] },
      { file: launcher, args: ["login-item", "start"] },
    ]);

    // Fails closed without an app launcher and surfaces the friendly reason even without --verbose
    const noApp = await runHarness({
      code: "service.not-running",
      facts: { platform: "macos", "service.registered": true, "service.running": false },
      verbose: false,
    });
    expect(noApp.status).toBe(1);
    expect(noApp.err).toContain("Couldn't fix it.");
    expect(noApp.err).toContain("requires the Browxai macOS app");
  });

  it("prints friendly reasons for open-download-page and client-use-bridge errors without --verbose", async () => {
    const linuxFail = await runHarness({
      code: "install.app-signature-invalid",
      facts: { platform: "macos", "app.installed": true, "app.signatureValid": false },
      platform: "linux",
      verbose: false,
      overrides: {
        run: () => ({ status: 1, stdout: "", stderr: "xdg-open unavailable" }),
      },
    });
    expect(linuxFail.status).toBe(1);
    expect(linuxFail.err).toContain("xdg-open unavailable");

    const winFallback = await runHarness({
      code: "install.app-signature-invalid",
      facts: { platform: "macos", "app.installed": true, "app.signatureValid": false },
      platform: "win32",
      verbose: false,
    });
    expect(winFallback.status).toBe(1);
    expect(winFallback.err).toContain(`download at ${OFFICIAL_DOWNLOAD_URL}`);

    const noMacAppBridge = await runHarness({
      code: "client.entry-own-server",
      facts: { platform: "macos", "app.installed": true, "clients.ownServer": ["cursor"] },
      platform: "linux",
      verbose: false,
    });
    expect(noMacAppBridge.status).toBe(1);
    expect(noMacAppBridge.err).toContain("requires the Browxai macOS app");
  });

  it("opens pinned macOS System Settings panes and the official download URL", async () => {
    const loginItems = await runHarness({
      code: "service.needs-approval",
      facts: { platform: "macos", "service.needsApproval": true },
    });
    expect(loginItems.status).toBe(0);
    expect(loginItems.calls).toEqual([
      { file: "/usr/bin/open", args: [MACOS_SETTINGS_URLS.loginItems] },
    ]);

    const ax = await runHarness({
      code: "permission.accessibility-missing",
      facts: {
        platform: "macos",
        "capabilities.effective": ["native-desktop"],
        "permission.accessibility": false,
      },
    });
    expect(ax.status).toBe(0);
    expect(ax.calls).toEqual([
      { file: "/usr/bin/open", args: [MACOS_SETTINGS_URLS.accessibility] },
    ]);

    const sr = await runHarness({
      code: "permission.screen-recording-missing",
      facts: {
        platform: "macos",
        "capabilities.effective": ["native-desktop"],
        "permission.screenRecording": "missing",
      },
    });
    expect(sr.status).toBe(0);
    expect(sr.calls).toEqual([
      { file: "/usr/bin/open", args: [MACOS_SETTINGS_URLS.screenRecording] },
    ]);

    const dl = await runHarness({
      code: "install.app-signature-invalid",
      facts: { platform: "macos", "app.installed": true, "app.signatureValid": false },
    });
    expect(dl.status).toBe(0);
    expect(dl.calls).toEqual([{ file: "/usr/bin/open", args: [OFFICIAL_DOWNLOAD_URL] }]);
  });

  it("starts only a verified nested desktop helper", async () => {
    const root = makeTempDir("browxai-helper-fix-");
    const appDir = join(root, "Browxai.app");
    const helperDir = join(appDir, MACOS_DESKTOP_HELPER_APP_REL);
    const runDir = join(root, "run");
    mkdirSync(helperDir, { recursive: true });
    mkdirSync(runDir, { recursive: true });
    const socket = join(runDir, "desktop-helper.sock");

    const started = await runHarness({
      code: "helper.not-running",
      facts: {
        platform: "macos",
        "capabilities.effective": ["native-desktop"],
        "helper.running": false,
      },
      appBundle: appDir,
      env: { [MACOS_HELPER_SOCKET_ENV]: socket },
    });
    expect(started.status).toBe(0);
    expect(started.calls).toHaveLength(1);
    expect(started.calls[0]!.file).toBe("/usr/bin/open");
    expect(started.calls[0]!.args.slice(-3)).toEqual(["--args", "serve", "--managed"]);

    const restarted = await runHarness({
      code: "permission.screen-recording-relaunch",
      facts: {
        platform: "macos",
        "capabilities.effective": ["native-desktop"],
        "permission.screenRecording": "needs-relaunch",
      },
      appBundle: appDir,
      env: { [MACOS_HELPER_SOCKET_ENV]: socket },
    });
    expect(restarted.status).toBe(0);
    expect(restarted.calls).toHaveLength(1);
    expect(restarted.calls[0]!.file).toBe("/usr/bin/open");

    // Symlink escape outside the app bundle must be refused
    const outside = makeTempDir("browxai-outside-");
    const evilApp = join(root, "Evil.app");
    const evilHelper = join(evilApp, MACOS_DESKTOP_HELPER_APP_REL);
    mkdirSync(dirname(evilHelper), { recursive: true });
    symlinkSync(outside, evilHelper);
    const refused = await runHarness({
      code: "helper.not-running",
      facts: {
        platform: "macos",
        "capabilities.effective": ["native-desktop"],
        "helper.running": false,
      },
      appBundle: evilApp,
      env: { [MACOS_HELPER_SOCKET_ENV]: socket },
    });
    expect(refused.status).toBe(1);
    expect(refused.calls).toEqual([]);

    // A refused helper leaves a Stop marker as it was, on a start and a restart.
    const marker = macosHelperStopMarkerPath(socket);
    writeFileSync(marker, "kept\n");
    const refusedRestart = await runHarness({
      code: "permission.screen-recording-relaunch",
      facts: {
        platform: "macos",
        "capabilities.effective": ["native-desktop"],
        "permission.screenRecording": "needs-relaunch",
      },
      appBundle: appDir,
      env: { [MACOS_HELPER_SOCKET_ENV]: socket },
      helperTeam: "OTHER00000",
    });
    expect(refusedRestart.status).toBe(1);
    expect(readFileSync(marker, "utf8")).toBe("kept\n");

    const otherTeam = await runHarness({
      code: "helper.not-running",
      facts: {
        platform: "macos",
        "capabilities.effective": ["native-desktop"],
        "helper.running": false,
      },
      appBundle: appDir,
      env: { [MACOS_HELPER_SOCKET_ENV]: socket },
      helperTeam: "OTHER00000",
    });
    expect(otherTeam.status).toBe(1);
    expect(otherTeam.calls).toEqual([]);
    expect(otherTeam.err).toContain("the helper team differs");
    expect(readFileSync(marker, "utf8")).toBe("kept\n");
  });

  it("handles command-link outcomes: link, shadowed refusal, replace confirmation, and fallback export line", async () => {
    const linkOk = await runHarness({
      code: "command.not-on-path",
      facts: { platform: "macos", "command.onPath": false },
      overrides: {
        evaluateLink: () => ({
          decision: { result: "link", reason: "link-home-directory", dir: "/safe/bin" },
          entries: [],
        }),
        writeLink: () => ({ ok: true, outcome: "created", path: "/safe/bin/browxai" }),
      },
    });
    expect(linkOk.status).toBe(0);
    expect(linkOk.out).toContain("Fixed (command.not-on-path)");

    const shadowed = await runHarness({
      code: "command.not-on-path",
      facts: { platform: "macos", "command.onPath": false },
      overrides: {
        evaluateLink: () => ({
          decision: { result: "shadowed", reason: "shadowed-by-file", dir: "/usr/local/bin" },
          entries: [],
        }),
      },
    });
    expect(shadowed.status).toBe(1);

    const replaceNonTty = await runHarness({
      code: "command.not-on-path",
      facts: { platform: "macos", "command.onPath": false },
      stdinIsTTY: false,
      overrides: {
        evaluateLink: () => ({
          decision: {
            result: "replace",
            reason: "replace-browxai",
            dir: "/safe/bin",
            oldTarget: "/old/browxai",
          },
          entries: [],
        }),
      },
    });
    expect(replaceNonTty.status).toBe(1);

    const replaceConfirmed = await runHarness({
      code: "command.not-on-path",
      facts: { platform: "macos", "command.onPath": false },
      stdinIsTTY: true,
      overrides: {
        evaluateLink: () => ({
          decision: {
            result: "replace",
            reason: "replace-browxai",
            dir: "/safe/bin",
            oldTarget: "/old/browxai",
          },
          entries: [],
        }),
        confirm: async () => true,
        writeLink: () => ({ ok: true, outcome: "replaced", path: "/safe/bin/browxai" }),
      },
    });
    expect(replaceConfirmed.status).toBe(0);
    expect(replaceConfirmed.out).toContain("hash -r");

    const fallback = await runHarness({
      code: "command.not-on-path",
      facts: { platform: "linux", "command.onPath": false },
      platform: "linux",
      overrides: {
        evaluateLink: () => ({
          decision: {
            result: "noSafeDirectory",
            reason: "no-safe-directory",
            fallback: "/home/me/.local/bin",
            exportLine: 'export PATH="$HOME/.local/bin:$PATH"',
          },
          entries: [],
        }),
        writeFallbackLink: () => ({
          ok: true,
          outcome: "created",
          path: "/home/me/.local/bin/browxai",
        }),
      },
    });
    expect(fallback.status).toBe(0);
    expect(fallback.out).toContain('export PATH="$HOME/.local/bin:$PATH"');
  });

  it("requires confirmation for client-repair and client-use-bridge, and writes atomically with backup", async () => {
    const home = makeTempDir("browxai-client-fix-");
    const cursorDir = join(home, ".cursor");
    const cursorPath = join(cursorDir, "mcp.json");
    mkdirSync(cursorDir, { recursive: true });
    writeFileSync(
      cursorPath,
      JSON.stringify({ mcpServers: { browxai: { command: "/gone/browxai", args: [] } } }, null, 2) +
        "\n",
    );

    const sys = { platform: "darwin" as const, home, env: {}, exists: () => false };
    const clients: ClientConfigSnapshot = {
      connected: ["cursor"],
      stale: ["cursor"],
      ownServer: [],
      entries: [{ id: "cursor", path: cursorPath, command: "/gone/browxai", args: [], env: {} }],
    };

    // Non-TTY fails closed and leaves file unchanged
    const nonTty = await runHarness({
      code: "client.entry-stale",
      facts: { platform: "macos", "clients.stale": ["cursor"] },
      stdinIsTTY: false,
      clients,
      overrides: { clientSystem: sys },
    });
    expect(nonTty.status).toBe(1);
    expect(readFileSync(cursorPath, "utf8")).toContain("/gone/browxai");

    // Confirmed TTY rewrites and creates .browxai-bak
    const confirmed = await runHarness({
      code: "client.entry-stale",
      facts: { platform: "macos", "clients.stale": ["cursor"] },
      stdinIsTTY: true,
      clients,
      overrides: {
        clientSystem: sys,
        confirm: async () => true,
      },
    });
    expect(confirmed.status).toBe(0);
    expect(readFileSync(cursorPath, "utf8")).toContain("/opt/browxai/dist/cli.js");
    expect(readFileSync(`${cursorPath}.browxai-bak`, "utf8")).toContain("/gone/browxai");

    // client-use-bridge switches own-server entry to bridge when confirmed
    const bridgeClients: ClientConfigSnapshot = {
      connected: ["cursor"],
      stale: [],
      ownServer: ["cursor"],
      entries: [
        {
          id: "cursor",
          path: cursorPath,
          command: "/opt/node/bin/node",
          args: ["/opt/browxai/dist/cli.js"],
          env: {},
        },
      ],
    };
    const bridged = await runHarness({
      code: "client.entry-own-server",
      facts: { platform: "macos", "app.installed": true, "clients.ownServer": ["cursor"] },
      stdinIsTTY: true,
      appBundle: "/Applications/Browxai.app",
      clients: bridgeClients,
      overrides: {
        clientSystem: sys,
        confirm: async () => true,
      },
    });
    expect(bridged.status).toBe(0);
    const parsed = JSON.parse(readFileSync(cursorPath, "utf8")) as {
      mcpServers: { browxai: { command: string; args: string[] } };
    };
    expect(parsed.mcpServers.browxai).toEqual({
      command: "/Applications/Browxai.app/Contents/Resources/bin/browxai",
      args: ["bridge"],
      env: {},
    });
  });

  it("redacts env values and never leaks other MCP servers' secrets under --fix --verbose, while preserving browxai env", async () => {
    const home = makeTempDir("browxai-verbose-redact-");
    const cursorDir = join(home, ".cursor");
    const cursorPath = join(cursorDir, "mcp.json");
    mkdirSync(cursorDir, { recursive: true });
    // Build test token values from parts so no literal credential patterns appear in source.
    const otherSecret = ["OTHER", "SRV", "TOK", "987654321"].join("_");
    const browxEnvVal = "https://preserved.example.com";
    writeFileSync(
      cursorPath,
      JSON.stringify(
        {
          mcpServers: {
            other: {
              command: "other-mcp",
              args: [],
              env: { SECRET_API_TOKEN: otherSecret },
            },
            browxai: {
              command: "/gone/browxai",
              args: [],
              env: { BROWX_ALLOWED_ORIGINS: browxEnvVal },
            },
          },
        },
        null,
        2,
      ) + "\n",
    );

    const sys = { platform: "darwin" as const, home, env: {}, exists: () => false };
    const clients: ClientConfigSnapshot = {
      connected: ["cursor"],
      stale: ["cursor"],
      ownServer: [],
      entries: [
        {
          id: "cursor",
          path: cursorPath,
          command: "/gone/browxai",
          args: [],
          env: { BROWX_ALLOWED_ORIGINS: browxEnvVal },
        },
      ],
    };

    const res = await runHarness({
      code: "client.entry-stale",
      facts: { platform: "macos", "clients.stale": ["cursor"] },
      stdinIsTTY: true,
      verbose: true,
      clients,
      overrides: { clientSystem: sys, confirm: async () => true },
    });
    expect(res.status).toBe(0);
    // Neither the other server's secret nor browxai's own env value may appear in verbose output.
    expect(res.out).not.toContain(otherSecret);
    expect(res.out).not.toContain("SECRET_API_TOKEN");
    expect(res.out).not.toContain("other-mcp");
    expect(res.out).not.toContain(browxEnvVal);
    expect(res.out).toContain("BROWX_ALLOWED_ORIGINS");
    expect(res.out).toContain("[redacted]");

    // Existing browxai env var and other server entry both survive intact on disk.
    const onDisk = JSON.parse(readFileSync(cursorPath, "utf8")) as {
      mcpServers: {
        other: { env: Record<string, string> };
        browxai: { command: string; env: Record<string, string> };
      };
    };
    expect(onDisk.mcpServers.other.env.SECRET_API_TOKEN).toBe(otherSecret);
    expect(onDisk.mcpServers.browxai.env.BROWX_ALLOWED_ORIGINS).toBe(browxEnvVal);
  });

  it("aborts with a friendly localized message if the config changes during confirmation (TOCTOU)", async () => {
    const home = makeTempDir("browxai-toctou-fix-");
    const cursorDir = join(home, ".cursor");
    const cursorPath = join(cursorDir, "mcp.json");
    mkdirSync(cursorDir, { recursive: true });
    writeFileSync(
      cursorPath,
      JSON.stringify({ mcpServers: { browxai: { command: "/gone/browxai", args: [] } } }, null, 2) +
        "\n",
    );
    const sys = { platform: "darwin" as const, home, env: {}, exists: () => false };
    const clients: ClientConfigSnapshot = {
      connected: ["cursor"],
      stale: ["cursor"],
      ownServer: [],
      entries: [{ id: "cursor", path: cursorPath, command: "/gone/browxai", args: [], env: {} }],
    };

    const mutated =
      JSON.stringify(
        { mcpServers: { browxai: { command: "/external-edit", args: [] } } },
        null,
        2,
      ) + "\n";
    const res = await runHarness({
      code: "client.entry-stale",
      facts: { platform: "macos", "clients.stale": ["cursor"] },
      stdinIsTTY: true,
      verbose: false,
      lang: "es",
      clients,
      overrides: {
        clientSystem: sys,
        confirm: async () => {
          writeFileSync(cursorPath, mutated);
          return true;
        },
      },
    });
    expect(res.status).toBe(1);
    expect(res.err).toContain("cambió durante la confirmación");
    expect(readFileSync(cursorPath, "utf8")).toBe(mutated);
  });
});

describe("doctor --fix interactive walk (no code)", () => {
  it("refuses to run when stdin is not a TTY (en and es)", async () => {
    const en = await runHarness({
      facts: { platform: "macos", "command.onPath": false },
      stdinIsTTY: false,
      lang: "en",
    });
    expect(en.status).toBe(1);
    expect(en.err).toContain("Run browxai doctor --fix in a terminal");

    const es = await runHarness({
      facts: { platform: "macos", "command.onPath": false },
      stdinIsTTY: false,
      lang: "es",
    });
    expect(es.status).toBe(1);
    expect(es.err).toContain("Ejecuta browxai doctor --fix en una terminal");
  });

  it("reports nothing fixable and exits 0 when no active findings have CLI actions", async () => {
    const res = await runHarness({
      facts: { platform: "linux", "browser.available": false },
      stdinIsTTY: true,
    });
    expect(res.status).toBe(0);
    expect(res.out).toContain("No fixable findings on this machine.");
  });

  it("walks each fixable finding, applies confirmed ones, and skips declined ones", async () => {
    const answers = [true, false];
    let idx = 0;
    const launcher = "/Applications/Browxai.app/Contents/MacOS/browxai-launcher";
    const res = await runHarness({
      facts: {
        platform: "macos",
        "command.onPath": false,
        "service.registered": false,
        "service.needsApproval": false,
      },
      appLauncher: launcher,
      stdinIsTTY: true,
      overrides: {
        confirm: async () => answers[idx++] ?? false,
        evaluateLink: () => ({
          decision: { result: "link", reason: "link-home-directory", dir: "/safe/bin" },
          entries: [],
        }),
        writeLink: () => ({ ok: true, outcome: "created", path: "/safe/bin/browxai" }),
      },
    });
    expect(res.status).toBe(0);
    expect(res.out).toContain("Fixed (command.not-on-path)");
    expect(res.out).toContain("Skipped.");
    expect(res.calls).toEqual([]);
  });
});
