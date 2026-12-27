// Bundle codesign verification, live-PID codesign verification, and bounded
// standard application directory scanning helpers for macOS R4 signer checks
// (RFC 0025 Slice P7).

import { join } from "node:path";
import {
  DESKTOP_SIGNER_APPLE,
  isValidDesktopSignerTeamId,
} from "../../../helper/operator-desktop-frames.js";
import { highReachCategoryFromMacosAppCategory } from "./desktop-high-reach.js";
import {
  MAX_FALLBACK_SCAN_BUNDLES,
  MAX_INFO_PLIST_BYTES,
  MAX_RAW_APP_ENTRIES_WALKED,
  OVERALL_VERIFY_BUDGET_MS,
  bufferContainsBundleId,
  buildMacosSignerRequirement,
  enclosingAppBundlePath,
  hasControlChars,
  isStrictMacosBundleId,
  parseCodesignDisplay,
  resolveBundleCacheKey,
  type BudgetedRunner,
  type BundleFsDeps,
} from "./desktop-signer-parse.js";

const CODESIGN = "/usr/bin/codesign";
const PLUTIL = "/usr/bin/plutil";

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

export interface CandidateScanResult {
  candidates: string[];
  timedOut?: boolean;
  scanCapExceeded?: boolean;
  invalidPath?: boolean;
}

export async function readPlistKey(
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

export async function verifyBundleWithRunner(
  bundlePath: string,
  expectedBundleId: string,
  expectedTeamId: string,
  runner: BudgetedRunner,
  allowHighReach: boolean,
  fsDeps: BundleFsDeps,
  bundleCache?: Map<string, { ok: true }>,
): Promise<MacosSignerVerifyResult> {
  if (!isStrictMacosBundleId(expectedBundleId)) return { ok: false, reason: "invalid-bundle-id" };
  if (!isValidDesktopSignerTeamId(expectedTeamId)) return { ok: false, reason: "invalid-team-id" };
  const bundle = enclosingAppBundlePath(bundlePath);
  if (!bundle) return { ok: false, reason: "bundle-not-found" };
  let cacheKey: string | null = null;
  if (bundleCache) {
    const keyRes = await resolveBundleCacheKey(
      bundle,
      expectedBundleId,
      expectedTeamId,
      allowHighReach,
      runner,
      fsDeps,
    );
    if (keyRes.timedOut) return { ok: false, reason: "verify-timeout" };
    cacheKey = keyRes.key;
    if (cacheKey && bundleCache.has(cacheKey)) return { ok: true };
  }
  // Guard `plutil` with a bounded non-blocking regular-file read (`<= 256 KiB`,
  // `O_NOFOLLOW | O_NONBLOCK`) so a FIFO or `/dev/zero` symlink never hangs `plutil`.
  const plistGuard = await runner.runFs(() =>
    fsDeps.readFileBytes(`${bundle}/Contents/Info.plist`),
  );
  if (plistGuard.timedOut) return { ok: false, reason: "verify-timeout" };
  if (!plistGuard.ok || plistGuard.value.length > MAX_INFO_PLIST_BYTES) {
    return { ok: false, reason: "plist-mismatch" };
  }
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
    { cwd: "/", maxTimeoutMs: OVERALL_VERIFY_BUDGET_MS },
  );
  if (!verify) return { ok: false, reason: "verify-timeout" };
  if (verify.status !== 0) {
    return { ok: false, reason: verify.status === null ? "verify-failed" : "signer-mismatch" };
  }
  if (expectedTeamId !== DESKTOP_SIGNER_APPLE) {
    const display = await runner.exec(CODESIGN, ["-d", "-v", "--", bundle], { cwd: "/" });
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
  if (bundleCache && cacheKey) bundleCache.set(cacheKey, { ok: true });
  return { ok: true };
}

/** Verify a live running PID via kernel-backed `codesign` display and strict
 *  requirement checks, returning its enclosing `.app` bundle path on success. */
export async function verifyLivePidCodesign(
  pidArg: string,
  expectedBundleId: string,
  expectedTeamId: string,
  runner: BudgetedRunner,
): Promise<{ ok: true; bundle: string } | { ok: false; reason: MacosSignerFailureReason }> {
  const display = await runner.exec(CODESIGN, ["-d", "-v", "--", pidArg], { cwd: "/" });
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
    { cwd: "/", maxTimeoutMs: OVERALL_VERIFY_BUDGET_MS },
  );
  if (!liveVerify) return { ok: false, reason: "verify-timeout" };
  if (liveVerify.status !== 0) {
    return { ok: false, reason: liveVerify.status === null ? "verify-failed" : "signer-mismatch" };
  }
  return { ok: true, bundle };
}

export interface StandardAppScanParams {
  readonly targetLower: string;
  readonly home: string;
  readonly runner: BudgetedRunner;
  readonly listDir: (dir: string) => Promise<string[]>;
  readonly readFileBytes: (path: string) => Promise<Buffer>;
  readonly candidates: string[];
  readonly seen: Set<string>;
  readonly keyOf: (p: string) => Promise<{ timedOut: true } | { timedOut: false; key: string }>;
  readonly addCandidate: (
    bundle: string,
  ) => Promise<{ timedOut: true } | { timedOut: false; ok: boolean }>;
}

/** Merge standard macOS application directories into the candidate set. Only
 *  bundles that survive the ASCII/UTF-16 Info.plist prefilter and invoke
 *  `plutil` count toward `MAX_FALLBACK_SCAN_BUNDLES = 128`. */
export async function scanStandardAppDirs(
  params: StandardAppScanParams,
): Promise<CandidateScanResult> {
  const {
    targetLower,
    home,
    runner,
    listDir,
    readFileBytes,
    candidates,
    seen,
    keyOf,
    addCandidate,
  } = params;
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
        !readRes.ok ||
        readRes.value.length > MAX_INFO_PLIST_BYTES ||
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
