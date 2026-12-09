// macOS code-signature & signer team re-verification for R4 saved Permanent
// Allow opens and launches (RFC 0025 Slice P7).
//
// SECURITY:
// - Verifies target bundles and live running PIDs via `/usr/bin/codesign`
//   without executing target binaries and without trusting `ps -o comm=`/argv[0].
// - Live PID checks use `codesign -d -v -- <pid>` + `codesign --verify --strict
//   -R=<req> -- <pid>` (`cwd: "/"`), backed by `SecCodeCopyGuestWithAttributes`.
// - `"apple"` requires `anchor apple and identifier "<exactId>"`; 10-char Team ID
//   requires `anchor apple generic and identifier "<exactId>"`, MAS or Developer ID
//   OIDs + `subject.OU` (for Developer ID), plus `TeamIdentifier=<T>` and no `adhoc`.
// - Rejects bundles declaring structural high-reach `LSApplicationCategoryType`
//   (e.g. `public.app-category.developer-tools`) unless `allowHighReach` is true.
// - Enforces an 8,000 ms overall latency budget and a 128-bundle cap on merged
//   directory scans (max 16 matching candidates). Fails closed on any error.

import { execFile } from "node:child_process";
import { readFile, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  DESKTOP_SIGNER_APPLE,
  isValidDesktopSignerTeamId,
} from "../../../helper/operator-desktop-frames.js";
import { highReachCategoryFromMacosAppCategory } from "./desktop-high-reach.js";
import type { MacosCommandResult } from "./macos-helper-bundle.js";

const CODESIGN = "/usr/bin/codesign";
const PLUTIL = "/usr/bin/plutil";
const MDFIND = "/usr/bin/mdfind";
export const PER_SPAWN_VERIFY_TIMEOUT_MS = 5_000;
export const OVERALL_VERIFY_BUDGET_MS = 8_000;
export const MAX_CANDIDATE_BUNDLES = 16;
export const MAX_FALLBACK_SCAN_BUNDLES = 128;
const MAX_PLIST_PREFILTER_BYTES = 262_144;
const STRICT_BUNDLE_ID_RE = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

export type MacosSignerFailureReason =
  | "invalid-bundle-id"
  | "invalid-team-id"
  | "missing-team-binding"
  | "bundle-not-found"
  | "pid-bundle-not-found"
  | "plist-mismatch"
  | "high-reach-category"
  | "signer-mismatch"
  | "ambiguous-bundles"
  | "scan-cap-exceeded"
  | "verify-timeout"
  | "verify-failed";

export type MacosSignerVerifyResult =
  { ok: true } | { ok: false; reason: MacosSignerFailureReason };

export interface MacosSignerVerifyRequest {
  bundleId: string;
  expectedTeamId: string;
  pid?: number;
  allowHighReach?: boolean;
}

export type MacosDesktopSignerVerifier = (
  req: MacosSignerVerifyRequest,
) => Promise<MacosSignerVerifyResult>;

export interface MacosSignerCommandOptions {
  timeoutMs?: number;
  cwd?: string;
}

export interface MacosSignerCommandResult extends MacosCommandResult {
  timedOut?: boolean;
}

export type MacosSignerCommandRunner = (
  file: string,
  args: readonly string[],
  opts?: MacosSignerCommandOptions,
) => Promise<MacosSignerCommandResult>;

export interface MacosSignerVerifyDeps {
  run?: MacosSignerCommandRunner;
  listDir?: (dir: string) => Promise<string[]>;
  readFileBytes?: (path: string) => Promise<Buffer>;
  resolveRealPath?: (path: string) => Promise<string>;
  home?: string;
  now?: () => number;
  budgetMs?: number;
}

function defaultRunCommand(
  file: string,
  args: readonly string[],
  opts?: MacosSignerCommandOptions,
): Promise<MacosSignerCommandResult> {
  const timeout = Math.max(
    1,
    Math.min(PER_SPAWN_VERIFY_TIMEOUT_MS, opts?.timeoutMs ?? PER_SPAWN_VERIFY_TIMEOUT_MS),
  );
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        encoding: "utf8",
        timeout,
        killSignal: "SIGKILL",
        maxBuffer: 1 << 20,
        cwd: opts?.cwd,
        env: { PATH: "/usr/bin:/bin" },
      },
      (err, stdout, stderr) => {
        const execErr = err as { code?: unknown; killed?: boolean; signal?: string } | null;
        const timedOut = Boolean(execErr?.killed || execErr?.signal === "SIGKILL");
        const status = err ? (typeof execErr?.code === "number" ? execErr.code : null) : 0;
        resolve({ status, stdout: stdout ?? "", stderr: stderr ?? "", timedOut });
      },
    );
  });
}

const isStrictMacosBundleId = (raw: string): boolean =>
  raw.length > 0 && raw.length <= 1_024 && STRICT_BUNDLE_ID_RE.test(raw);

/** Build the strict `codesign -R=` requirement string for `exactBundleId` and
 *  `expectedTeamId`. MAS apps are additionally pinned to `TeamIdentifier` via
 *  `codesign -d -v`. Returns null if either input fails strict validation. */
export function buildMacosSignerRequirement(
  exactBundleId: string,
  expectedTeamId: string,
): string | null {
  if (!isStrictMacosBundleId(exactBundleId) || !isValidDesktopSignerTeamId(expectedTeamId)) {
    return null;
  }
  if (expectedTeamId === DESKTOP_SIGNER_APPLE) {
    return `anchor apple and identifier "${exactBundleId}"`;
  }
  return (
    `anchor apple generic and identifier "${exactBundleId}" ` +
    `and (certificate leaf[field.1.2.840.113635.100.6.1.9] or ` +
    `(certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] ` +
    `and certificate leaf[subject.OU] = "${expectedTeamId}"))`
  );
}

/** Extract the enclosing `.app` bundle path from an executable or bundle path. */
export function enclosingAppBundlePath(path: string): string | null {
  const trimmed = path.trim();
  if (!trimmed.startsWith("/")) return null;
  if (trimmed.endsWith(".app")) return trimmed;
  return /^(.*?\.app)\/Contents\//.exec(trimmed)?.[1] ?? null;
}

interface ParsedCodesignDisplay {
  executable: string | null;
  identifier: string | null;
  teamIdentifier: string | null;
  isAdHoc: boolean;
}

/** Parse `codesign -d -v` stderr for kernel/static executable path, signed
 *  identifier, TeamIdentifier, and ad-hoc flag. */
export function parseCodesignDisplay(stderr: string): ParsedCodesignDisplay {
  let executable: string | null = null;
  let identifier: string | null = null;
  let teamIdentifier: string | null = null;
  let isAdHoc = false;
  for (const rawLine of stderr.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("Executable=")) {
      executable = line.slice("Executable=".length).trim() || executable;
    } else if (line.startsWith("Identifier=")) {
      identifier = line.slice("Identifier=".length).trim() || identifier;
    } else if (line.startsWith("TeamIdentifier=")) {
      const value = line.slice("TeamIdentifier=".length).trim();
      if (value && value !== "not set") teamIdentifier = value;
    } else if (line.startsWith("CodeDirectory ") && /\badhoc\b/i.test(line)) {
      isAdHoc = true;
    }
  }
  return { executable, identifier, teamIdentifier, isAdHoc };
}

class BudgetedRunner {
  private readonly deadline: number;
  private timedOutFlag = false;

  constructor(
    private readonly run: MacosSignerCommandRunner,
    private readonly now: () => number,
    budgetMs: number,
  ) {
    this.deadline = now() + budgetMs;
  }

  get expired(): boolean {
    return this.timedOutFlag || this.now() >= this.deadline;
  }

  async exec(
    file: string,
    args: readonly string[],
    cwd?: string,
  ): Promise<MacosSignerCommandResult | null> {
    const remaining = this.deadline - this.now();
    if (remaining <= 0) {
      this.timedOutFlag = true;
      return null;
    }
    const timeoutMs = Math.min(PER_SPAWN_VERIFY_TIMEOUT_MS, remaining);
    const res = await this.run(file, args, { timeoutMs, ...(cwd ? { cwd } : {}) });
    if (res.timedOut || this.now() >= this.deadline) {
      this.timedOutFlag = true;
      return null;
    }
    return res;
  }
}

async function readPlistKey(
  runner: BudgetedRunner,
  bundlePath: string,
  key: string,
): Promise<{ timedOut: true } | { timedOut: false; value: string | null }> {
  const res = await runner.exec(PLUTIL, [
    "-extract",
    key,
    "raw",
    "-o",
    "-",
    `${bundlePath}/Contents/Info.plist`,
  ]);
  if (!res) return { timedOut: true };
  if (res.status !== 0) return { timedOut: false, value: null };
  const value = res.stdout.trim();
  return { timedOut: false, value: value.length > 0 ? value : null };
}

async function verifyBundleWithRunner(
  bundlePath: string,
  expectedBundleId: string,
  expectedTeamId: string,
  runner: BudgetedRunner,
  allowHighReach: boolean,
): Promise<MacosSignerVerifyResult> {
  if (!isStrictMacosBundleId(expectedBundleId)) return { ok: false, reason: "invalid-bundle-id" };
  if (!isValidDesktopSignerTeamId(expectedTeamId)) return { ok: false, reason: "invalid-team-id" };
  const bundle = enclosingAppBundlePath(bundlePath);
  if (!bundle) return { ok: false, reason: "bundle-not-found" };
  const idRes = await readPlistKey(runner, bundle, "CFBundleIdentifier");
  if (idRes.timedOut) return { ok: false, reason: "verify-timeout" };
  if (
    !idRes.value ||
    !isStrictMacosBundleId(idRes.value) ||
    idRes.value.toLowerCase() !== expectedBundleId.toLowerCase()
  ) {
    return { ok: false, reason: "plist-mismatch" };
  }
  if (!allowHighReach) {
    const catRes = await readPlistKey(runner, bundle, "LSApplicationCategoryType");
    if (catRes.timedOut) return { ok: false, reason: "verify-timeout" };
    if (highReachCategoryFromMacosAppCategory(catRes.value)) {
      return { ok: false, reason: "high-reach-category" };
    }
  }
  const requirement = buildMacosSignerRequirement(idRes.value, expectedTeamId);
  if (!requirement) return { ok: false, reason: "verify-failed" };
  const verify = await runner.exec(
    CODESIGN,
    ["--verify", "--strict", `-R=${requirement}`, "--", bundle],
    "/",
  );
  if (!verify) return { ok: false, reason: "verify-timeout" };
  if (verify.status !== 0) {
    return { ok: false, reason: verify.status === null ? "verify-failed" : "signer-mismatch" };
  }
  if (expectedTeamId !== DESKTOP_SIGNER_APPLE) {
    const display = await runner.exec(CODESIGN, ["-d", "-v", "--", bundle], "/");
    if (!display) return { ok: false, reason: "verify-timeout" };
    if (display.status !== 0) {
      return { ok: false, reason: display.status === null ? "verify-failed" : "signer-mismatch" };
    }
    const parsed = parseCodesignDisplay(display.stderr);
    if (
      parsed.isAdHoc ||
      !parsed.identifier ||
      parsed.identifier.toLowerCase() !== expectedBundleId.toLowerCase() ||
      parsed.teamIdentifier !== expectedTeamId
    ) {
      return { ok: false, reason: "signer-mismatch" };
    }
  }
  return { ok: true };
}

/** Verify one specific macOS `.app` bundle against `expectedBundleId` and
 *  `expectedTeamId` using `plutil` + `codesign --verify --strict -R=...`. */
export async function verifyMacosBundleSigner(
  bundlePath: string,
  expectedBundleId: string,
  expectedTeamId: string,
  run: MacosSignerCommandRunner = defaultRunCommand,
  opts: { allowHighReach?: boolean; now?: () => number; budgetMs?: number } = {},
): Promise<MacosSignerVerifyResult> {
  const runner = new BudgetedRunner(
    run,
    opts.now ?? Date.now,
    opts.budgetMs ?? OVERALL_VERIFY_BUDGET_MS,
  );
  return verifyBundleWithRunner(
    bundlePath,
    expectedBundleId,
    expectedTeamId,
    runner,
    opts.allowHighReach === true,
  );
}

/** Verify a live running macOS PID via kernel-backed `codesign` queries
 *  (`SecCodeCopyGuestWithAttributes(pid)`), never trusting `argv[0]`, then
 *  verify the kernel-reported enclosing `.app` bundle on disk. */
async function verifyPidWithRunner(
  pid: number,
  expectedBundleId: string,
  expectedTeamId: string,
  runner: BudgetedRunner,
  allowHighReach: boolean,
): Promise<MacosSignerVerifyResult> {
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, reason: "pid-bundle-not-found" };
  const pidArg = String(pid);
  const display = await runner.exec(CODESIGN, ["-d", "-v", "--", pidArg], "/");
  if (!display) return { ok: false, reason: "verify-timeout" };
  if (display.status !== 0) return { ok: false, reason: "pid-bundle-not-found" };
  const parsed = parseCodesignDisplay(display.stderr);
  if (
    parsed.isAdHoc ||
    !parsed.identifier ||
    !isStrictMacosBundleId(parsed.identifier) ||
    parsed.identifier.toLowerCase() !== expectedBundleId.toLowerCase() ||
    (expectedTeamId !== DESKTOP_SIGNER_APPLE && parsed.teamIdentifier !== expectedTeamId)
  ) {
    return { ok: false, reason: "signer-mismatch" };
  }
  const bundle = parsed.executable ? enclosingAppBundlePath(parsed.executable) : null;
  if (!bundle) return { ok: false, reason: "pid-bundle-not-found" };
  const requirement = buildMacosSignerRequirement(parsed.identifier, expectedTeamId);
  if (!requirement) return { ok: false, reason: "verify-failed" };
  const liveVerify = await runner.exec(
    CODESIGN,
    ["--verify", "--strict", `-R=${requirement}`, "--", pidArg],
    "/",
  );
  if (!liveVerify) return { ok: false, reason: "verify-timeout" };
  if (liveVerify.status !== 0) {
    return { ok: false, reason: liveVerify.status === null ? "verify-failed" : "signer-mismatch" };
  }
  return verifyBundleWithRunner(bundle, expectedBundleId, expectedTeamId, runner, allowHighReach);
}

async function plistMightContainBundleId(
  plistPath: string,
  targetLower: string,
  readFileBytes: (path: string) => Promise<Buffer>,
): Promise<boolean> {
  try {
    const buf = await readFileBytes(plistPath);
    return buf.length > MAX_PLIST_PREFILTER_BYTES
      ? true
      : buf.toString("latin1").toLowerCase().includes(targetLower);
  } catch {
    return true;
  }
}

interface CandidateScanResult {
  candidates: string[];
  timedOut?: boolean;
  scanCapExceeded?: boolean;
}

async function resolveInstalledBundlePaths(
  bundleId: string,
  runner: BudgetedRunner,
  listDir: (dir: string) => Promise<string[]>,
  readFileBytes: (path: string) => Promise<Buffer>,
  resolveRealPath: (path: string) => Promise<string>,
  home: string,
): Promise<CandidateScanResult> {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const targetLower = bundleId.toLowerCase();
  const keyOf = async (p: string): Promise<string> => resolveRealPath(p).catch(() => p);
  const addCandidate = async (bundle: string): Promise<boolean> => {
    const key = await keyOf(bundle);
    if (seen.has(key)) return true;
    seen.add(key);
    candidates.push(bundle);
    return candidates.length <= MAX_CANDIDATE_BUNDLES;
  };

  // 1. Spotlight mdfind (merged with standard app dirs below so unindexed copies are never missed).
  const mdRes = await runner.exec(MDFIND, [`kMDItemCFBundleIdentifier == "${bundleId}"c`]);
  if (!mdRes) return { candidates, timedOut: true };
  if (mdRes.status === 0) {
    for (const rawLine of mdRes.stdout.split(/\r?\n/)) {
      const bundle = enclosingAppBundlePath(rawLine);
      if (bundle && !(await addCandidate(bundle))) return { candidates };
    }
  }

  // 2. Bounded scan of the 5 standard macOS application directories (cap: MAX_FALLBACK_SCAN_BUNDLES).
  const roots = [
    "/System/Applications",
    "/System/Applications/Utilities",
    "/Applications",
    "/Applications/Utilities",
    join(home, "Applications"),
  ];
  let inspected = 0;
  for (const root of roots) {
    if (runner.expired) return { candidates, timedOut: true };
    const entries = await listDir(root).catch(() => null);
    if (!entries) continue;
    for (const name of entries) {
      if (!name.endsWith(".app")) continue;
      if (++inspected > MAX_FALLBACK_SCAN_BUNDLES) return { candidates, scanCapExceeded: true };
      const candidate = join(root, name);
      if (seen.has(await keyOf(candidate))) continue;
      if (
        !(await plistMightContainBundleId(
          `${candidate}/Contents/Info.plist`,
          targetLower,
          readFileBytes,
        ))
      ) {
        continue;
      }
      const idRes = await readPlistKey(runner, candidate, "CFBundleIdentifier");
      if (idRes.timedOut) return { candidates, timedOut: true };
      if (
        idRes.value &&
        idRes.value.toLowerCase() === targetLower &&
        !(await addCandidate(candidate))
      ) {
        return { candidates };
      }
    }
  }
  return { candidates };
}

/** Re-verify a macOS app's code signature and signer team before a silent R4
 *  open or launch, enforcing the 8,000 ms latency budget and fail-closed checks. */
export async function verifyMacosDesktopAppSigner(
  req: MacosSignerVerifyRequest,
  deps: MacosSignerVerifyDeps = {},
): Promise<MacosSignerVerifyResult> {
  if (!isStrictMacosBundleId(req.bundleId)) return { ok: false, reason: "invalid-bundle-id" };
  if (!isValidDesktopSignerTeamId(req.expectedTeamId))
    return { ok: false, reason: "invalid-team-id" };
  const runner = new BudgetedRunner(
    deps.run ?? defaultRunCommand,
    deps.now ?? Date.now,
    deps.budgetMs ?? OVERALL_VERIFY_BUDGET_MS,
  );
  const allowHighReach = req.allowHighReach === true;
  if (req.pid !== undefined) {
    return verifyPidWithRunner(req.pid, req.bundleId, req.expectedTeamId, runner, allowHighReach);
  }
  const scan = await resolveInstalledBundlePaths(
    req.bundleId,
    runner,
    deps.listDir ?? ((dir) => readdir(dir)),
    deps.readFileBytes ?? ((p) => readFile(p)),
    deps.resolveRealPath ?? ((p) => realpath(p)),
    deps.home ?? homedir(),
  );
  if (scan.timedOut) return { ok: false, reason: "verify-timeout" };
  if (scan.scanCapExceeded) return { ok: false, reason: "scan-cap-exceeded" };
  if (scan.candidates.length === 0) return { ok: false, reason: "bundle-not-found" };
  if (scan.candidates.length > MAX_CANDIDATE_BUNDLES)
    return { ok: false, reason: "ambiguous-bundles" };
  for (const candidate of scan.candidates) {
    const check = await verifyBundleWithRunner(
      candidate,
      req.bundleId,
      req.expectedTeamId,
      runner,
      allowHighReach,
    );
    if (!check.ok) return check;
  }
  return { ok: true };
}
