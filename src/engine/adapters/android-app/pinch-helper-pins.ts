// SHA-256 artifact pin table and env-only override validation for the Android
// multi-touch pinch DEX helper (RFC 0018 D4).
//
// The release pin stays null until a reproducible signed DEX artifact is
// published, preserving the `native-pinch-needs-multitouch-driver` refusal by
// default. Local development and CI may opt in via `BROWX_ANDROID_PINCH_DEX_PATH`
// (env-only, never a config-store key), validated on host via non-symlink
// non-writable parent checks and `openSync(O_RDONLY | O_NOFOLLOW)` + `fstatSync`
// before hashing directly from the open file descriptor.

import { createHash, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";

/** Environment-only local/CI override path for a compiled pinch helper DEX. */
export const ANDROID_PINCH_DEX_PATH_ENV = "BROWX_ANDROID_PINCH_DEX_PATH";

/** Hard upper bound (64 KiB) on the single-file pinch helper DEX size. */
export const ANDROID_PINCH_MAX_BYTES = 65_536;

/** Canonical refusal code preserved whenever no pin or override is configured. */
export const NATIVE_PINCH_NEEDS_DRIVER_CODE = "native-pinch-needs-multitouch-driver";

export interface AndroidPinchHelperPin {
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
}

/** Stays null until a reproducible signed DEX artifact is published. */
export const ANDROID_PINCH_HELPER_PIN: AndroidPinchHelperPin | null = null;

export interface VerifiedPinchDex {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export type PinchHelperResolution =
  | { readonly kind: "override"; readonly dex: VerifiedPinchDex }
  | { readonly kind: "pin"; readonly pin: AndroidPinchHelperPin };

export interface PinchOverrideContext {
  readonly platform: NodeJS.Platform;
  readonly uid: number | undefined;
}

const SHA256_LOWER_HEX_RE = /^[0-9a-f]{64}$/;
const READ_CHUNK_BYTES = 8192;

function defaultOverrideContext(): PinchOverrideContext {
  return {
    platform: process.platform,
    uid: typeof process.getuid === "function" ? process.getuid() : undefined,
  };
}

/** Constant-time equality on two 64-character lowercase SHA-256 hex digests. */
export function pinchDigestsEqual(actualHex: string, expectedHex: string): boolean {
  const actual = actualHex.toLowerCase();
  const expected = expectedHex.toLowerCase();
  if (!SHA256_LOWER_HEX_RE.test(actual) || !SHA256_LOWER_HEX_RE.test(expected)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(actual, "utf8"), Buffer.from(expected, "utf8"));
}

/** Validate a release pin: non-empty version, HTTPS-only URL, 64 lowercase hex SHA-256, and 1..65536 byte cap. */
export function assertValidPinchPin(pin: AndroidPinchHelperPin): void {
  if (!pin.version.trim()) {
    throw new Error("android-pinch-invalid-pin: pin version must be non-empty.");
  }
  let parsed: URL;
  try {
    parsed = new URL(pin.url);
  } catch {
    throw new Error(`android-pinch-invalid-pin: invalid URL "${pin.url}".`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(
      `android-pinch-invalid-pin: pin URL must use https:, got "${parsed.protocol}".`,
    );
  }
  if (!SHA256_LOWER_HEX_RE.test(pin.sha256)) {
    throw new Error(
      "android-pinch-invalid-pin: pin sha256 must be 64 lowercase hexadecimal characters.",
    );
  }
  if (!Number.isSafeInteger(pin.bytes) || pin.bytes <= 0 || pin.bytes > ANDROID_PINCH_MAX_BYTES) {
    throw new Error(
      `android-pinch-invalid-pin: pin bytes must be an integer in 1..${ANDROID_PINCH_MAX_BYTES}, got ${String(pin.bytes)}.`,
    );
  }
}

function assertSafeParentDir(filePath: string, ctx: PinchOverrideContext): void {
  const parent = dirname(filePath);
  let pst;
  try {
    pst = lstatSync(parent);
  } catch {
    throw new Error(`android-pinch-unsafe-path: parent directory does not exist: ${parent}.`);
  }
  if (pst.isSymbolicLink() || !pst.isDirectory()) {
    throw new Error(
      `android-pinch-unsafe-path: parent directory must be a non-symlink directory: ${parent}.`,
    );
  }
  if (ctx.platform !== "win32") {
    if ((pst.mode & 0o022) !== 0) {
      throw new Error(
        `android-pinch-unsafe-path: parent directory is writable by group or others: ${parent}.`,
      );
    }
    if (ctx.uid !== undefined && pst.uid !== ctx.uid && pst.uid !== 0) {
      throw new Error(
        `android-pinch-unsafe-path: parent directory is owned by another user: ${parent}.`,
      );
    }
  }
}

function openNoFollowReadOnly(filePath: string, platform: NodeJS.Platform): number {
  const noFollowFlag = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  if (noFollowFlag === 0) {
    // Fallback for platforms without O_NOFOLLOW (Windows).
    let lst;
    try {
      lst = lstatSync(filePath);
    } catch {
      throw new Error(`android-pinch-unsafe-path: DEX file does not exist: ${filePath}.`);
    }
    if (lst.isSymbolicLink()) {
      throw new Error(`android-pinch-unsafe-path: DEX file must not be a symlink: ${filePath}.`);
    }
  }
  try {
    return openSync(filePath, constants.O_RDONLY | noFollowFlag);
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code)
        : "";
    if (code === "ELOOP" || (platform === "darwin" && code === "EMLINK")) {
      throw new Error(`android-pinch-unsafe-path: DEX file must not be a symlink: ${filePath}.`);
    }
    throw new Error(
      `android-pinch-unsafe-path: cannot open DEX file (${code || "error"}): ${filePath}.`,
    );
  }
}

function readAndHashFd(fd: number, expectedSize: number, filePath: string): VerifiedPinchDex {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let totalBytes = 0;

  while (true) {
    const n = readSync(fd, chunk, 0, chunk.length, null);
    if (n === 0) break;
    totalBytes += n;
    if (totalBytes > ANDROID_PINCH_MAX_BYTES) {
      throw new Error(
        `android-pinch-unsafe-path: DEX file exceeded ${ANDROID_PINCH_MAX_BYTES} bytes while reading: ${filePath}.`,
      );
    }
    hash.update(chunk.subarray(0, n));
  }

  if (totalBytes <= 0 || totalBytes !== expectedSize) {
    throw new Error(
      `android-pinch-unsafe-path: DEX file size changed during read (stat=${expectedSize}, read=${totalBytes}): ${filePath}.`,
    );
  }
  return {
    path: filePath,
    sha256: hash.digest("hex"),
    bytes: totalBytes,
  };
}

/**
 * Validate a host DEX file path and hash it directly from an `O_NOFOLLOW` file
 * descriptor so the validated metadata and returned SHA-256 correspond to the
 * exact same inode (RFC 0018 D4).
 */
export function loadVerifiedPinchDex(
  filePath: string,
  ctx: PinchOverrideContext = defaultOverrideContext(),
): VerifiedPinchDex {
  const trimmed = filePath.trim();
  if (!trimmed || !isAbsolute(trimmed)) {
    throw new Error(
      `android-pinch-unsafe-path: ${ANDROID_PINCH_DEX_PATH_ENV} must be an absolute path, got "${trimmed}".`,
    );
  }

  assertSafeParentDir(trimmed, ctx);
  const fd = openNoFollowReadOnly(trimmed, ctx.platform);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`android-pinch-unsafe-path: DEX path must be a regular file: ${trimmed}.`);
    }
    if (ctx.platform !== "win32") {
      if (ctx.uid !== undefined && st.uid !== ctx.uid) {
        throw new Error(
          `android-pinch-unsafe-path: DEX file is owned by another user: ${trimmed}.`,
        );
      }
      if ((st.mode & 0o022) !== 0) {
        throw new Error(
          `android-pinch-unsafe-path: DEX file is writable by group or others: ${trimmed}.`,
        );
      }
    }
    if (st.size <= 0 || st.size > ANDROID_PINCH_MAX_BYTES) {
      throw new Error(
        `android-pinch-unsafe-path: DEX file size must be in 1..${ANDROID_PINCH_MAX_BYTES} bytes, got ${st.size}: ${trimmed}.`,
      );
    }
    return readAndHashFd(fd, st.size, trimmed);
  } finally {
    closeSync(fd);
  }
}

/**
 * Validate a cached DEX file on disk against a pinned release entry using the
 * same `O_NOFOLLOW` + `fstatSync` descriptor read.
 */
export function verifyPinchDexAgainstPin(
  filePath: string,
  pin: AndroidPinchHelperPin,
  ctx: PinchOverrideContext = defaultOverrideContext(),
): VerifiedPinchDex {
  assertValidPinchPin(pin);
  const loaded = loadVerifiedPinchDex(filePath, ctx);
  if (loaded.bytes !== pin.bytes || !pinchDigestsEqual(loaded.sha256, pin.sha256)) {
    throw new Error(
      `android-pinch-digest-mismatch: expected ${pin.sha256} (${pin.bytes} bytes), got ${loaded.sha256} (${loaded.bytes} bytes).`,
    );
  }
  return loaded;
}

/**
 * Resolve the active pinch helper source from env override or release pin.
 * When both are absent, throws `native-pinch-needs-multitouch-driver`.
 */
export function resolvePinchHelper(
  env: Readonly<Record<string, string | undefined>> = process.env,
  opts: {
    readonly pin?: AndroidPinchHelperPin | null;
    readonly ctx?: PinchOverrideContext;
  } = {},
): PinchHelperResolution {
  const rawOverride = env[ANDROID_PINCH_DEX_PATH_ENV]?.trim();
  if (rawOverride) {
    return {
      kind: "override",
      dex: loadVerifiedPinchDex(rawOverride, opts.ctx),
    };
  }
  const pin = opts.pin !== undefined ? opts.pin : ANDROID_PINCH_HELPER_PIN;
  if (pin !== null) {
    assertValidPinchPin(pin);
    return { kind: "pin", pin };
  }
  throw new Error(
    `${NATIVE_PINCH_NEEDS_DRIVER_CODE}: android-app gesture_pinch requires a signed helper pin or ${ANDROID_PINCH_DEX_PATH_ENV}.`,
  );
}
