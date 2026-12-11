#!/usr/bin/env node
// Pure Node renderer for canonical `HELPER_PINS` snippets in
// `src/util/helper-pins-data.ts` (RFC 0016 D20, RFC 0027).
//
// Deterministic, dependency-free, and safe to run both in CI (keeping
// `"win32-x64": null` until signed) and by a release operator after off-CI
// Authenticode signing (`--win32-x64-signed` + `--win32-x64-unsigned-sha256`
// or `--win32-x64-unsigned`). Never modifies or commits source files automatically.

import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;
const UNSAFE_URL_CHARS_RE = /[\s"'\\]/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const PATH_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

export const REQUIRED_BASE_URL_PREFIX = "https://github.com/kalebteccom/browxai/releases/download/";

export const HELPER_ASSET_NAMES = Object.freeze({
  linuxX64: "browxai-desktop-helper-linux-x64",
  linuxArm64: "browxai-desktop-helper-linux-arm64",
  win32X64Signed: "browxai-desktop-helper-win32-x64.exe",
  win32X64Unsigned: "browxai-desktop-helper-win32-x64-unsigned.exe",
  win32X64UnsignedArchive: "browxai-desktop-helper-win32-x64-unsigned.zip",
});

/** Validate a release semver string (without the `helpers-v` tag prefix). */
export function validateVersion(version) {
  if (typeof version !== "string" || !SEMVER_RE.test(version)) {
    throw new Error(`invalid --version "${String(version)}" (expected semver like 0.1.0)`);
  }
  return version;
}

function validateSha256Hex(value, label) {
  if (typeof value !== "string" || !SHA256_HEX_RE.test(value.toLowerCase())) {
    throw new Error(`invalid ${label}: must be 64 hexadecimal characters`);
  }
  return value.toLowerCase();
}

function parsePinnedReleaseUrl(url, flagName) {
  if (typeof url !== "string" || url.length === 0) {
    throw new Error(`${flagName} is required`);
  }
  if (UNSAFE_URL_CHARS_RE.test(url)) {
    throw new Error(`${flagName} must not contain whitespace, quotes, or backslashes`);
  }
  if (url.includes("..")) {
    throw new Error(`${flagName} must not contain path traversal segments ("..")`);
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`invalid ${flagName} "${url}"`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${flagName} must use https:, got "${parsed.protocol}"`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`${flagName} must not contain userinfo credentials`);
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error(`${flagName} must not contain query parameters or fragments`);
  }
  if (
    parsed.origin !== "https://github.com" ||
    !url.startsWith(REQUIRED_BASE_URL_PREFIX) ||
    !parsed.href.startsWith(REQUIRED_BASE_URL_PREFIX)
  ) {
    throw new Error(`${flagName} must start with "${REQUIRED_BASE_URL_PREFIX}", got "${url}"`);
  }
  return parsed;
}

/**
 * Validate a release download base URL strictly pinned to
 * `https://github.com/kalebteccom/browxai/releases/download/<tag>` and strip
 * any trailing slash.
 */
export function validateBaseUrl(baseUrl) {
  parsePinnedReleaseUrl(baseUrl, "--base-url");
  const normalized = baseUrl.replace(/\/+$/, "");
  if (!normalized.startsWith(REQUIRED_BASE_URL_PREFIX)) {
    throw new Error(
      `--base-url must include a release tag under "${REQUIRED_BASE_URL_PREFIX}", got "${baseUrl}"`,
    );
  }
  const tag = normalized.slice(REQUIRED_BASE_URL_PREFIX.length);
  if (!PATH_SEGMENT_RE.test(tag)) {
    throw new Error(
      `--base-url must point to a single release tag segment under "${REQUIRED_BASE_URL_PREFIX}", got "${baseUrl}"`,
    );
  }
  return normalized;
}

function validateAssetUrl(url) {
  parsePinnedReleaseUrl(url, "asset url");
  const remainder = url.slice(REQUIRED_BASE_URL_PREFIX.length);
  const parts = remainder.split("/");
  if (parts.length !== 2 || !PATH_SEGMENT_RE.test(parts[0]) || !PATH_SEGMENT_RE.test(parts[1])) {
    throw new Error(
      `asset url must be "${REQUIRED_BASE_URL_PREFIX}<tag>/<filename>", got "${url}"`,
    );
  }
  return url;
}

function assertPeHeader(buf, filePath) {
  if (buf.length < 0x40 || buf[0] !== 0x4d || buf[1] !== 0x5a) {
    throw new Error(`file does not start with PE MZ signature: ${filePath}`);
  }
  const peOffset = buf.readUInt32LE(0x3c);
  if (peOffset < 0x40 || peOffset + 24 > buf.length) {
    throw new Error(`file has invalid PE header offset (${peOffset}): ${filePath}`);
  }
  if (
    buf[peOffset] !== 0x50 ||
    buf[peOffset + 1] !== 0x45 ||
    buf[peOffset + 2] !== 0x00 ||
    buf[peOffset + 3] !== 0x00
  ) {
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
    if (
      buf.length < 4 ||
      buf[0] !== 0x7f ||
      buf[1] !== 0x45 ||
      buf[2] !== 0x4c ||
      buf[3] !== 0x46
    ) {
      throw new Error(`file does not start with ELF magic: ${filePath}`);
    }
    return;
  }
  if (kind === "pe") {
    assertPeHeader(buf, filePath);
    return;
  }
  if (kind === "pe-signed") {
    assertSignedPe32Plus(buf, filePath);
    return;
  }
  if (kind === "zip") {
    if (
      buf.length < 4 ||
      buf[0] !== 0x50 ||
      buf[1] !== 0x4b ||
      buf[2] !== 0x03 ||
      buf[3] !== 0x04
    ) {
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
  if (buf.length === 0) {
    throw new Error(`artifact file is empty: ${filePath}`);
  }
  assertBinaryMagic(buf, kind, filePath);
  const sha256 = createHash("sha256").update(buf).digest("hex");
  return { sha256, bytes: buf.length };
}

function validatePinEntry(entry, label) {
  if (!entry || typeof entry !== "object") {
    throw new Error(`missing pin entry for ${label}`);
  }
  validateVersion(entry.version);
  validateAssetUrl(entry.url);
  if (typeof entry.sha256 !== "string" || !SHA256_HEX_RE.test(entry.sha256)) {
    throw new Error(`invalid sha256 for ${label}: must be 64 lowercase hex chars`);
  }
  if (!Number.isSafeInteger(entry.bytes) || entry.bytes <= 0) {
    throw new Error(`invalid byte length for ${label}: ${String(entry.bytes)}`);
  }
  return {
    version: entry.version,
    url: entry.url,
    sha256: entry.sha256,
    bytes: entry.bytes,
  };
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
    "linux-x64": null,
    "linux-arm64": null,
    "win32-x64": null,
  };

  if (options.linuxX64) {
    const info = inspectHelperArtifact(options.linuxX64, "elf");
    pins["linux-x64"] = validatePinEntry(
      {
        version,
        url: `${baseUrl}/${HELPER_ASSET_NAMES.linuxX64}`,
        sha256: info.sha256,
        bytes: info.bytes,
      },
      "linux-x64",
    );
  }

  if (options.linuxArm64) {
    const info = inspectHelperArtifact(options.linuxArm64, "elf");
    pins["linux-arm64"] = validatePinEntry(
      {
        version,
        url: `${baseUrl}/${HELPER_ASSET_NAMES.linuxArm64}`,
        sha256: info.sha256,
        bytes: info.bytes,
      },
      "linux-arm64",
    );
  }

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

    pins["win32-x64"] = validatePinEntry(
      {
        version,
        url: `${baseUrl}/${HELPER_ASSET_NAMES.win32X64Signed}`,
        sha256: signedInfo.sha256,
        bytes: signedInfo.bytes,
      },
      "win32-x64",
    );
  } else if (options.win32X64Unsigned) {
    const binInfo = inspectHelperArtifact(options.win32X64Unsigned, "pe");
    let archive = null;
    if (options.win32X64UnsignedArchive) {
      const zipInfo = inspectHelperArtifact(options.win32X64UnsignedArchive, "zip");
      archive = {
        filename: HELPER_ASSET_NAMES.win32X64UnsignedArchive,
        sha256: zipInfo.sha256,
        bytes: zipInfo.bytes,
      };
    }
    unsignedWin32X64 = {
      filename: HELPER_ASSET_NAMES.win32X64Unsigned,
      sha256: binInfo.sha256,
      bytes: binInfo.bytes,
      archive,
    };
  }

  return {
    version,
    baseUrl,
    pins,
    unsignedWin32X64,
  };
}

function formatPinSlot(target, entry, trailingComment) {
  if (entry === null) {
    return trailingComment ? `  "${target}": null, // ${trailingComment}` : `  "${target}": null,`;
  }
  const checked = validatePinEntry(entry, target);
  return [
    `  "${target}": {`,
    `    version: "${checked.version}",`,
    `    url: "${checked.url}",`,
    `    sha256: "${checked.sha256}",`,
    `    bytes: ${checked.bytes},`,
    `  },`,
  ].join("\n");
}

/** Render the canonical TypeScript `HELPER_PINS` block for `src/util/helper-pins-data.ts`. */
export function renderHelperPinsSnippet(model) {
  const win32Comment =
    model.pins["win32-x64"] === null
      ? "keep null until Authenticode-signed off-CI and TPM-verified on Windows hardware"
      : null;
  const lines = [
    "export const HELPER_PINS: Readonly<Record<DesktopHelperTarget, HelperPin | null>> = {",
    formatPinSlot("linux-x64", model.pins["linux-x64"], null),
    formatPinSlot("linux-arm64", model.pins["linux-arm64"], null),
    formatPinSlot("win32-x64", model.pins["win32-x64"], win32Comment),
    "};",
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Render the Markdown release-notes pin section for `src/util/helper-pins-data.ts`,
 * including the separate Windows signing guidance when CI produced an unsigned binary.
 */
export function renderReleasePinSection(model) {
  const tsBlock = renderHelperPinsSnippet(model).trimEnd();
  const sections = ["`src/util/helper-pins-data.ts`:", "```ts", tsBlock, "```"];

  if (model.unsignedWin32X64) {
    const u = model.unsignedWin32X64;
    const signedUrl = `${model.baseUrl}/${HELPER_ASSET_NAMES.win32X64Signed}`;
    sections.push(
      "",
      "### Windows `win32-x64` operator signing step (separate from CI)",
      "",
      'CI builds `browxai-desktop-helper-win32-x64-unsigned.exe` with zero signing secrets and uploads it only as a workflow artifact (never to public releases). Keep `HELPER_PINS["win32-x64"]` set to `null` until an operator completes off-CI Authenticode signing and Windows hardware TPM verification:',
      "",
      `- Unsigned binary (workflow artifact): \`${u.filename}\` (${u.bytes} bytes, SHA-256 \`${u.sha256}\`)`,
    );
    if (u.archive) {
      sections.push(
        `- Unsigned archive (workflow artifact): \`${u.archive.filename}\` (${u.archive.bytes} bytes, SHA-256 \`${u.archive.sha256}\`)`,
      );
    }
    sections.push(
      "",
      "After verifying SLSA provenance on the unsigned workflow artifact, running `BROWX_REQUIRE_LIVE_TPM=1` tests on Windows hardware, signing the binary off-CI into `browxai-desktop-helper-win32-x64.exe`, attaching the signed binary plus updated `SHA256SUMS.txt` to the draft release, and publishing the release, generate the exact `win32-x64` pin entry:",
      "",
      "```bash",
      "node scripts/render-helper-pins-snippet.mjs \\",
      `  --version "${model.version}" \\`,
      `  --base-url "${model.baseUrl}" \\`,
      `  --win32-x64-signed path/to/${HELPER_ASSET_NAMES.win32X64Signed} \\`,
      `  --win32-x64-unsigned-sha256 "${u.sha256}"`,
      "```",
      "",
      'Target `HELPER_PINS["win32-x64"]` shape (replace placeholders only from the signed `.exe`, never from the unsigned CI digest):',
      "",
      "```ts",
      '  "win32-x64": {',
      `    version: "${model.version}",`,
      `    url: "${signedUrl}",`,
      '    sha256: "<signed-exe-sha256>",',
      "    bytes: 0, // <signed-exe-byte-length>",
      "  },",
      "```",
    );
  }

  return `${sections.join("\n")}\n`;
}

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
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`${flag} requires a value`);
      }
      i += 1;
      return next;
    };
    switch (flag) {
      case "--version":
        opts.version = requireValue();
        break;
      case "--base-url":
        opts.baseUrl = requireValue();
        break;
      case "--linux-x64":
        opts.linuxX64 = requireValue();
        break;
      case "--linux-arm64":
        opts.linuxArm64 = requireValue();
        break;
      case "--win32-x64-unsigned":
        opts.win32X64Unsigned = requireValue();
        break;
      case "--win32-x64-unsigned-archive":
        opts.win32X64UnsignedArchive = requireValue();
        break;
      case "--win32-x64-unsigned-sha256":
        opts.win32X64UnsignedSha256 = requireValue();
        break;
      case "--win32-x64-signed":
        opts.win32X64Signed = requireValue();
        break;
      case "--format":
        opts.format = requireValue();
        break;
      default:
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
    [--format ts|release-section|json]
`;

export function runCli(argv) {
  const opts = parseCliArgs(argv);
  if (opts.help) return USAGE;
  const model = buildHelperPinModel(opts);
  if (opts.format === "json") {
    return `${JSON.stringify(model, null, 2)}\n`;
  }
  if (opts.format === "release-section") {
    return renderReleasePinSection(model);
  }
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
