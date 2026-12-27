#!/usr/bin/env node
// Pure Node renderer for canonical `HELPER_PINS` snippets in
// `src/util/helper-pins-data.ts` (RFC 0016 D20, RFC 0027 HS2/HS3).
//
// Deterministic, dependency-free, and safe to run both in CI (keeping
// `"win32-x64": null` until signed) and by a release operator after off-CI
// Authenticode signing (`--win32-x64-signed` + `--win32-x64-unsigned-sha256`
// or `--win32-x64-unsigned`, with optional `--win-signer-*` pin metadata).
// Never modifies or commits source files automatically.

import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  HELPER_ASSET_NAMES,
  normalizeWinSignerOptions,
  renderHelperPinsSnippet,
  renderReleasePinSection,
  REQUIRED_BASE_URL_PREFIX,
  validateBaseUrl,
  validatePinEntry,
  validateVersion,
} from "./render-helper-pins-format.mjs";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function validateSha256Hex(value, label) {
  if (typeof value !== "string" || !SHA256_HEX_RE.test(value.toLowerCase())) {
    throw new Error(`invalid ${label}: must be 64 hexadecimal characters`);
  }
  return value.toLowerCase();
}

export {
  HELPER_ASSET_NAMES,
  renderHelperPinsSnippet,
  renderReleasePinSection,
  REQUIRED_BASE_URL_PREFIX,
  validateBaseUrl,
  validateVersion,
};

const ELF_MAGIC = [0x7f, 0x45, 0x4c, 0x46];
const PE_SIG = [0x50, 0x45, 0x00, 0x00];
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];

const hasBytesAt = (buf, offset, seq) =>
  offset + seq.length <= buf.length && seq.every((b, idx) => buf[offset + idx] === b);

function assertPeHeader(buf, filePath) {
  if (buf.length < 0x40 || buf[0] !== 0x4d || buf[1] !== 0x5a) {
    throw new Error(`file does not start with PE MZ signature: ${filePath}`);
  }
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset < 0x40 || peOffset + 24 > buf.length) {
    throw new Error(`file has invalid PE header offset (${peOffset}): ${filePath}`);
  }
  if (!hasBytesAt(buf, peOffset, PE_SIG)) {
    throw new Error(`file is missing PE\\0\\0 signature: ${filePath}`);
  }
  const machine = buf.readUInt16LE(peOffset + 4);
  if (machine !== 0x8664) {
    throw new Error(
      `expected AMD64 PE machine type 0x8664, got 0x${machine.toString(16)}: ${filePath}`,
    );
  }
  return peOffset;
}

function assertSignedPe32Plus(buf, filePath) {
  const peOffset = assertPeHeader(buf, filePath);
  const sizeOfOptionalHeader = buf.readUInt16LE(peOffset + 20);
  const optOffset = peOffset + 24;
  // DataDirectory[4] (IMAGE_DIRECTORY_ENTRY_SECURITY) occupies bytes 144..151
  // of the PE32+ optional header (`peOffset + 24 + 144`).
  if (sizeOfOptionalHeader < 152 || optOffset + 152 > buf.length) {
    throw new Error(
      `PE32+ optional header is too small to contain Authenticode certificate table: ${filePath}`,
    );
  }
  const optMagic = buf.readUInt16LE(optOffset);
  if (optMagic !== 0x020b) {
    throw new Error(
      `expected PE32+ optional header magic 0x020b, got 0x${optMagic.toString(16)}: ${filePath}`,
    );
  }
  const numRvaAndSizes = buf.readUInt32LE(optOffset + 108);
  if (numRvaAndSizes <= 4) {
    throw new Error(
      `PE32+ optional header has NumberOfRvaAndSizes=${numRvaAndSizes} (must be > 4 for Authenticode certificate table): ${filePath}`,
    );
  }
  const certOffset = buf.readUInt32LE(optOffset + 144);
  const certSize = buf.readUInt32LE(optOffset + 148);
  if (certOffset === 0 || certSize === 0) {
    throw new Error(
      `PE binary has no Authenticode certificate table (unsigned; certOffset=${certOffset}, certSize=${certSize}): ${filePath}`,
    );
  }
  if (certOffset < optOffset + sizeOfOptionalHeader) {
    throw new Error(
      `PE Authenticode certificate table offset (${certOffset}) overlaps PE headers: ${filePath}`,
    );
  }
  if (certOffset + certSize > buf.length) {
    throw new Error(
      `PE Authenticode certificate table (offset=${certOffset}, size=${certSize}) exceeds file length (${buf.length}): ${filePath}`,
    );
  }
}

function assertBinaryMagic(buf, kind, filePath) {
  if (kind === "elf") {
    if (!hasBytesAt(buf, 0, ELF_MAGIC)) {
      throw new Error(`file does not start with ELF magic: ${filePath}`);
    }
    return;
  }
  if (kind === "pe") return void assertPeHeader(buf, filePath);
  if (kind === "pe-signed") return void assertSignedPe32Plus(buf, filePath);
  if (kind === "zip") {
    if (!hasBytesAt(buf, 0, ZIP_MAGIC)) {
      throw new Error(`file does not start with ZIP local-header magic: ${filePath}`);
    }
    return;
  }
  throw new Error(`unknown artifact kind "${kind}"`);
}

/**
 * Inspect a local helper artifact on disk, rejecting symlinks, empty files,
 * and unexpected binary headers (including missing Authenticode certificate
 * tables for `pe-signed`), and return its lowercase SHA-256 + byte length.
 */
export function inspectHelperArtifact(filePath, kind) {
  if (typeof filePath !== "string" || filePath.trim() === "") {
    throw new Error(`artifact path for ${kind} must be non-empty`);
  }
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`artifact must be a regular non-symlink file: ${filePath}`);
  }
  const buf = readFileSync(filePath);
  if (buf.length === 0) throw new Error(`artifact file is empty: ${filePath}`);
  assertBinaryMagic(buf, kind, filePath);
  return { sha256: createHash("sha256").update(buf).digest("hex"), bytes: buf.length };
}

function buildElfPin(filePath, target, assetName, version, baseUrl) {
  const info = inspectHelperArtifact(filePath, "elf");
  return validatePinEntry(
    { version, url: `${baseUrl}/${assetName}`, sha256: info.sha256, bytes: info.bytes },
    target,
  );
}

/**
 * Build validated pin data from local artifact file paths.
 * Keeps `"win32-x64": null` unless `--win32-x64-signed` is supplied with a
 * valid Authenticode certificate table AND verified to differ from the
 * unsigned CI digest (`--win32-x64-unsigned-sha256` or `--win32-x64-unsigned`).
 */
export function buildHelperPinModel(options) {
  const version = validateVersion(options.version);
  const baseUrl = validateBaseUrl(options.baseUrl);
  const winSigner = normalizeWinSignerOptions(options);

  if (options.win32X64UnsignedSha256 && !options.win32X64Signed) {
    throw new Error("--win32-x64-unsigned-sha256 requires --win32-x64-signed");
  }
  if (options.win32X64UnsignedArchive && options.win32X64Signed) {
    throw new Error("--win32-x64-unsigned-archive cannot be combined with --win32-x64-signed");
  }
  if (options.win32X64UnsignedArchive && !options.win32X64Unsigned) {
    throw new Error("--win32-x64-unsigned-archive requires --win32-x64-unsigned");
  }
  if (options.win32X64Signed && !options.win32X64UnsignedSha256 && !options.win32X64Unsigned) {
    throw new Error(
      "--win32-x64-signed requires --win32-x64-unsigned-sha256 or --win32-x64-unsigned to verify the signed binary differs from the unsigned CI build",
    );
  }

  const pins = {
    "linux-x64": options.linuxX64
      ? buildElfPin(options.linuxX64, "linux-x64", HELPER_ASSET_NAMES.linuxX64, version, baseUrl)
      : null,
    "linux-arm64": options.linuxArm64
      ? buildElfPin(
          options.linuxArm64,
          "linux-arm64",
          HELPER_ASSET_NAMES.linuxArm64,
          version,
          baseUrl,
        )
      : null,
    "win32-x64": null,
  };

  let unsignedWin32X64 = null;

  if (options.win32X64Signed) {
    let expectedUnsignedSha256 = options.win32X64UnsignedSha256
      ? validateSha256Hex(options.win32X64UnsignedSha256, "--win32-x64-unsigned-sha256")
      : null;
    if (options.win32X64Unsigned) {
      const unsignedInfo = inspectHelperArtifact(options.win32X64Unsigned, "pe");
      if (expectedUnsignedSha256 && expectedUnsignedSha256 !== unsignedInfo.sha256) {
        throw new Error(
          `--win32-x64-unsigned-sha256 (${expectedUnsignedSha256}) does not match --win32-x64-unsigned file (${unsignedInfo.sha256})`,
        );
      }
      expectedUnsignedSha256 = unsignedInfo.sha256;
    }

    const signedInfo = inspectHelperArtifact(options.win32X64Signed, "pe-signed");
    if (signedInfo.sha256 === expectedUnsignedSha256) {
      throw new Error(
        `signed win32-x64 binary SHA-256 (${signedInfo.sha256}) matches the unsigned CI build digest; refusing to pin unsigned bytes`,
      );
    }

    const winEntry = {
      version,
      url: `${baseUrl}/${HELPER_ASSET_NAMES.win32X64Signed}`,
      sha256: signedInfo.sha256,
      bytes: signedInfo.bytes,
      ...(winSigner !== undefined ? { signer: winSigner } : {}),
    };
    pins["win32-x64"] = validatePinEntry(winEntry, "win32-x64");
  } else if (options.win32X64Unsigned) {
    const binInfo = inspectHelperArtifact(options.win32X64Unsigned, "pe");
    const archive = options.win32X64UnsignedArchive
      ? {
          filename: HELPER_ASSET_NAMES.win32X64UnsignedArchive,
          ...inspectHelperArtifact(options.win32X64UnsignedArchive, "zip"),
        }
      : null;
    unsignedWin32X64 = {
      filename: HELPER_ASSET_NAMES.win32X64Unsigned,
      sha256: binInfo.sha256,
      bytes: binInfo.bytes,
      archive,
    };
  }

  return { version, baseUrl, pins, unsignedWin32X64 };
}

function parseStrictBoolean(value, flagName) {
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`invalid ${flagName} "${String(value)}" (expected "true" or "false")`);
}

const VALUE_FLAGS = {
  "--version": "version",
  "--base-url": "baseUrl",
  "--linux-x64": "linuxX64",
  "--linux-arm64": "linuxArm64",
  "--win32-x64-unsigned": "win32X64Unsigned",
  "--win32-x64-unsigned-archive": "win32X64UnsignedArchive",
  "--win32-x64-unsigned-sha256": "win32X64UnsignedSha256",
  "--win32-x64-signed": "win32X64Signed",
  "--format": "format",
};

function parseCliArgs(argv) {
  const opts = {
    version: "",
    baseUrl: "",
    linuxX64: undefined,
    linuxArm64: undefined,
    win32X64Unsigned: undefined,
    win32X64UnsignedArchive: undefined,
    win32X64UnsignedSha256: undefined,
    win32X64Signed: undefined,
    winSignerSubject: undefined,
    winSignerThumbprints: undefined,
    winRequireTimestamp: undefined,
    format: "ts",
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "-h" || flag === "--help") {
      opts.help = true;
      return opts;
    }
    const next = argv[i + 1];
    const requireValue = () => {
      if (next === undefined || next.startsWith("--")) throw new Error(`${flag} requires a value`);
      i += 1;
      return next;
    };
    if (Object.prototype.hasOwnProperty.call(VALUE_FLAGS, flag)) {
      opts[VALUE_FLAGS[flag]] = requireValue();
    } else if (flag === "--win-signer-subject") {
      if (opts.winSignerSubject !== undefined) {
        throw new Error("--win-signer-subject may only be specified once");
      }
      opts.winSignerSubject = requireValue();
    } else if (flag === "--win-signer-thumbprint") {
      opts.winSignerThumbprints ??= [];
      opts.winSignerThumbprints.push(requireValue());
    } else if (flag === "--win-require-timestamp") {
      if (opts.winRequireTimestamp !== undefined) {
        throw new Error("--win-require-timestamp may only be specified once");
      }
      opts.winRequireTimestamp = parseStrictBoolean(requireValue(), "--win-require-timestamp");
    } else {
      throw new Error(`unknown option: ${flag}`);
    }
  }

  if (!["ts", "release-section", "json"].includes(opts.format)) {
    throw new Error(`invalid --format "${opts.format}" (expected ts, release-section, or json)`);
  }
  return opts;
}

const USAGE = `Usage:
  node scripts/render-helper-pins-snippet.mjs \\
    --version <semver> \\
    --base-url https://github.com/kalebteccom/browxai/releases/download/<tag> \\
    [--linux-x64 <path>] \\
    [--linux-arm64 <path>] \\
    [--win32-x64-unsigned <path> [--win32-x64-unsigned-archive <path>]] \\
    [--win32-x64-signed <path> (--win32-x64-unsigned-sha256 <64-hex> | --win32-x64-unsigned <path>)] \\
    [--win-signer-subject <subject> --win-signer-thumbprint <64-hex> [--win-signer-thumbprint <64-hex> ...] [--win-require-timestamp <true|false>]] \\
    [--format ts|release-section|json]
`;

export function runCli(argv) {
  const opts = parseCliArgs(argv);
  if (opts.help) return USAGE;
  const model = buildHelperPinModel(opts);
  if (opts.format === "json") return `${JSON.stringify(model, null, 2)}\n`;
  if (opts.format === "release-section") return renderReleasePinSection(model);
  return renderHelperPinsSnippet(model);
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    process.stdout.write(runCli(process.argv.slice(2)));
  } catch (err) {
    console.error(
      `render-helper-pins-snippet: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
}
