// macOS code-signature & signer team re-verification for R4 saved Permanent
// Allow opens and launches (RFC 0025 Slice P7).
//
// SECURITY:
// - Verifies target bundles and live running PIDs via `/usr/bin/codesign`
//   without executing target binaries and without trusting `ps -o comm=`/argv[0].
// - Live PID checks use `codesign -d -v -- <pid>` + `codesign --verify --strict
//   -R=<req> -- <pid>` (`cwd: "/"`), backed by `SecCodeCopyGuestWithAttributes`,
//   plus `/bin/ps -p <pid> -o lstart=` before and after verification as an
//   extra PID-reuse sanity check (never a trust root).
// - Uses `mdfind -0` (NUL-delimited) merged with bounded standard app directory
//   scans, rejecting any candidate path containing control characters (`\n`/`\r`),
//   prefiltering Info.plist bytes across ASCII/UTF-8, UTF-16BE, and UTF-16LE, and
//   capping `plutil` invocations at `MAX_FALLBACK_SCAN_BUNDLES = 128`.
// - Uses bounded `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` + `fstat`
//   regular-file <= 256 KiB reads for every `Info.plist` inspection so a
//   planted FIFO or symlink to `/dev/zero` never blocks or allocates unbounded memory.
// - Shares a single 20,000 ms overall deadline (`operation.deadlineMs`) AND an
//   intra-operation `(realpath, mtimeMs)` on-disk bundle cache (`operation.bundleCache`)
//   across pre- and post-launch checks and async filesystem calls.

import { readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isValidDesktopSignerTeamId } from "../../../helper/operator-desktop-frames.js";
import type { DesktopSignerVerifyOperation } from "../../desktop-types.js";
import {
  BudgetedRunner,
  MAX_CANDIDATE_BUNDLES,
  MAX_FALLBACK_SCAN_BUNDLES,
  MAX_INFO_PLIST_BYTES,
  OVERALL_VERIFY_BUDGET_MS,
  PER_SPAWN_VERIFY_TIMEOUT_MS,
  bufferContainsBundleId,
  buildMacosSignerRequirement,
  createMacosSignerVerifyOperation,
  defaultRunCommand,
  defaultStatMtimeMs,
  enclosingAppBundlePath,
  hasControlChars,
  isStrictMacosBundleId,
  parseCodesignDisplay,
  readBoundedInfoPlist,
  type BundleFsDeps,
  type MacosSignerCommandOptions,
  type MacosSignerCommandResult,
  type MacosSignerCommandRunner,
} from "./desktop-signer-parse.js";
import {
  scanStandardAppDirs,
  verifyBundleWithRunner,
  verifyLivePidCodesign,
  type CandidateScanResult,
  type MacosSignerFailureReason,
  type MacosSignerVerifyResult,
} from "./desktop-signer-verify-helpers.js";

export {
  MAX_CANDIDATE_BUNDLES,
  MAX_FALLBACK_SCAN_BUNDLES,
  MAX_INFO_PLIST_BYTES,
  OVERALL_VERIFY_BUDGET_MS,
  PER_SPAWN_VERIFY_TIMEOUT_MS,
  bufferContainsBundleId,
  buildMacosSignerRequirement,
  createMacosSignerVerifyOperation,
  enclosingAppBundlePath,
  parseCodesignDisplay,
  readBoundedInfoPlist,
  type MacosSignerCommandOptions,
  type MacosSignerCommandResult,
  type MacosSignerCommandRunner,
  type MacosSignerFailureReason,
  type MacosSignerVerifyResult,
};

const MDFIND = "/usr/bin/mdfind";
const PS = "/bin/ps";

export interface MacosSignerVerifyRequest {
  bundleId: string;
  expectedTeamId: string;
  pid?: number;
  allowHighReach?: boolean;
  /** Shared absolute deadline (ms since epoch) so pre- and post-launch checks
   *  for a single open/launch share one overall budget. */
  deadlineMs?: number;
  /** Shared per-operation context (overall deadline + intra-operation bundle cache). */
  operation?: DesktopSignerVerifyOperation;
}

export type MacosDesktopSignerVerifier = (
  req: MacosSignerVerifyRequest,
) => Promise<MacosSignerVerifyResult>;

export interface MacosSignerVerifyDeps {
  run?: MacosSignerCommandRunner;
  listDir?: (dir: string) => Promise<string[]>;
  readFileBytes?: (path: string) => Promise<Buffer>;
  resolveRealPath?: (path: string) => Promise<string>;
  statMtimeMs?: (path: string) => Promise<number>;
  home?: string;
  now?: () => number;
  budgetMs?: number;
}

/** Verify one specific macOS `.app` bundle against `expectedBundleId` and
 *  `expectedTeamId` using bounded plist reads + `plutil` + `codesign --verify --strict -R=...`. */
export async function verifyMacosBundleSigner(
  bundlePath: string,
  expectedBundleId: string,
  expectedTeamId: string,
  run: MacosSignerCommandRunner = defaultRunCommand,
  opts: {
    allowHighReach?: boolean;
    now?: () => number;
    budgetMs?: number;
    deadlineMs?: number;
    readFileBytes?: (path: string) => Promise<Buffer>;
    resolveRealPath?: (path: string) => Promise<string>;
    statMtimeMs?: (path: string) => Promise<number>;
    bundleCache?: Map<string, { ok: true }>;
  } = {},
): Promise<MacosSignerVerifyResult> {
  const now = opts.now ?? Date.now;
  const deadlineMs = opts.deadlineMs ?? now() + (opts.budgetMs ?? OVERALL_VERIFY_BUDGET_MS);
  const runner = new BudgetedRunner(run, now, deadlineMs);
  return verifyBundleWithRunner(
    bundlePath,
    expectedBundleId,
    expectedTeamId,
    runner,
    opts.allowHighReach === true,
    {
      readFileBytes: opts.readFileBytes ?? readBoundedInfoPlist,
      resolveRealPath: opts.resolveRealPath ?? ((p) => realpath(p)),
      statMtimeMs: opts.statMtimeMs ?? defaultStatMtimeMs,
    },
    opts.bundleCache,
  );
}

/** Read the process's start timestamp via `/bin/ps -p <pid> -o lstart=` as a
 *  secondary PID-reuse sanity check ON TOP of kernel-backed `codesign` (never
 *  a trust root and never reads `argv[0]` / `comm=`). */
async function readPidStartTime(
  runner: BudgetedRunner,
  pidArg: string,
): Promise<{ timedOut: true } | { timedOut: false; lstart: string | null }> {
  const res = await runner.exec(PS, ["-p", pidArg, "-o", "lstart="], { cwd: "/" });
  if (!res) return { timedOut: true };
  if (res.status !== 0) return { timedOut: false, lstart: null };
  const lstart = res.stdout.trim();
  if (!lstart || hasControlChars(lstart)) return { timedOut: false, lstart: null };
  return { timedOut: false, lstart };
}

/** Verify a live running macOS PID via kernel-backed `codesign` queries
 *  (`SecCodeCopyGuestWithAttributes(pid)`), bounding the window with `lstart`
 *  before and after verification to catch PID reuse, then verify the
 *  kernel-reported enclosing `.app` bundle on disk (reusing intra-operation
 *  `(realpath, mtimeMs)` cache when unchanged). */
async function verifyPidWithRunner(
  pid: number,
  expectedBundleId: string,
  expectedTeamId: string,
  runner: BudgetedRunner,
  allowHighReach: boolean,
  fsDeps: BundleFsDeps,
  bundleCache?: Map<string, { ok: true }>,
): Promise<MacosSignerVerifyResult> {
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, reason: "pid-bundle-not-found" };
  const pidArg = String(pid);
  const startBefore = await readPidStartTime(runner, pidArg);
  if (startBefore.timedOut) return { ok: false, reason: "verify-timeout" };
  if (!startBefore.lstart) return { ok: false, reason: "pid-bundle-not-found" };

  const live = await verifyLivePidCodesign(pidArg, expectedBundleId, expectedTeamId, runner);
  if (!live.ok) return live;

  const bundleCheck = await verifyBundleWithRunner(
    live.bundle,
    expectedBundleId,
    expectedTeamId,
    runner,
    allowHighReach,
    fsDeps,
    bundleCache,
  );
  if (!bundleCheck.ok) return bundleCheck;

  // Confirm the PID did not exit or get recycled while codesign ran.
  const startAfter = await readPidStartTime(runner, pidArg);
  if (startAfter.timedOut) return { ok: false, reason: "verify-timeout" };
  if (!startAfter.lstart || startAfter.lstart !== startBefore.lstart) {
    return { ok: false, reason: "pid-reused" };
  }
  return { ok: true };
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
  const keyOf = async (
    p: string,
  ): Promise<{ timedOut: true } | { timedOut: false; key: string }> => {
    const res = await runner.runFs(() => resolveRealPath(p));
    if (res.timedOut) return { timedOut: true };
    return { timedOut: false, key: res.ok ? res.value : p };
  };
  const addCandidate = async (
    bundle: string,
  ): Promise<{ timedOut: true } | { timedOut: false; ok: boolean }> => {
    const k = await keyOf(bundle);
    if (k.timedOut) return { timedOut: true };
    if (seen.has(k.key)) return { timedOut: false, ok: true };
    seen.add(k.key);
    candidates.push(bundle);
    return { timedOut: false, ok: candidates.length <= MAX_CANDIDATE_BUNDLES };
  };

  // 1. Spotlight `mdfind -0` (NUL-delimited so embedded newlines cannot split paths).
  const mdRes = await runner.exec(MDFIND, ["-0", `kMDItemCFBundleIdentifier == "${bundleId}"c`]);
  if (!mdRes) return { candidates, timedOut: true };
  if (mdRes.status === 0) {
    for (const rawEntry of mdRes.stdout.split("\0")) {
      if (rawEntry === "") continue;
      if (hasControlChars(rawEntry)) return { candidates, invalidPath: true };
      const bundle = enclosingAppBundlePath(rawEntry);
      if (!bundle) continue;
      const added = await addCandidate(bundle);
      if (added.timedOut) return { candidates, timedOut: true };
      if (!added.ok) return { candidates };
    }
  }

  // 2. Always merge with standard app directories.
  return scanStandardAppDirs({
    targetLower,
    home,
    runner,
    listDir,
    readFileBytes,
    candidates,
    seen,
    keyOf,
    addCandidate,
  });
}

/** Re-verify a macOS app's code signature and signer team before a silent R4
 *  open or launch, sharing one overall deadline and intra-operation bundle cache. */
export async function verifyMacosDesktopAppSigner(
  req: MacosSignerVerifyRequest,
  deps: MacosSignerVerifyDeps = {},
): Promise<MacosSignerVerifyResult> {
  if (!isStrictMacosBundleId(req.bundleId)) return { ok: false, reason: "invalid-bundle-id" };
  if (!isValidDesktopSignerTeamId(req.expectedTeamId))
    return { ok: false, reason: "invalid-team-id" };
  const now = deps.now ?? Date.now;
  const deadlineMs =
    req.operation?.deadlineMs ??
    req.deadlineMs ??
    now() + (deps.budgetMs ?? OVERALL_VERIFY_BUDGET_MS);
  const bundleCache = req.operation?.bundleCache;
  const runner = new BudgetedRunner(deps.run ?? defaultRunCommand, now, deadlineMs);
  const allowHighReach = req.allowHighReach === true;
  const fsDeps: BundleFsDeps = {
    readFileBytes: deps.readFileBytes ?? readBoundedInfoPlist,
    resolveRealPath: deps.resolveRealPath ?? ((p) => realpath(p)),
    statMtimeMs: deps.statMtimeMs ?? defaultStatMtimeMs,
  };
  if (req.pid !== undefined) {
    return verifyPidWithRunner(
      req.pid,
      req.bundleId,
      req.expectedTeamId,
      runner,
      allowHighReach,
      fsDeps,
      bundleCache,
    );
  }
  const scan = await resolveInstalledBundlePaths(
    req.bundleId,
    runner,
    deps.listDir ?? ((dir) => readdir(dir)),
    fsDeps.readFileBytes,
    fsDeps.resolveRealPath,
    deps.home ?? homedir(),
  );
  if (scan.timedOut) return { ok: false, reason: "verify-timeout" };
  if (scan.invalidPath) return { ok: false, reason: "signer-mismatch" };
  if (scan.scanCapExceeded) return { ok: false, reason: "scan-cap-exceeded" };
  if (scan.candidates.length === 0) return { ok: false, reason: "bundle-not-found" };
  if (scan.candidates.length > MAX_CANDIDATE_BUNDLES) {
    return { ok: false, reason: "ambiguous-bundles" };
  }
  for (const candidate of scan.candidates) {
    const check = await verifyBundleWithRunner(
      candidate,
      req.bundleId,
      req.expectedTeamId,
      runner,
      allowHighReach,
      fsDeps,
      bundleCache,
    );
    if (!check.ok) return check;
  }
  return { ok: true };
}
