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
import { createReadStream, lstatSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import {
  HELPER_PINS,
  helperTargetFor,
  pinFor,
  type DesktopHelperTarget,
  type HelperPin,
  type HelperPinSigner,
} from "../../../util/helper-pins-data.js";
import { DesktopError, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";
import {
  isValidWindowsAclPath,
  verifyWindowsPathAndParentAcl,
  type WindowsAclDeps,
} from "./helper-windows-acl.js";

export {
  HELPER_PINS,
  helperTargetFor,
  pinFor,
  type DesktopHelperTarget,
  type HelperPin,
  type HelperPinSigner,
};

/** Environment-only helper binary override for development and CI (Linux only). */
export const HELPER_PATH_ENV = "BROWX_DESKTOP_HELPER_PATH";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const STRICT_SHA256_THUMBPRINT_RE = /^[0-9a-fA-F]{64}$/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function assertValidPinSigner(signer: HelperPinSigner): void {
  if (typeof signer !== "object" || signer === null) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperInvalidPin,
      "helper pin signer must be an object when present.",
    );
  }
  if (
    typeof signer.subject !== "string" ||
    signer.subject.trim().length === 0 ||
    hasControlChar(signer.subject)
  ) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperInvalidPin,
      "helper pin signer subject must be a non-empty string without control characters.",
    );
  }
  if (!Array.isArray(signer.thumbprints) || signer.thumbprints.length === 0) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperInvalidPin,
      "helper pin signer thumbprints must be a non-empty array of SHA-256 hex strings.",
    );
  }
  for (const thumbprint of signer.thumbprints) {
    if (typeof thumbprint !== "string" || !STRICT_SHA256_THUMBPRINT_RE.test(thumbprint)) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.helperInvalidPin,
        "helper pin signer thumbprint must be 64 hexadecimal characters (SHA-256).",
      );
    }
  }
  if (signer.requireTimestamp !== undefined && typeof signer.requireTimestamp !== "boolean") {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperInvalidPin,
      "helper pin signer requireTimestamp must be a boolean when present.",
    );
  }
}

/** Validate a pin's URL (HTTPS only), SHA-256 hex format, positive byte size, and optional signer. */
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
  if (pin.signer !== undefined) {
    assertValidPinSigner(pin.signer);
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
  env?: Readonly<Record<string, string | undefined>>;
  windowsAcl?: WindowsAclDeps;
}

/**
 * Validate `BROWX_DESKTOP_HELPER_PATH` for development and CI: must be an
 * absolute path to an existing regular file, and neither the file nor its
 * parent directory may be writable by other users (POSIX mode/owner checks on
 * Linux/macOS, NTFS ACL checks on Windows).
 */
export function assertSafeHelperOverride(filePath: string, ctx: OverrideCheckContext): string {
  const trimmed = filePath.trim();
  if (!isAbsolute(trimmed)) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperUnsafePath,
      `${HELPER_PATH_ENV} must be an absolute path, got "${trimmed}".`,
    );
  }
  if (ctx.platform === "win32" && !isValidWindowsAclPath(trimmed)) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperUnsafePath,
      `${HELPER_PATH_ENV} must be a valid absolute Windows file path (windows-acl-invalid-path).`,
      { aclCode: "windows-acl-invalid-path" },
    );
  }
  let st;
  try {
    st = lstatSync(trimmed);
  } catch {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperUnsafePath,
      `${HELPER_PATH_ENV} does not exist: ${trimmed}.`,
    );
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperUnsafePath,
      `${HELPER_PATH_ENV} must point to a regular file, not a symlink: ${trimmed}.`,
    );
  }
  const parent = dirname(trimmed);
  let pst;
  try {
    pst = lstatSync(parent);
  } catch {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperUnsafePath,
      `parent directory of ${HELPER_PATH_ENV} does not exist: ${parent}.`,
    );
  }
  if (pst.isSymbolicLink() || !pst.isDirectory()) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperUnsafePath,
      `parent directory of ${HELPER_PATH_ENV} must be a real directory, not a symlink: ${parent}.`,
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
    if ((pst.mode & 0o022) !== 0) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.helperUnsafePath,
        `parent directory of ${HELPER_PATH_ENV} (${parent}) is writable by group or others.`,
      );
    }
  } else {
    const acl = verifyWindowsPathAndParentAcl(trimmed, "helper binary", "parent directory", {
      env: ctx.env,
      ...ctx.windowsAcl,
    });
    if (!acl.ok) {
      throw new DesktopError(DESKTOP_EXTRA_CODES.helperUnsafePath, acl.reason, {
        aclCode: acl.code,
      });
    }
  }
  return trimmed;
}
