// D20 helper artifact pins (RFC 0016 section 6.4, 7, D20).
//
// Linux and Windows desktop helpers are distributed as separate release
// artifacts whose exact HTTPS URL, SHA-256 digest and byte size are pinned
// here. Every slot stays null until a helper release is published, so
// `browxai desktop helper install` refuses with `desktop-helper-not-published`.
//
// `BROWX_DESKTOP_HELPER_PATH` is an environment-only development and CI
// override. It is never a config-store key and is refused when group- or
// world-writable.

import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream, lstatSync, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { DesktopError, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";

/** Environment-only helper binary override for development and CI. */
export const HELPER_PATH_ENV = "BROWX_DESKTOP_HELPER_PATH";

/** Supported downloadable helper targets (macOS ships inside Browxai.app). */
export type DesktopHelperTarget = "linux-x64" | "linux-arm64" | "win32-x64";

export interface HelperPin {
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
}

/**
 * Release artifact pins by `<platform>-<arch>`. All slots are null until a
 * signed helper release exists.
 */
export const HELPER_PINS: Readonly<Record<DesktopHelperTarget, HelperPin | null>> = {
  "linux-x64": null,
  "linux-arm64": null,
  "win32-x64": null,
};

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** Map Node `process.platform` + `process.arch` to a downloadable target slot. */
export function helperTargetFor(platform: string, arch: string): DesktopHelperTarget | undefined {
  const key = `${platform}-${arch}`;
  if (key === "linux-x64" || key === "linux-arm64" || key === "win32-x64") return key;
  return undefined;
}

/** Return the pinned release entry for `(platform, arch)`, or null when none is published. */
export function pinFor(
  platform: string,
  arch: string,
  table: Readonly<Record<DesktopHelperTarget, HelperPin | null>> = HELPER_PINS,
): HelperPin | null {
  const target = helperTargetFor(platform, arch);
  return target ? table[target] : null;
}

/** Validate a pin's URL (HTTPS only), SHA-256 hex format and positive byte size. */
export function assertValidPin(pin: HelperPin): void {
  let parsed: URL;
  try {
    parsed = new URL(pin.url);
  } catch {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperInvalidPin,
      `helper pin URL is not valid: "${pin.url}".`,
    );
  }
  if (parsed.protocol !== "https:") {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperInvalidPin,
      `helper pin URL must use https:, got "${parsed.protocol}".`,
    );
  }
  if (!SHA256_HEX_RE.test(pin.sha256.toLowerCase())) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperInvalidPin,
      "helper pin sha256 must be 64 hexadecimal characters.",
    );
  }
  if (!Number.isSafeInteger(pin.bytes) || pin.bytes <= 0) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperInvalidPin,
      `helper pin bytes must be a positive integer, got ${String(pin.bytes)}.`,
    );
  }
}

/** Stream-hash a file on disk and return its lowercase SHA-256 hex digest and byte length. */
export async function hashFileSha256(filePath: string): Promise<{ sha256: string; bytes: number }> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    let bytes = 0;
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      bytes += buf.length;
      hash.update(buf);
    });
    stream.on("error", reject);
    stream.on("end", () => resolve({ sha256: hash.digest("hex"), bytes }));
  });
}

/** Constant-time equality on two 64-char hex SHA-256 digests. */
export function digestsEqual(actualHex: string, expectedHex: string): boolean {
  const a = Buffer.from(actualHex.toLowerCase(), "utf8");
  const b = Buffer.from(expectedHex.toLowerCase(), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Re-check an installed helper binary against its pinned SHA-256 and byte
 * length before spawning it (RFC 0016 D20). Refuses symlinks and mismatches.
 */
export async function verifyHelperDigest(filePath: string, pin: HelperPin): Promise<void> {
  assertValidPin(pin);
  let st;
  try {
    st = lstatSync(filePath);
  } catch {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperDigestMismatch,
      `helper binary does not exist at ${filePath}.`,
    );
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperUnsafePath,
      `helper binary at ${filePath} must be a regular file, not a symlink.`,
    );
  }
  const { sha256, bytes } = await hashFileSha256(filePath);
  if (bytes !== pin.bytes || !digestsEqual(sha256, pin.sha256)) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperDigestMismatch,
      `helper binary at ${filePath} failed digest verification (expected ${pin.sha256} / ${pin.bytes} bytes, got ${sha256} / ${bytes} bytes). Reinstall with \`browxai desktop helper install\`.`,
    );
  }
}

export interface OverrideCheckContext {
  platform: NodeJS.Platform;
  uid: number | undefined;
}

/**
 * Validate `BROWX_DESKTOP_HELPER_PATH` for development and CI: must be an
 * absolute path to an existing regular file, and on POSIX neither the file nor
 * its parent directory may be group- or world-writable.
 */
export function assertSafeHelperOverride(filePath: string, ctx: OverrideCheckContext): string {
  const trimmed = filePath.trim();
  if (!isAbsolute(trimmed)) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperUnsafePath,
      `${HELPER_PATH_ENV} must be an absolute path, got "${trimmed}".`,
    );
  }
  let st;
  try {
    st = statSync(trimmed);
  } catch {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperUnsafePath,
      `${HELPER_PATH_ENV} does not exist: ${trimmed}.`,
    );
  }
  if (!st.isFile()) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperUnsafePath,
      `${HELPER_PATH_ENV} must point to a regular file: ${trimmed}.`,
    );
  }
  if (ctx.platform !== "win32") {
    if (ctx.uid !== undefined && st.uid !== ctx.uid) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.helperUnsafePath,
        `${HELPER_PATH_ENV} (${trimmed}) is owned by another user.`,
      );
    }
    if ((st.mode & 0o022) !== 0) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.helperUnsafePath,
        `${HELPER_PATH_ENV} (${trimmed}) is writable by group or others. Run: chmod go-w ${trimmed}`,
      );
    }
    const parent = dirname(trimmed);
    const pst = statSync(parent);
    if ((pst.mode & 0o022) !== 0) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.helperUnsafePath,
        `parent directory of ${HELPER_PATH_ENV} (${parent}) is writable by group or others.`,
      );
    }
  }
  return trimmed;
}
