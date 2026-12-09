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
// - Shares a single 8,000 ms overall deadline (`deadlineMs`) across pre- and
//   post-launch checks AND async filesystem calls (`readdir`/`readFile`/`realpath`).

import { execFile } from "node:child_process";
import { readFile, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  DESKTOP_SIGNER_APPLE,
  isValidDesktopSignerTeamId,
} from "../../../helper/operator-desktop-frames.js";
import { highReachCategoryFromMacosAppCategory } from "./desktop-high-reach.js";
import {
  BudgetedRunner,
  MAX_CANDIDATE_BUNDLES,
  MAX_FALLBACK_SCAN_BUNDLES,
  MAX_RAW_APP_ENTRIES_WALKED,
  OVERALL_VERIFY_BUDGET_MS,
  PER_SPAWN_VERIFY_TIMEOUT_MS,
  bufferContainsBundleId,
  buildMacosSignerRequirement,
  enclosingAppBundlePath,
  hasControlChars,
  isStrictMacosBundleId,
  parseCodesignDisplay,
  type MacosSignerCommandOptions,
  type MacosSignerCommandResult,
  type MacosSignerCommandRunner,
} from "./desktop-signer-parse.js";

export {
  MAX_CANDIDATE_BUNDLES,
  MAX_FALLBACK_SCAN_BUNDLES,
  OVERALL_VERIFY_BUDGET_MS,
  PER_SPAWN_VERIFY_TIMEOUT_MS,
  bufferContainsBundleId,
  buildMacosSignerRequirement,
  enclosingAppBundlePath,
  parseCodesignDisplay,
  type MacosSignerCommandOptions,
  type MacosSignerCommandResult,
  type MacosSignerCommandRunner,
};

const CODESIGN = "/usr/bin/codesign";
const PLUTIL = "/usr/bin/plutil";
const MDFIND = "/usr/bin/mdfind";
const PS = "/bin/ps";
const MAX_PLIST_PREFILTER_BYTES = 262_144;

export type MacosSignerFailureReason =
  | "invalid-bundle-id"
  | "invalid-team-id"
  | "missing-team-binding"
  | "bundle-not-found"
  | "pid-bundle-not-found"
  | "pid-reused"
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
  /** Shared absolute deadline (ms since epoch) so pre- and post-launch checks
   *  for a single open/launch share one 8,000 ms overall budget. */
  deadlineMs?: number;
}

export type MacosDesktopSignerVerifier = (
  req: MacosSignerVerifyRequest,
) => Promise<MacosSignerVerifyResult>;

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
  if (!value || hasControlChars(value)) return { timedOut: false, value: null };
  return { timedOut: false, value };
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
      !parsed.valid ||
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
  opts: {
    allowHighReach?: boolean;
    now?: () => number;
    budgetMs?: number;
    deadlineMs?: number;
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
  );
}

/** Read the process's start timestamp via `/bin/ps -p <pid> -o lstart=` as a
 *  secondary PID-reuse sanity check ON TOP of kernel-backed `codesign` (never
 *  a trust root and never reads `argv[0]` / `comm=`). */
async function readPidStartTime(
  runner: BudgetedRunner,
  pidArg: string,
): Promise<{ timedOut: true } | { timedOut: false; lstart: string | null }> {
  const res = await runner.exec(PS, ["-p", pidArg, "-o", "lstart="], "/");
  if (!res) return { timedOut: true };
  if (res.status !== 0) return { timedOut: false, lstart: null };
  const lstart = res.stdout.trim();
  if (!lstart || hasControlChars(lstart)) return { timedOut: false, lstart: null };
  return { timedOut: false, lstart };
}

/** Verify a live running macOS PID via kernel-backed `codesign` queries
 *  (`SecCodeCopyGuestWithAttributes(pid)`), bounding the window with `lstart`
 *  before and after verification to catch PID reuse, then verify the
 *  kernel-reported enclosing `.app` bundle on disk. */
async function verifyPidWithRunner(
  pid: number,
  expectedBundleId: string,
  expectedTeamId: string,
  runner: BudgetedRunner,
  allowHighReach: boolean,
): Promise<MacosSignerVerifyResult> {
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, reason: "pid-bundle-not-found" };
  const pidArg = String(pid);
  const startBefore = await readPidStartTime(runner, pidArg);
  if (startBefore.timedOut) return { ok: false, reason: "verify-timeout" };
  if (!startBefore.lstart) return { ok: false, reason: "pid-bundle-not-found" };

  const display = await runner.exec(CODESIGN, ["-d", "-v", "--", pidArg], "/");
  if (!display) return { ok: false, reason: "verify-timeout" };
  if (display.status !== 0) return { ok: false, reason: "pid-bundle-not-found" };
  const parsed = parseCodesignDisplay(display.stderr);
  if (
    !parsed.valid ||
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
  const bundleCheck = await verifyBundleWithRunner(
    bundle,
    expectedBundleId,
    expectedTeamId,
    runner,
    allowHighReach,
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

interface CandidateScanResult {
  candidates: string[];
  timedOut?: boolean;
  scanCapExceeded?: boolean;
  invalidPath?: boolean;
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

  // 2. Always merge with standard app directories. Only bundles that survive
  //    the ASCII/UTF-16 Info.plist prefilter and spawn `plutil` count toward
  //    `MAX_FALLBACK_SCAN_BUNDLES = 128`, so Macs with 180+ apps work cleanly.
  const roots = [
    "/System/Applications",
    "/System/Applications/Utilities",
    "/Applications",
    "/Applications/Utilities",
    join(home, "Applications"),
  ];
  let walked = 0;
  let plutilChecks = 0;
  for (const root of roots) {
    if (runner.expired) return { candidates, timedOut: true };
    const listed = await runner.runFs(() => listDir(root));
    if (listed.timedOut) return { candidates, timedOut: true };
    if (!listed.ok) continue;
    for (const name of listed.value) {
      if (!name.endsWith(".app")) continue;
      if (hasControlChars(name)) return { candidates, invalidPath: true };
      if (++walked > MAX_RAW_APP_ENTRIES_WALKED) return { candidates, scanCapExceeded: true };
      const candidate = join(root, name);
      const k = await keyOf(candidate);
      if (k.timedOut) return { candidates, timedOut: true };
      if (seen.has(k.key)) continue;
      const readRes = await runner.runFs(() => readFileBytes(`${candidate}/Contents/Info.plist`));
      if (readRes.timedOut) return { candidates, timedOut: true };
      if (
        readRes.ok &&
        readRes.value.length <= MAX_PLIST_PREFILTER_BYTES &&
        !bufferContainsBundleId(readRes.value, targetLower)
      ) {
        continue;
      }
      if (++plutilChecks > MAX_FALLBACK_SCAN_BUNDLES) {
        return { candidates, scanCapExceeded: true };
      }
      const idRes = await readPlistKey(runner, candidate, "CFBundleIdentifier");
      if (idRes.timedOut) return { candidates, timedOut: true };
      if (idRes.value && idRes.value.toLowerCase() === targetLower) {
        const added = await addCandidate(candidate);
        if (added.timedOut) return { candidates, timedOut: true };
        if (!added.ok) return { candidates };
      }
    }
  }
  return { candidates };
}

/** Re-verify a macOS app's code signature and signer team before a silent R4
 *  open or launch, sharing a single 8,000 ms deadline (`req.deadlineMs`). */
export async function verifyMacosDesktopAppSigner(
  req: MacosSignerVerifyRequest,
  deps: MacosSignerVerifyDeps = {},
): Promise<MacosSignerVerifyResult> {
  if (!isStrictMacosBundleId(req.bundleId)) return { ok: false, reason: "invalid-bundle-id" };
  if (!isValidDesktopSignerTeamId(req.expectedTeamId))
    return { ok: false, reason: "invalid-team-id" };
  const now = deps.now ?? Date.now;
  const deadlineMs = req.deadlineMs ?? now() + (deps.budgetMs ?? OVERALL_VERIFY_BUDGET_MS);
  const runner = new BudgetedRunner(deps.run ?? defaultRunCommand, now, deadlineMs);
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
    );
    if (!check.ok) return check;
  }
  return { ok: true };
}
