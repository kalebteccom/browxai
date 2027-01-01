// Digest-pinning, symlink-chain verification, TOCTOU-defeating staging, and
// fixed-path discovery helpers for `src/util/windows-pipe-client.ts`.
//
// SECURITY: Never reads environment variables (`BROWX_DESKTOP_HELPER_PATH` or
// `LOCALAPPDATA`) to choose the verifier binary, and NEVER skips digest pin
// verification even when `helperBinary` is explicitly provided.

import { execFileSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { chmodSync, lstatSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readBoundedRegularFile } from "./bounded-file-read.js";
import { pinFor } from "./helper-pins-data.js";
import { log } from "./logging.js";
import { currentWin32UserSid, restrictWin32PrivateDir } from "./win32-acl.js";
import { rmSyncWithRetry } from "./win32-fs.js";

const HELPER_EXE_NAME = "browxai-desktop-helper.exe";
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** Canonical POSIX relative path of the bundled desktop helper inside the Windows MSIX package. */
export const PACKAGED_WINDOWS_HELPER_REL_PATH = `Resources/helpers/${HELPER_EXE_NAME}`;

/** SHA-256 digest + exact byte length pin for the Windows pipe verifier binary. */
export interface WindowsPipeHelperPin {
  readonly sha256: string;
  readonly bytes: number;
}

/**
 * Single canonical release pin for `browxai-desktop-helper.exe` (`win32-x64`),
 * derived directly from `pinFor("win32", "x64")` in `src/util/helper-pins-data.ts`.
 * Stays `null` (failing closed) until a signed/attested Windows helper release
 * is built and pinned via the RFC 0027 release flow.
 */
export const WINDOWS_PIPE_HELPER_PIN: WindowsPipeHelperPin | null = pinFor("win32", "x64");

export interface StagedHelperBinary {
  readonly path: string;
  readonly cleanup: () => void;
}

export interface HelperBinaryStageOptions {
  readonly helperBinary?: string;
  readonly expectedPin?: WindowsPipeHelperPin | null;
  readonly alreadyStaged?: boolean;
}

/** True when `pin` has a valid 64-hex SHA-256 digest and positive safe integer byte size. */
export function isValidWindowsPipeHelperPin(pin: WindowsPipeHelperPin): boolean {
  return (
    Number.isSafeInteger(pin.bytes) && pin.bytes > 0 && SHA256_HEX_RE.test(pin.sha256.toLowerCase())
  );
}

/**
 * Check `filePath` and its install directory chain (up to 3 ancestor dirs:
 * file, `bin/`, helper root) for symlinks / reparse points via `lstatSync`.
 */
export function hasNoSymlinkInInstallChain(filePath: string): boolean {
  let current = resolve(filePath);
  for (let depth = 0; depth < 3; depth += 1) {
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) return false;
      if (depth === 0 && !stat.isFile()) return false;
      if (depth > 0 && !stat.isDirectory()) return false;
    } catch {
      return false;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return true;
}

function readAndVerifyHelperBytesSync(
  filePath: string,
  pin: WindowsPipeHelperPin,
): Buffer | undefined {
  if (!isValidWindowsPipeHelperPin(pin)) return undefined;
  if (!hasNoSymlinkInInstallChain(filePath)) return undefined;
  const expectedHex = pin.sha256.toLowerCase();
  try {
    const data = readBoundedRegularFile(filePath, {
      maxBytes: pin.bytes,
      tool: "windows-pipe-client",
      noFollow: true,
    });
    if (data.byteLength !== pin.bytes) return undefined;
    const actualHex = createHash("sha256").update(data).digest("hex");
    if (!timingSafeEqual(Buffer.from(actualHex, "utf8"), Buffer.from(expectedHex, "utf8"))) {
      return undefined;
    }
    return data;
  } catch {
    return undefined;
  }
}

/**
 * Verify a candidate helper binary on disk is a regular non-symlink file inside
 * a non-symlink install dir chain whose byte length and SHA-256 digest match
 * `pin` in constant time.
 */
export function verifyHelperPinSync(filePath: string, pin: WindowsPipeHelperPin): boolean {
  return readAndVerifyHelperBytesSync(filePath, pin) !== undefined;
}

/**
 * Defeat verify-then-spawn TOCTOU on user-writable install directories:
 * verify `sourcePath` against `pin`, copy its verified bytes into a per-run
 * private directory (`0700`), re-hash the staged copy against `pin`, and return
 * the staged path + cleanup callback. Returns `undefined` on any mismatch.
 */
export function stageVerifiedHelperBinarySync(
  sourcePath: string,
  pin: WindowsPipeHelperPin,
): StagedHelperBinary | undefined {
  const bytes = readAndVerifyHelperBytesSync(sourcePath, pin);
  if (!bytes) return undefined;
  let stageDir: string | undefined;
  try {
    stageDir = mkdtempSync(join(tmpdir(), "browxai-helper-run-"));
    if (process.platform === "win32") {
      restrictWin32PrivateDir(
        "windows-pipe-client staging directory",
        stageDir,
        process.env,
        (message) => log.warn(message),
        (file, args, opts) => execFileSync(file, [...args], opts),
        () => currentWin32UserSid(process.env),
      );
    } else {
      chmodSync(stageDir, 0o700);
    }
    const stagedPath = join(stageDir, HELPER_EXE_NAME);
    writeFileSync(stagedPath, bytes, { mode: 0o700 });
    if (!verifyHelperPinSync(stagedPath, pin)) {
      rmSyncWithRetry(stageDir, { recursive: true, force: true });
      return undefined;
    }
    const dirToClean = stageDir;
    return {
      path: stagedPath,
      cleanup: () => {
        try {
          rmSyncWithRetry(dirToClean, { recursive: true, force: true });
        } catch {
          /* best-effort cleanup */
        }
      },
    };
  } catch {
    if (stageDir) {
      try {
        rmSyncWithRetry(stageDir, { recursive: true, force: true });
      } catch {
        /* best-effort cleanup */
      }
    }
    return undefined;
  }
}

/**
 * Resolve the installed Windows pipe verifier binary strictly from fixed
 * non-env installation paths (package directory and OS `homedir()`) and verify
 * its SHA-256 digest and byte length against `expectedPin` (failing closed when
 * no pin is configured or digest does not match).
 */
export function resolveInstalledWindowsPipeHelper(
  opts: {
    readonly home?: string;
    readonly packageRoot?: string;
    readonly expectedPin?: WindowsPipeHelperPin | null;
    readonly verifyPin?: (path: string, pin: WindowsPipeHelperPin) => boolean;
  } = {},
): string | undefined {
  const pin = opts.expectedPin !== undefined ? opts.expectedPin : WINDOWS_PIPE_HELPER_PIN;
  if (!pin || !isValidWindowsPipeHelperPin(pin)) return undefined;

  const checkPin = opts.verifyPin ?? verifyHelperPinSync;
  const home = opts.home ?? homedir();
  const pkgRoot = opts.packageRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

  // Never read process.env.LOCALAPPDATA or BROWX_DESKTOP_HELPER_PATH here;
  // derive known user-local paths exclusively from OS homedir() and package root.
  const packagedRelParts = PACKAGED_WINDOWS_HELPER_REL_PATH.split("/");
  const candidates: string[] = [join(pkgRoot, ...packagedRelParts)];
  if (
    basename(pkgRoot).toLowerCase() === "app" &&
    basename(dirname(pkgRoot)).toLowerCase() === "resources"
  ) {
    // Inside an MSIX install, import.meta.url sits under <msixRoot>/Resources/app/dist/,
    // so pkgRoot is <msixRoot>/Resources/app and the sibling helper lives at
    // <msixRoot>/Resources/helpers/browxai-desktop-helper.exe.
    candidates.push(join(resolve(pkgRoot, "..", ".."), ...packagedRelParts));
  }
  candidates.push(
    join(pkgRoot, "helpers", "desktop", "bin", HELPER_EXE_NAME),
    join(home, ".browxai-helpers", "bin", HELPER_EXE_NAME),
    join(home, "AppData", "Local", "Browxai", "bin", HELPER_EXE_NAME),
  );
  for (const candidate of candidates) {
    if (checkPin(candidate, pin)) return candidate;
  }
  return undefined;
}

/** Resolve and stage the verified helper binary, enforcing digest pinning on every path. */
export function resolveAndStageHelperBinary(
  opts: HelperBinaryStageOptions,
): StagedHelperBinary | undefined {
  const pin = opts.expectedPin !== undefined ? opts.expectedPin : WINDOWS_PIPE_HELPER_PIN;
  // SECURITY: Never skip pin verification even when helperBinary is explicitly provided.
  if (!pin || !isValidWindowsPipeHelperPin(pin)) return undefined;

  const source =
    opts.helperBinary?.trim() || resolveInstalledWindowsPipeHelper({ expectedPin: pin });
  if (!source) return undefined;

  if (opts.alreadyStaged) {
    return verifyHelperPinSync(source, pin)
      ? { path: source, cleanup: () => undefined }
      : undefined;
  }
  return stageVerifiedHelperBinarySync(source, pin);
}
