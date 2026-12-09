// macOS code-signature & signer team re-verification for R4 saved Permanent
// Allow opens and launches (RFC 0025 Slice P7).
//
// SECURITY:
// - Before allowing a silent R4 open or launch for a file-sourced Permanent
//   Allow entry that carries a bound `teamId`, the daemon re-verifies the
//   target macOS app bundle's code signature via `/usr/bin/codesign --verify
//   --strict -R=<requirement>` without ever executing the target binary.
// - For `"apple"`: requires `anchor apple and identifier "<exactBundleId>"`.
// - For a 10-character Apple Team ID `T`: requires
//   `anchor apple generic and identifier "<exactBundleId>" and certificate
//   leaf[subject.OU] = "T"` plus Apple Developer ID / Mac App Store OIDs
//   (matching `status-desktop-app-facts-io.swift`).
// - Fail-closed: any missing bundle, plist mismatch, unsigned/ad-hoc/tampered
//   signature, team mismatch, ambiguous mismatched copy, or timeout returns
//   `{ ok: false, reason }` so R4 never opens silently.

import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  DESKTOP_SIGNER_APPLE,
  isValidDesktopSignerTeamId,
} from "../../../helper/operator-desktop-frames.js";
import type { MacosCommandResult, MacosCommandRunner } from "./macos-helper-bundle.js";

const CODESIGN = "/usr/bin/codesign";
const PLUTIL = "/usr/bin/plutil";
const MDFIND = "/usr/bin/mdfind";
const PS = "/bin/ps";
const VERIFY_TIMEOUT_MS = 5_000;
const MAX_CANDIDATE_BUNDLES = 16;

const STRICT_BUNDLE_ID_RE = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

export type MacosSignerFailureReason =
  | "invalid-bundle-id"
  | "invalid-team-id"
  | "bundle-not-found"
  | "pid-bundle-not-found"
  | "plist-mismatch"
  | "signer-mismatch"
  | "ambiguous-bundles"
  | "verify-failed";

export type MacosSignerVerifyResult =
  { ok: true } | { ok: false; reason: MacosSignerFailureReason };

export interface MacosSignerVerifyRequest {
  bundleId: string;
  expectedTeamId: string;
  /** Running process PID when attaching to an existing app instance. */
  pid?: number;
}

export type MacosDesktopSignerVerifier = (
  req: MacosSignerVerifyRequest,
) => Promise<MacosSignerVerifyResult>;

export interface MacosSignerVerifyDeps {
  run?: MacosCommandRunner;
  listDir?: (dir: string) => Promise<string[]>;
  home?: string;
}

function defaultRunCommand(file: string, args: readonly string[]): Promise<MacosCommandResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        encoding: "utf8",
        timeout: VERIFY_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: 1 << 20,
        env: { PATH: "/usr/bin:/bin" },
      },
      (err, stdout, stderr) => {
        const code = (err as { code?: unknown } | null)?.code;
        const status = err ? (typeof code === "number" ? code : null) : 0;
        resolve({ status, stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

function isStrictMacosBundleId(raw: string): boolean {
  return raw.length > 0 && raw.length <= 1_024 && STRICT_BUNDLE_ID_RE.test(raw);
}

/** Build the strict `codesign -R=` requirement string for `exactBundleId` and
 *  `expectedTeamId`. Returns null if either input fails strict validation. */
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
    `and certificate leaf[subject.OU] = "${expectedTeamId}" ` +
    `and (certificate leaf[field.1.2.840.113635.100.6.1.9] or ` +
    `(certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13]))`
  );
}

/** Extract the enclosing `.app` bundle path from an executable or bundle path. */
export function enclosingAppBundlePath(path: string): string | null {
  const trimmed = path.trim();
  if (!trimmed.startsWith("/")) return null;
  if (trimmed.endsWith(".app")) return trimmed;
  const match = /^(.*?\.app)\/Contents\//.exec(trimmed);
  return match?.[1] ?? null;
}

async function readBundleIdFromPlist(
  run: MacosCommandRunner,
  bundlePath: string,
): Promise<string | null> {
  const res = await run(PLUTIL, [
    "-extract",
    "CFBundleIdentifier",
    "raw",
    "-o",
    "-",
    `${bundlePath}/Contents/Info.plist`,
  ]);
  if (res.status !== 0) return null;
  const id = res.stdout.trim();
  return isStrictMacosBundleId(id) ? id : null;
}

/** Verify one specific macOS `.app` bundle against `expectedBundleId` and
 *  `expectedTeamId` using `plutil` + `codesign --verify --strict -R=...`. */
export async function verifyMacosBundleSigner(
  bundlePath: string,
  expectedBundleId: string,
  expectedTeamId: string,
  run: MacosCommandRunner = defaultRunCommand,
): Promise<MacosSignerVerifyResult> {
  if (!isStrictMacosBundleId(expectedBundleId)) {
    return { ok: false, reason: "invalid-bundle-id" };
  }
  if (!isValidDesktopSignerTeamId(expectedTeamId)) {
    return { ok: false, reason: "invalid-team-id" };
  }
  const bundle = enclosingAppBundlePath(bundlePath);
  if (!bundle) {
    return { ok: false, reason: "bundle-not-found" };
  }
  const actualId = await readBundleIdFromPlist(run, bundle);
  if (!actualId || actualId.toLowerCase() !== expectedBundleId.toLowerCase()) {
    return { ok: false, reason: "plist-mismatch" };
  }
  const requirement = buildMacosSignerRequirement(actualId, expectedTeamId);
  if (!requirement) {
    return { ok: false, reason: "verify-failed" };
  }
  const verify = await run(CODESIGN, ["--verify", "--strict", `-R=${requirement}`, "--", bundle]);
  if (verify.status === 0) return { ok: true };
  if (verify.status === null) return { ok: false, reason: "verify-failed" };
  return { ok: false, reason: "signer-mismatch" };
}

async function bundlePathForPid(run: MacosCommandRunner, pid: number): Promise<string | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const res = await run(PS, ["-p", String(pid), "-o", "comm="]);
  if (res.status !== 0) return null;
  return enclosingAppBundlePath(res.stdout);
}

async function fallbackScanAppBundles(
  expectedBundleId: string,
  run: MacosCommandRunner,
  listDir: (dir: string) => Promise<string[]>,
  home: string,
): Promise<string[]> {
  const roots = [
    "/System/Applications",
    "/System/Applications/Utilities",
    "/Applications",
    "/Applications/Utilities",
    join(home, "Applications"),
  ];
  const matches: string[] = [];
  const targetLower = expectedBundleId.toLowerCase();
  for (const root of roots) {
    let entries: string[];
    try {
      entries = await listDir(root);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.endsWith(".app")) continue;
      const candidate = join(root, name);
      const id = await readBundleIdFromPlist(run, candidate);
      if (id && id.toLowerCase() === targetLower) {
        matches.push(candidate);
        if (matches.length > MAX_CANDIDATE_BUNDLES) return matches;
      }
    }
  }
  return matches;
}

async function resolveInstalledBundlePaths(
  bundleId: string,
  run: MacosCommandRunner,
  listDir: (dir: string) => Promise<string[]>,
  home: string,
): Promise<string[]> {
  // bundleId is already validated by STRICT_BUNDLE_ID_RE (alphanumeric, dots, hyphens only).
  const res = await run(MDFIND, [`kMDItemCFBundleIdentifier == "${bundleId}"c`]);
  if (res.status === 0) {
    const found: string[] = [];
    const seen = new Set<string>();
    for (const rawLine of res.stdout.split(/\r?\n/)) {
      const bundle = enclosingAppBundlePath(rawLine);
      if (!bundle || seen.has(bundle)) continue;
      seen.add(bundle);
      found.push(bundle);
      if (found.length > MAX_CANDIDATE_BUNDLES) return found;
    }
    if (found.length > 0) return found;
  }
  return fallbackScanAppBundles(bundleId, run, listDir, home);
}

/** Re-verify a macOS app's code signature and signer team before a silent R4
 *  open or launch. When `pid` is given, verifies the exact running process's
 *  enclosing `.app` bundle. Otherwise resolves installed `.app` bundles for
 *  `bundleId` and requires every candidate (up to 16) to satisfy the strict
 *  `codesign` requirement. Fails closed on any error, timeout, or mismatch. */
export async function verifyMacosDesktopAppSigner(
  req: MacosSignerVerifyRequest,
  deps: MacosSignerVerifyDeps = {},
): Promise<MacosSignerVerifyResult> {
  if (!isStrictMacosBundleId(req.bundleId)) {
    return { ok: false, reason: "invalid-bundle-id" };
  }
  if (!isValidDesktopSignerTeamId(req.expectedTeamId)) {
    return { ok: false, reason: "invalid-team-id" };
  }
  const run = deps.run ?? defaultRunCommand;

  if (req.pid !== undefined) {
    const pidBundle = await bundlePathForPid(run, req.pid);
    if (!pidBundle) return { ok: false, reason: "pid-bundle-not-found" };
    return verifyMacosBundleSigner(pidBundle, req.bundleId, req.expectedTeamId, run);
  }

  const listDir = deps.listDir ?? ((dir) => readdir(dir));
  const home = deps.home ?? homedir();
  const candidates = await resolveInstalledBundlePaths(req.bundleId, run, listDir, home);
  if (candidates.length === 0) {
    return { ok: false, reason: "bundle-not-found" };
  }
  if (candidates.length > MAX_CANDIDATE_BUNDLES) {
    return { ok: false, reason: "ambiguous-bundles" };
  }
  for (const candidate of candidates) {
    const check = await verifyMacosBundleSigner(candidate, req.bundleId, req.expectedTeamId, run);
    if (!check.ok) return check;
  }
  return { ok: true };
}
