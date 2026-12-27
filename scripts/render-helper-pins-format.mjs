// Validation and rendering helpers for `scripts/render-helper-pins-snippet.mjs`
// (RFC 0016 D20, RFC 0027 HS2/HS3). Pure Node, zero dependencies.

const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;
const UNSAFE_URL_CHARS_RE = /[\s"'\\]/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const STRICT_THUMBPRINT_RE = /^[0-9a-fA-F]{64}$/;
const PATH_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

export const REQUIRED_BASE_URL_PREFIX = "https://github.com/kalebteccom/browxai/releases/download/";

export const HELPER_ASSET_NAMES = Object.freeze({
  linuxX64: "browxai-desktop-helper-linux-x64",
  linuxArm64: "browxai-desktop-helper-linux-arm64",
  win32X64Signed: "browxai-desktop-helper-win32-x64.exe",
  win32X64Unsigned: "browxai-desktop-helper-win32-x64-unsigned.exe",
  win32X64UnsignedArchive: "browxai-desktop-helper-win32-x64-unsigned.zip",
});

const hasControlChar = (value) => {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) <= 0x1f || value.charCodeAt(i) === 0x7f) return true;
  }
  return false;
};

/** Validate a release semver string (without the `helpers-v` tag prefix). */
export function validateVersion(version) {
  if (typeof version !== "string" || !SEMVER_RE.test(version)) {
    throw new Error(`invalid --version "${String(version)}" (expected semver like 0.1.0)`);
  }
  return version;
}

function parsePinnedReleaseUrl(url, flagName) {
  if (typeof url !== "string" || url.length === 0) throw new Error(`${flagName} is required`);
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

/** Validate a GitHub release base URL and strip any trailing slash. */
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
  const parts = url.slice(REQUIRED_BASE_URL_PREFIX.length).split("/");
  if (parts.length !== 2 || !PATH_SEGMENT_RE.test(parts[0]) || !PATH_SEGMENT_RE.test(parts[1])) {
    throw new Error(
      `asset url must be "${REQUIRED_BASE_URL_PREFIX}<tag>/<filename>", got "${url}"`,
    );
  }
  return url;
}

function validateSignerSubject(subject, label) {
  if (typeof subject !== "string" || subject.trim().length === 0 || hasControlChar(subject)) {
    throw new Error(`invalid ${label}: must be a non-empty string without control characters`);
  }
  return subject;
}

function validateThumbprints(list, strictLowercase, label) {
  const re = strictLowercase ? SHA256_HEX_RE : STRICT_THUMBPRINT_RE;
  const msg = strictLowercase ? "64 lowercase hex chars" : "64 hexadecimal characters (SHA-256)";
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    if (typeof raw !== "string" || !re.test(raw)) {
      throw new Error(`invalid ${label}: must be ${msg}`);
    }
    const lower = raw.toLowerCase();
    if (seen.has(lower)) throw new Error(`duplicate ${label}: ${lower}`);
    seen.add(lower);
    out.push(lower);
  }
  return out;
}

/** Validate and normalize optional Windows Authenticode signer CLI/API options. */
export function normalizeWinSignerOptions(options) {
  const hasSubject = options.winSignerSubject !== undefined;
  const hasThumbprints = options.winSignerThumbprints !== undefined;
  const hasRequireTs = options.winRequireTimestamp !== undefined;
  if (!hasSubject && !hasThumbprints && !hasRequireTs) return undefined;
  if (!options.win32X64Signed) {
    throw new Error(
      "--win-signer-subject, --win-signer-thumbprint, and --win-require-timestamp require --win32-x64-signed",
    );
  }
  if (!hasSubject) {
    throw new Error(
      hasThumbprints
        ? "--win-signer-thumbprint requires --win-signer-subject"
        : "--win-require-timestamp requires --win-signer-subject and --win-signer-thumbprint",
    );
  }
  const subject = validateSignerSubject(options.winSignerSubject, "--win-signer-subject");
  if (!Array.isArray(options.winSignerThumbprints) || options.winSignerThumbprints.length === 0) {
    throw new Error("--win-signer-subject requires at least one --win-signer-thumbprint");
  }
  const thumbprints = validateThumbprints(
    options.winSignerThumbprints,
    false,
    "--win-signer-thumbprint",
  );
  if (hasRequireTs && typeof options.winRequireTimestamp !== "boolean") {
    throw new Error("invalid --win-require-timestamp: must be a boolean");
  }
  return {
    subject,
    thumbprints,
    requireTimestamp: hasRequireTs ? options.winRequireTimestamp : true,
  };
}

export function validatePinSigner(signer, label) {
  if (!signer || typeof signer !== "object" || Array.isArray(signer)) {
    throw new Error(`invalid signer for ${label}: must be an object`);
  }
  const subject = validateSignerSubject(signer.subject, `signer.subject for ${label}`);
  if (!Array.isArray(signer.thumbprints) || signer.thumbprints.length === 0) {
    throw new Error(`invalid signer.thumbprints for ${label}: must be a non-empty array`);
  }
  const thumbprints = validateThumbprints(
    signer.thumbprints,
    true,
    `signer.thumbprint for ${label}`,
  );
  if (signer.requireTimestamp !== undefined && typeof signer.requireTimestamp !== "boolean") {
    throw new Error(`invalid signer.requireTimestamp for ${label}: must be a boolean`);
  }
  return { subject, thumbprints, requireTimestamp: signer.requireTimestamp ?? true };
}

export function validatePinEntry(entry, label) {
  if (!entry || typeof entry !== "object") throw new Error(`missing pin entry for ${label}`);
  validateVersion(entry.version);
  validateAssetUrl(entry.url);
  if (typeof entry.sha256 !== "string" || !SHA256_HEX_RE.test(entry.sha256)) {
    throw new Error(`invalid sha256 for ${label}: must be 64 lowercase hex chars`);
  }
  if (!Number.isSafeInteger(entry.bytes) || entry.bytes <= 0) {
    throw new Error(`invalid byte length for ${label}: ${String(entry.bytes)}`);
  }
  const normalized = {
    version: entry.version,
    url: entry.url,
    sha256: entry.sha256,
    bytes: entry.bytes,
  };
  if (entry.signer !== undefined) normalized.signer = validatePinSigner(entry.signer, label);
  return normalized;
}

function formatPinSlot(target, entry, trailingComment) {
  if (entry === null) {
    return trailingComment ? `  "${target}": null, // ${trailingComment}` : `  "${target}": null,`;
  }
  const c = validatePinEntry(entry, target);
  const signerLines = c.signer
    ? [
        "    signer: {",
        `      subject: ${JSON.stringify(c.signer.subject)},`,
        "      thumbprints: [",
        ...c.signer.thumbprints.map((tp) => `        "${tp}",`),
        "      ],",
        `      requireTimestamp: ${c.signer.requireTimestamp},`,
        "    },",
      ]
    : [];
  return [
    `  "${target}": {`,
    `    version: "${c.version}",`,
    `    url: "${c.url}",`,
    `    sha256: "${c.sha256}",`,
    `    bytes: ${c.bytes},`,
    ...signerLines,
    "  },",
  ].join("\n");
}

/** Render the canonical TypeScript `HELPER_PINS` block for `src/util/helper-pins-data.ts`. */
export function renderHelperPinsSnippet(model) {
  const win32Comment =
    model.pins["win32-x64"] === null
      ? "keep null until Authenticode-signed off-CI and TPM-verified on Windows hardware"
      : null;
  return `${[
    "export const HELPER_PINS: Readonly<Record<DesktopHelperTarget, HelperPin | null>> = {",
    formatPinSlot("linux-x64", model.pins["linux-x64"], null),
    formatPinSlot("linux-arm64", model.pins["linux-arm64"], null),
    formatPinSlot("win32-x64", model.pins["win32-x64"], win32Comment),
    "};",
  ].join("\n")}\n`;
}

function validateUnsignedArtifactInfo(info, label) {
  if (!info || typeof info !== "object" || Array.isArray(info)) {
    throw new Error(`invalid ${label}: must be an object`);
  }
  if (
    typeof info.filename !== "string" ||
    !PATH_SEGMENT_RE.test(info.filename) ||
    info.filename.includes("..")
  ) {
    throw new Error(`invalid ${label}.filename: must be a safe basename`);
  }
  if (typeof info.sha256 !== "string" || !SHA256_HEX_RE.test(info.sha256)) {
    throw new Error(`invalid ${label}.sha256: must be 64 lowercase hex chars`);
  }
  if (!Number.isSafeInteger(info.bytes) || info.bytes <= 0) {
    throw new Error(`invalid ${label}.bytes: ${String(info.bytes)}`);
  }
  return { filename: info.filename, sha256: info.sha256, bytes: info.bytes };
}

/** Render the Markdown release-notes pin section for `src/util/helper-pins-data.ts`. */
export function renderReleasePinSection(model) {
  const version = validateVersion(model.version);
  const baseUrl = validateBaseUrl(model.baseUrl);
  const sections = [
    "`src/util/helper-pins-data.ts`:",
    "```ts",
    renderHelperPinsSnippet(model).trimEnd(),
    "```",
  ];
  if (model.unsignedWin32X64 === null || model.unsignedWin32X64 === undefined) {
    return `${sections.join("\n")}\n`;
  }
  const u = validateUnsignedArtifactInfo(model.unsignedWin32X64, "unsignedWin32X64");
  const archive =
    model.unsignedWin32X64.archive !== null && model.unsignedWin32X64.archive !== undefined
      ? validateUnsignedArtifactInfo(model.unsignedWin32X64.archive, "unsignedWin32X64.archive")
      : null;
  const signedUrl = `${baseUrl}/${HELPER_ASSET_NAMES.win32X64Signed}`;
  const archiveLine = archive
    ? [
        `- Unsigned archive (workflow artifact): \`${archive.filename}\` (${archive.bytes} bytes, SHA-256 \`${archive.sha256}\`)`,
      ]
    : [];
  sections.push(
    "",
    "### Windows `win32-x64` operator signing step (separate from CI)",
    "",
    'CI builds `browxai-desktop-helper-win32-x64-unsigned.exe` with zero signing secrets and uploads it only as a workflow artifact (never to public releases). Keep `HELPER_PINS["win32-x64"]` set to `null` until an operator completes off-CI Authenticode signing and Windows hardware TPM verification:',
    "",
    `- Unsigned binary (workflow artifact): \`${u.filename}\` (${u.bytes} bytes, SHA-256 \`${u.sha256}\`)`,
    ...archiveLine,
    "",
    "After verifying SLSA provenance on the unsigned workflow artifact, running `BROWX_REQUIRE_LIVE_TPM=1` tests on Windows hardware, signing the binary off-CI into `browxai-desktop-helper-win32-x64.exe`, attaching the signed binary plus updated `SHA256SUMS.txt` to the draft release, and publishing the release, generate the exact `win32-x64` pin entry:",
    "",
    "```bash",
    "node scripts/render-helper-pins-snippet.mjs \\",
    `  --version "${version}" \\`,
    `  --base-url "${baseUrl}" \\`,
    `  --win32-x64-signed path/to/${HELPER_ASSET_NAMES.win32X64Signed} \\`,
    `  --win32-x64-unsigned-sha256 "${u.sha256}" \\`,
    '  --win-signer-subject "<authenticode-subject-dn>" \\',
    '  --win-signer-thumbprint "<leaf-cert-sha256-thumbprint>"',
    "```",
    "",
    'Target `HELPER_PINS["win32-x64"]` shape (replace placeholders only from the signed `.exe`, never from the unsigned CI digest):',
    "",
    "```ts",
    `  "win32-x64": {\n    version: "${version}",\n    url: "${signedUrl}",`,
    '    sha256: "<signed-exe-sha256>",\n    bytes: 0, // <signed-exe-byte-length>',
    '    signer: {\n      subject: "<authenticode-subject-dn>",\n      thumbprints: ["<leaf-cert-sha256-thumbprint>"],\n      requireTimestamp: true,\n    },\n  },',
    "```",
  );
  return `${sections.join("\n")}\n`;
}
