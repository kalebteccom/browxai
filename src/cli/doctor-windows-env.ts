// `browxai doctor` Windows host facts for the shared findings registry.
//
// On win32 this probes the host (LongPathsEnabled, PowerShell execution policy,
// the browxai.cmd shim on PATH, the session kind, OneDrive folders, the desktop
// helper's Authenticode state) and returns `DoctorFacts` keys plus verbose
// detail lines. `findingsFrom` turns them into the `windows.*` findings of
// src/doctor/findings.json. On macOS and Linux it returns undefined and probes
// nothing. Every system call goes through injected deps, so tests fake win32
// on any host.
//
// Every System32 tool runs by absolute path from `windowsSystemToolPath`. A
// bare name lets Windows search the current directory before PATH.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { win32 } from "node:path";
import type { DoctorFacts } from "../doctor/findings-from.js";
import {
  DEFAULT_HELPER_DIRNAME,
  HELPER_DIR_ENV,
  helperBinaryName,
} from "../engine/adapters/desktop/helper-layout.js";
import {
  getEnvValue,
  resolveWindowsPowerShellPath,
  windowsSystemToolPath,
} from "../util/win32-fs.js";

const POWERSHELL_TIMEOUT_MS = 10_000;
const DEFAULT_TIMEOUT_MS = 3_000;

/** Workspace path length at or above which disabled long paths raise a finding. */
export const WINDOWS_LONG_PATH_THRESHOLD = 100;
/** Path segment count at or above which disabled long paths raise a finding. */
export const WINDOWS_LONG_PATH_DEPTH_THRESHOLD = 6;

/** Prints `<Status>|<signer subject>` for the file in `BROWX_DOCTOR_TARGET_PATH`.
 *  The path travels in the environment so it is never parsed as PowerShell. */
export const AUTHENTICODE_SCRIPT =
  "$s = Get-AuthenticodeSignature -LiteralPath $env:BROWX_DOCTOR_TARGET_PATH; Write-Output ($s.Status.ToString() + '|' + ($s.SignerCertificate.Subject))";

/** Timeout for one doctor probe. PowerShell cold starts are slow on Windows. */
export function windowsProbeTimeoutMs(cmd: string): number {
  const base = win32.basename(cmd).toLowerCase();
  return base === "powershell.exe" ? POWERSHELL_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
}

export interface WindowsEnvCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export type WindowsEnvCommandRunner = (
  cmd: string,
  args: readonly string[],
  opts?: { env?: NodeJS.ProcessEnv },
) => WindowsEnvCommandResult;

export interface WindowsEnvDoctorDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  workspaceRoot?: string;
  profileRoot?: string;
  /** True when `native-desktop` is on or `windows-app` is the selected engine. */
  desktopActive?: boolean;
  run?: WindowsEnvCommandRunner;
  exists?: (path: string) => boolean;
  npmPrefix?: string;
  /** Current Windows session ID. 0 is the services session. */
  sessionId?: number;
  helperBinaryPath?: string;
  helperBinDir?: string;
}

export interface WindowsEnvProbe {
  readonly facts: Partial<DoctorFacts>;
  /** Verbose detail lines keyed by finding code. */
  readonly detailsByCode: Record<string, string[]>;
}

const defaultRun: WindowsEnvCommandRunner = (cmd, args, opts) => {
  try {
    const stdout = execFileSync(cmd, [...args], {
      timeout: windowsProbeTimeoutMs(cmd),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...(opts?.env ? { env: { ...process.env, ...opts.env } } : {}),
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { status?: number | null; stdout?: string | Buffer; stderr?: string | Buffer };
    return {
      status: typeof e.status === "number" ? e.status : null,
      stdout: e.stdout ? String(e.stdout) : "",
      stderr: e.stderr ? String(e.stderr) : "",
    };
  }
};

const envGet = (env: NodeJS.ProcessEnv, key: string): string | undefined =>
  getEnvValue(env, key, "win32");

function normalizeWinPath(raw: string): string {
  return raw
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .replace(/\//g, "\\")
    .replace(/\\+$/, "");
}

function pathDepth(raw: string): number {
  const cleaned = normalizeWinPath(raw).replace(/^[A-Za-z]:\\?/, "");
  return cleaned.split("\\").filter(Boolean).length;
}

/** True when a Windows path is long or deep enough to risk MAX_PATH failures. */
export function isLongWindowsPath(path: string | undefined): boolean {
  if (!path) return false;
  const cleaned = normalizeWinPath(path);
  return (
    cleaned.length >= WINDOWS_LONG_PATH_THRESHOLD ||
    pathDepth(cleaned) >= WINDOWS_LONG_PATH_DEPTH_THRESHOLD
  );
}

/** Parse `reg.exe query ... /v LongPathsEnabled` output. A missing value means off. */
export function parseLongPathsRegistryOutput(res: WindowsEnvCommandResult): boolean | undefined {
  if (res.status === 0) {
    const match = /LongPathsEnabled\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)/i.exec(res.stdout);
    if (!match) return undefined;
    const raw = match[1]!;
    const value = raw.toLowerCase().startsWith("0x") ? parseInt(raw, 16) : Number(raw);
    return value === 1;
  }
  if (res.status === 1 && /unable to find/i.test(`${res.stderr}\n${res.stdout}`)) {
    return false;
  }
  return undefined;
}

/** Parse `Get-ExecutionPolicy` output into a known policy name. */
export function parsePowerShellPolicy(res: WindowsEnvCommandResult): string | undefined {
  if (res.status !== 0) return undefined;
  const line = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return undefined;
  const match = /^(Restricted|AllSigned|RemoteSigned|Unrestricted|Bypass|Undefined)$/i.exec(line);
  return match?.[1];
}

/** Policies that refuse the unsigned `browxai.ps1` shim npm writes. */
const BLOCKING_PS_POLICIES: ReadonlySet<string> = new Set(["restricted", "allsigned"]);

/** True when any `;`-separated PATH entry holds browxai.cmd or browxai.exe. */
export function hasWindowsPathShim(
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
): boolean {
  const entries = (envGet(env, "PATH") ?? "")
    .split(";")
    .map((e) => normalizeWinPath(e))
    .filter(Boolean);
  return entries.some(
    (dir) => exists(win32.join(dir, "browxai.cmd")) || exists(win32.join(dir, "browxai.exe")),
  );
}

function expectedNpmPrefixDir(env: NodeJS.ProcessEnv, home: string, override?: string): string {
  if (override?.trim()) return normalizeWinPath(override);
  const fromNpm = envGet(env, "npm_config_prefix")?.trim();
  if (fromNpm) return normalizeWinPath(fromNpm);
  const appData = envGet(env, "APPDATA")?.trim();
  if (appData) return win32.join(normalizeWinPath(appData), "npm");
  return win32.join(normalizeWinPath(home), "AppData", "Roaming", "npm");
}

export interface InteractiveSessionProbe {
  interactive: boolean;
  sessionName?: string;
  reason?: string;
}

const SERVICE_ACCOUNTS = new Set(["system", "local service", "network service"]);

/** Classify whether this process runs in an interactive desktop session. */
export function detectWindowsInteractiveSession(
  env: NodeJS.ProcessEnv,
  sessionId?: number,
): InteractiveSessionProbe {
  if (envGet(env, "SSH_CONNECTION") || envGet(env, "SSH_CLIENT") || envGet(env, "SSH_TTY")) {
    return { interactive: false, reason: "SSH session" };
  }
  if (sessionId === 0) {
    return { interactive: false, reason: "session 0 (Windows service)" };
  }
  const sessionName = envGet(env, "SESSIONNAME")?.trim();
  if (sessionName) {
    if (/^console$/i.test(sessionName) || /^rdp-/i.test(sessionName)) {
      return { interactive: true, sessionName };
    }
    if (/^services$/i.test(sessionName)) {
      return { interactive: false, sessionName, reason: "Windows service session" };
    }
    return { interactive: false, sessionName, reason: `session "${sessionName}"` };
  }
  const username = envGet(env, "USERNAME")?.trim();
  if (username && (SERVICE_ACCOUNTS.has(username.toLowerCase()) || username.endsWith("$"))) {
    return { interactive: false, reason: `service account "${username}"` };
  }
  // Windows Terminal and the VS Code terminal can leave SESSIONNAME unset.
  if (envGet(env, "WT_SESSION") || envGet(env, "TERM_PROGRAM")) {
    return { interactive: true };
  }
  if (username && envGet(env, "USERDOMAIN")?.trim()) {
    return { interactive: true };
  }
  return { interactive: false, reason: "SESSIONNAME is unset" };
}

/** True when `candidate` sits under a OneDrive root or has a `OneDrive` path segment. */
export function isPathInsideOneDrive(
  candidate: string | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!candidate?.trim()) return false;
  const norm = normalizeWinPath(candidate).toLowerCase();
  const roots = [
    envGet(env, "OneDrive"),
    envGet(env, "OneDriveCommercial"),
    envGet(env, "OneDriveConsumer"),
  ]
    .filter((v): v is string => !!v?.trim())
    .map((v) => normalizeWinPath(v).toLowerCase());
  if (roots.some((root) => norm === root || norm.startsWith(`${root}\\`))) return true;
  return norm.split("\\").some((segment) => /^onedrive(\s*-\s*.+)?$/i.test(segment));
}

interface DefenderProbeResult {
  hint: boolean;
  helperPath?: string;
  reason?: string;
}

function authenticodeStatus(
  path: string,
  env: NodeJS.ProcessEnv,
  run: WindowsEnvCommandRunner,
): string | undefined {
  const res = run(
    resolveWindowsPowerShellPath(env),
    ["-NoProfile", "-NonInteractive", "-Command", AUTHENTICODE_SCRIPT],
    { env: { BROWX_DOCTOR_TARGET_PATH: path } },
  );
  if (res.status !== 0) return undefined;
  const [status] = res.stdout.trim().split("|");
  return status?.trim() || undefined;
}

const UNTRUSTED_AUTHENTICODE: ReadonlySet<string> = new Set([
  "NotSigned",
  "HashMismatch",
  "NotTrusted",
  "UnknownError",
]);

interface DefenderProbeInput {
  env: NodeJS.ProcessEnv;
  home: string;
  desktopActive: boolean;
  run: WindowsEnvCommandRunner;
  exists: (path: string) => boolean;
  helperBinaryPath?: string;
  helperBinDir?: string;
}

function probeDefenderQuarantine(i: DefenderProbeInput): DefenderProbeResult {
  const override = envGet(i.env, "BROWX_DESKTOP_HELPER_PATH")?.trim();
  if (override) {
    if (!i.exists(override)) {
      return {
        hint: true,
        helperPath: override,
        reason: "helper override binary is missing (Windows Security may have quarantined it)",
      };
    }
    const status = authenticodeStatus(override, i.env, i.run);
    if (status && status !== "Valid") {
      return {
        hint: true,
        helperPath: override,
        reason: `unsigned or untrusted development override (Authenticode: ${status})`,
      };
    }
    return { hint: false, helperPath: override };
  }

  const root =
    envGet(i.env, HELPER_DIR_ENV)?.trim() ||
    win32.join(normalizeWinPath(i.home), DEFAULT_HELPER_DIRNAME);
  const binDir = i.helperBinDir ?? win32.join(root, "bin");
  const binPath = i.helperBinaryPath ?? win32.join(binDir, helperBinaryName("win32"));

  if (i.exists(binPath)) {
    if (!i.desktopActive) return { hint: false, helperPath: binPath };
    const status = authenticodeStatus(binPath, i.env, i.run);
    if (status && UNTRUSTED_AUTHENTICODE.has(status)) {
      return {
        hint: true,
        helperPath: binPath,
        reason: `installed helper failed the Authenticode check (${status})`,
      };
    }
    return { hint: false, helperPath: binPath };
  }

  if (i.desktopActive || i.exists(binDir)) {
    return { hint: true, helperPath: binPath, reason: "helper binary is missing or blocked" };
  }
  return { hint: false };
}

/** Probe the Windows host for the `windows.*` findings. Returns undefined off
 *  win32, so macOS and Linux doctor output is unchanged. */
export function probeWindowsEnv(deps: WindowsEnvDoctorDeps = {}): WindowsEnvProbe | undefined {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") return undefined;

  const env = deps.env ?? process.env;
  const home = deps.home ?? envGet(env, "USERPROFILE") ?? homedir();
  const run = deps.run ?? defaultRun;
  const exists = deps.exists ?? existsSync;
  const workspaceRoot = deps.workspaceRoot ?? envGet(env, "BROWX_WORKSPACE")?.trim();
  const profileRoot = deps.profileRoot ?? envGet(env, "BROWX_DEFAULT_PROFILE")?.trim();
  const desktopActive = deps.desktopActive ?? false;
  const facts: Partial<DoctorFacts> = {};
  const detailsByCode: Record<string, string[]> = {};

  // Long paths: query the registry only when a path is long enough to matter.
  const longPath = [workspaceRoot, profileRoot].find((p) => isLongWindowsPath(p));
  facts["windows.workspacePathLong"] = longPath !== undefined;
  if (longPath !== undefined) {
    const enabled = parseLongPathsRegistryOutput(
      run(windowsSystemToolPath("reg.exe", env), [
        "query",
        "HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem",
        "/v",
        "LongPathsEnabled",
      ]),
    );
    if (enabled !== undefined) facts["windows.longPathsEnabled"] = enabled;
    detailsByCode["windows.long-paths-disabled"] = [
      `${longPath} (${normalizeWinPath(longPath).length} chars)`,
    ];
  }

  const policy = parsePowerShellPolicy(
    run(resolveWindowsPowerShellPath(env), [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-ExecutionPolicy",
    ]),
  );
  if (policy !== undefined) {
    facts["windows.powershellBlocksScripts"] = BLOCKING_PS_POLICIES.has(policy.toLowerCase());
    detailsByCode["windows.powershell-policy"] = [`policy=${policy}`];
  }

  facts["windows.pathShimOnPath"] = hasWindowsPathShim(env, exists);
  detailsByCode["windows.path-shim-missing"] = [
    `expected ${expectedNpmPrefixDir(env, home, deps.npmPrefix)}`,
  ];

  const session = detectWindowsInteractiveSession(env, deps.sessionId);
  facts["windows.interactiveSession"] = session.interactive;
  if (session.reason) detailsByCode["windows.not-interactive-session"] = [session.reason];

  const oneDrivePath = [workspaceRoot, profileRoot].find((p) => isPathInsideOneDrive(p, env));
  facts["windows.onedriveWorkspace"] = oneDrivePath !== undefined;
  if (oneDrivePath) detailsByCode["windows.onedrive-workspace"] = [oneDrivePath];

  const defender = probeDefenderQuarantine({
    env,
    home,
    desktopActive,
    run,
    exists,
    helperBinaryPath: deps.helperBinaryPath,
    helperBinDir: deps.helperBinDir,
  });
  facts["windows.defenderQuarantineHint"] = defender.hint;
  const defenderDetail = [defender.helperPath, defender.reason].filter(Boolean).join(": ");
  if (defender.hint && defenderDetail) {
    detailsByCode["windows.defender-quarantine-hint"] = [defenderDetail];
  }

  return { facts, detailsByCode };
}
