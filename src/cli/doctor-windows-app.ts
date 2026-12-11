// `browxai doctor` windows-app row (RFC 0028 section 7.3).
//
// Emitted on Windows (`win32`) only; returns undefined elsewhere so macOS and
// Linux output is unchanged. Strictly informational or warning (`ok: true`):
// never fails doctor and never prints private paths, tokens, or pipe nonces.
//
// Reports:
// - whether browxai is running from the MSIX Windows app
// - MSIX package signature kind (`Store`, `Developer`, `Enterprise`, `System`, `unsigned`, or `unknown`)
// - `StartupTask` (`BrowxaiStartupTask`) registration status
// - seal key store strength (`cng-ksp`, `dpapi-fallback`, or `unknown`) via `seal-status`
// - daemon pipe reachability (verified endpoint + server-SID pipe probe)

import { execFileSync } from "node:child_process";
import type { Check } from "./doctor.js";
import {
  connectVerifiedWindowsPipe,
  readVerifiedWindowsPipeEndpoint,
  resolveInstalledWindowsPipeHelper,
  stageVerifiedHelperBinarySync,
  WINDOWS_PIPE_HELPER_PIN,
  type WindowsPipeHelperPin,
} from "../util/windows-pipe-client.js";
import { scrubWindowsHelperChildEnv } from "../util/windows-pipe.js";
import type { PipeEndpointRecord } from "../util/windows-pipe-endpoint.js";

/** Timeout for local doctor probes on Windows. */
export const WINDOWS_APP_PROBE_TIMEOUT_MS = 2_000;

/** Value-free MSIX `Package.Current.SignatureKind` classification. */
export type WindowsPackageSignatureKind =
  "Store" | "Developer" | "Enterprise" | "System" | "unsigned" | "unknown";

/** Value-free `StartupTask` (`BrowxaiStartupTask`) registration state. */
export type WindowsStartupTaskStatus =
  | "enabled"
  | "disabled"
  | "disabled-by-user"
  | "disabled-by-policy"
  | "enabled-by-policy"
  | "unavailable"
  | "unknown";

/** Value-free seal key store strength reported by `browxai-desktop-helper seal-status`. */
export type WindowsSealKeyStrength = "cng-ksp" | "dpapi-fallback" | "unknown";

export interface WindowsMsixProbeResult {
  readonly packaged: boolean;
  readonly signatureKind: WindowsPackageSignatureKind;
  readonly startupTask: WindowsStartupTaskStatus;
}

export type WindowsDaemonPipeProbe =
  | { readonly state: "reachable" }
  | { readonly state: "unreachable" }
  | { readonly state: "unverified" };

export interface WindowsAppCheckOptions {
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly probeMsix?: () => WindowsMsixProbeResult;
  readonly probeSealStrength?: () => WindowsSealKeyStrength;
  readonly probeDaemonPipe?: () => Promise<WindowsDaemonPipeProbe>;
}

const WINDOWS_APPS_NODE_RE = /[\\/]WindowsApps[\\/][^\\/]+[\\/]Resources[\\/]node[\\/]node\.exe$/i;
const WINDOWS_DRIVE_ABS_DIR_RE = /^[A-Za-z]:\\(?:[^<>:"|?*\r\n]+\\?)*$/;
const DEFAULT_WINDOWS_SYSTEM_ROOT = "C:\\Windows";
const POWERSHELL_REL_PATH = "System32\\WindowsPowerShell\\v1.0\\powershell.exe";

/**
 * Resolve the absolute path to Windows PowerShell 5.1 strictly from
 * `SystemRoot` or `WINDIR` (validated absolute local drive path with zero
 * traversal), falling back to `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`.
 * Never falls back to bare `powershell.exe` on `PATH`.
 */
export function resolveWindowsPowerShellPath(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.SystemRoot ?? env.SYSTEMROOT ?? env.WINDIR ?? env.windir ?? "";
  const normalized = raw.trim().replace(/\//g, "\\").replace(/\\+$/, "");
  if (
    normalized.length > 0 &&
    WINDOWS_DRIVE_ABS_DIR_RE.test(normalized) &&
    !normalized.split("\\").includes("..") &&
    !normalized.split("\\").includes(".")
  ) {
    return `${normalized}\\${POWERSHELL_REL_PATH}`;
  }
  return `${DEFAULT_WINDOWS_SYSTEM_ROOT}\\${POWERSHELL_REL_PATH}`;
}

/**
 * True when `execPath` sits at the MSIX bundled Node location
 * (`...\WindowsApps\<PFN>\Resources\node\node.exe`).
 */
export function isWindowsMsixExecPath(execPath: string): boolean {
  return WINDOWS_APPS_NODE_RE.test(execPath.trim());
}

/** Normalize raw `Package.Current.SignatureKind` text to a closed value-free enum. */
export function parsePackageSignatureKind(raw: string): WindowsPackageSignatureKind {
  switch (raw.trim().toLowerCase()) {
    case "store":
      return "Store";
    case "developer":
      return "Developer";
    case "enterprise":
      return "Enterprise";
    case "system":
      return "System";
    case "none":
    case "unsigned":
      return "unsigned";
    default:
      return "unknown";
  }
}

/** Normalize raw `StartupTask.State` text to a closed value-free enum. */
export function parseStartupTaskStatus(raw: string): WindowsStartupTaskStatus {
  switch (raw.trim().toLowerCase()) {
    case "enabled":
      return "enabled";
    case "disabled":
      return "disabled";
    case "disabledbyuser":
    case "disabled-by-user":
      return "disabled-by-user";
    case "disabledbypolicy":
    case "disabled-by-policy":
      return "disabled-by-policy";
    case "enabledbypolicy":
    case "enabled-by-policy":
      return "enabled-by-policy";
    case "unavailable":
      return "unavailable";
    default:
      return "unknown";
  }
}

/** Parse value-free seal strength from `browxai-desktop-helper seal-status` stdout JSON. */
export function parseSealStatusStrength(stdout: string): WindowsSealKeyStrength {
  const trimmed = stdout.trim();
  if (!trimmed) return "unknown";
  try {
    const parsed = JSON.parse(trimmed) as { strength?: unknown };
    if (parsed.strength === "cng-ksp") return "cng-ksp";
    if (parsed.strength === "dpapi-fallback") return "dpapi-fallback";
    return "unknown";
  } catch {
    return "unknown";
  }
}

const MSIX_PROBE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "try {",
  "  [void][Windows.ApplicationModel.Package, Windows.ApplicationModel, ContentType=WindowsRuntime]",
  "  [void][Windows.ApplicationModel.StartupTask, Windows.ApplicationModel, ContentType=WindowsRuntime]",
  "  $pkg = [Windows.ApplicationModel.Package]::Current",
  "  $sig = $pkg.SignatureKind.ToString()",
  "  $taskState = 'unknown'",
  "  try {",
  "    $t = [Windows.ApplicationModel.StartupTask]::GetAsync('BrowxaiStartupTask').GetAwaiter().GetResult()",
  "    if ($t) { $taskState = $t.State.ToString() }",
  "  } catch { $taskState = 'unavailable' }",
  "  Write-Output ('PACKAGED|' + $sig + '|' + $taskState)",
  "} catch {",
  "  Write-Output 'UNPACKAGED|none|unavailable'",
  "}",
].join("; ");

export type WindowsMsixExecFileSync = (file: string, args: readonly string[]) => string;

export function probeWindowsMsix(
  execPath: string,
  env: NodeJS.ProcessEnv = process.env,
  execFn?: WindowsMsixExecFileSync,
): WindowsMsixProbeResult {
  const pathSuggestsPackaged = isWindowsMsixExecPath(execPath);
  const powershellPath = resolveWindowsPowerShellPath(env);
  const psArgs = ["-NoProfile", "-NonInteractive", "-Command", MSIX_PROBE_SCRIPT];
  try {
    const out = (
      execFn
        ? execFn(powershellPath, psArgs)
        : execFileSync(powershellPath, psArgs, {
            encoding: "utf8",
            timeout: WINDOWS_APP_PROBE_TIMEOUT_MS,
            stdio: ["ignore", "pipe", "ignore"],
            windowsHide: true,
          })
    ).trim();
    const [kind, sigRaw = "", taskRaw = ""] = out.split("|");
    if (kind === "PACKAGED") {
      return {
        packaged: true,
        signatureKind: parsePackageSignatureKind(sigRaw),
        startupTask: parseStartupTaskStatus(taskRaw),
      };
    }
    return {
      packaged: pathSuggestsPackaged,
      signatureKind: pathSuggestsPackaged ? "unknown" : "unsigned",
      startupTask: "unavailable",
    };
  } catch {
    return {
      packaged: pathSuggestsPackaged,
      signatureKind: "unknown",
      startupTask: "unknown",
    };
  }
}

function defaultProbeSealStrength(
  env: NodeJS.ProcessEnv,
  expectedPin: WindowsPipeHelperPin | null = WINDOWS_PIPE_HELPER_PIN,
): WindowsSealKeyStrength {
  if (!expectedPin) return "unknown";
  const source = resolveInstalledWindowsPipeHelper({ expectedPin });
  if (!source) return "unknown";
  const staged = stageVerifiedHelperBinarySync(source, expectedPin);
  if (!staged) return "unknown";
  try {
    const out = execFileSync(staged.path, ["seal-status"], {
      input: '{"version":1}\n',
      env: scrubWindowsHelperChildEnv(env),
      encoding: "utf8",
      timeout: WINDOWS_APP_PROBE_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    return parseSealStatusStrength(out);
  } catch {
    return "unknown";
  } finally {
    staged.cleanup();
  }
}

async function defaultProbeDaemonPipe(env: NodeJS.ProcessEnv): Promise<WindowsDaemonPipeProbe> {
  if (!WINDOWS_PIPE_HELPER_PIN) return { state: "unverified" };
  let endpoint: PipeEndpointRecord | undefined;
  try {
    endpoint = await readVerifiedWindowsPipeEndpoint({
      env,
      timeoutMs: WINDOWS_APP_PROBE_TIMEOUT_MS,
    });
  } catch {
    return { state: "unreachable" };
  }
  if (!endpoint) return { state: "unreachable" };

  try {
    const stream = await connectVerifiedWindowsPipe(endpoint.pipe, {
      expectedServerPid: endpoint.pid,
      expectedServerStartTime: endpoint.processStartTime,
      env,
      timeoutMs: WINDOWS_APP_PROBE_TIMEOUT_MS,
    });
    stream.destroy();
    return { state: "reachable" };
  } catch {
    return { state: "unreachable" };
  }
}

/**
 * The `windows-app` doctor row, or `undefined` when not on Windows (`win32`).
 * Never throws and never fails doctor (`ok: true`).
 */
export async function windowsAppCheck(
  opts: WindowsAppCheckOptions = {},
): Promise<Check | undefined> {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") return undefined;

  const execPath = opts.execPath ?? process.execPath;
  const env = opts.env ?? process.env;
  const msix = (opts.probeMsix ?? (() => probeWindowsMsix(execPath, env)))();
  const sealStrength = (opts.probeSealStrength ?? (() => defaultProbeSealStrength(env)))();
  const pipeProbe = await (opts.probeDaemonPipe ?? (() => defaultProbeDaemonPipe(env)))();

  const parts: string[] = [];
  const fixes: string[] = [];

  if (msix.packaged) {
    parts.push("inside the Windows app");
    parts.push(`signature ${msix.signatureKind}`);
    parts.push(`startup task ${msix.startupTask}`);
    if (msix.signatureKind === "Developer" || msix.signatureKind === "unsigned") {
      fixes.push(
        "install Browxai from the Microsoft Store for a Store-signed package identity; sideloaded or developer builds are for local testing only.",
      );
    }
  } else {
    parts.push("not running from the Windows app");
  }

  parts.push(`seal key ${sealStrength}`);
  if (sealStrength === "dpapi-fallback") {
    fixes.push(
      "hardware TPM CNG KSP is unavailable, so settings sealing is using the weaker per-user DPAPI fallback. Enable TPM 2.0 in firmware when available.",
    );
  }

  if (pipeProbe.state === "reachable") {
    parts.push("daemon pipe reachable");
  } else if (pipeProbe.state === "unverified") {
    parts.push("daemon pipe unverified (no pinned Windows helper installed)");
  } else {
    parts.push("no daemon on the pipe");
    if (msix.packaged) {
      fixes.push(
        "start the Browxai Windows app from the system tray so MCP clients using `browxai bridge` can reach the daemon.",
      );
    }
  }

  const detail = parts.join(", ");
  if (fixes.length > 0) {
    return {
      name: "windows-app",
      ok: true,
      warn: true,
      detail,
      fix: fixes.join(" "),
    };
  }
  return {
    name: "windows-app",
    ok: true,
    info: true,
    detail,
  };
}
