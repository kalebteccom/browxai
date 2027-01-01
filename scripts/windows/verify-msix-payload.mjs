#!/usr/bin/env node
// MSIX staged payload auditor and deterministic SHA-256 manifest verifier
// (RFC 0028 sections 7.1, 7.2, 8.2, 8.3).
//
// Enforces:
//   - Zero symlinks / reparse points anywhere in the staged tree (including node_modules)
//   - Zero WebView2 files (*WebView2*, WebView2Loader*)
//   - Strict native binary allowlist for .exe, .dll, and .node files
//   - Zero signing/certificate/secret files (*.pfx, *.cer, *.p12, *.snk, *.pem, *.key, .env, ...)
//   - Required MSIX layout files present and non-empty (including browxai-desktop-helper.exe)
//   - Strict XML-parsed AppxManifest.xml invariants (zero DTD/ENTITY, strictly rescap:runFullTrust,
//     exact Extension Category allowlist, zero FileSystemWriteVirtualization/unvirtualizedResources/
//     allowElevation, StartupTask Enabled="false", exact AppExecutionAlias target, identity checks)
//   - Deterministic sorted per-file SHA-256 manifest generation and fail-closed verification
//
// Usage:
//   node scripts/windows/verify-msix-payload.mjs --stage <dir> [--write-manifest <file>] [--require-placeholder-identity | --release-mode]
//   node scripts/windows/verify-msix-payload.mjs --stage <dir> --verify-manifest <file> [--release-mode]

import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  ALLOWED_EXTENSION_CATEGORIES,
  FORBIDDEN_WEBVIEW_RE,
  auditAppxManifestXml,
} from "./verify-msix-manifest.mjs";
import { parseXmlStrict } from "./verify-msix-xml.mjs";

export { ALLOWED_EXTENSION_CATEGORIES, auditAppxManifestXml, parseXmlStrict };

/** Canonical POSIX relative path of the required desktop helper binary inside the MSIX tree. */
export const STAGED_DESKTOP_HELPER_REL_PATH = "Resources/helpers/browxai-desktop-helper.exe";

export const REQUIRED_STAGED_FILES = [
  "AppxManifest.xml",
  "Browxai.App.exe",
  "Assets/Square44x44Logo.png",
  "Assets/Square150x150Logo.png",
  "Assets/StoreLogo.png",
  "Resources/node/node.exe",
  "Resources/node/node-LICENSE",
  "Resources/app/package.json",
  "Resources/app/dist/cli.js",
  "Resources/bin/browxai.exe",
  STAGED_DESKTOP_HELPER_REL_PATH,
  "Resources/THIRD_PARTY_NOTICES.md",
  "Resources/sbom.cdx.json",
];

export const ALLOWED_STAGED_EXES = new Set([
  "Browxai.App.exe",
  "Resources/node/node.exe",
  "Resources/bin/browxai.exe",
  STAGED_DESKTOP_HELPER_REL_PATH,
]);

export const ALLOWED_STAGED_NODE_ADDONS = new Set([]);

const ALLOWED_ROOT_DLL_PATTERNS = [
  /^Browxai\.(App|Core|Platform\.Windows)\.dll$/,
  /^WinRT\.Runtime\.dll$/,
  /^Microsoft\.WinUI\.dll$/,
  /^Microsoft\.Windows\.SDK\.NET\.dll$/,
  /^Microsoft\.InteractiveExperiences\.Projection\.dll$/,
  /^Microsoft\.WindowsAppRuntime(\.[A-Za-z0-9]+)*\.dll$/,
  /^Microsoft\.WindowsAppSDK(\.[A-Za-z0-9]+)*\.dll$/,
  /^Microsoft\.Windows\.(ApplicationModel|AppLifecycle|AppNotifications|Globalization|Management|PushNotifications|Security|Storage|System|Workloads)(\.[A-Za-z0-9]+)*\.dll$/,
  /^Microsoft\.(UI|Graphics)(\.[A-Za-z0-9]+)*\.dll$/,
  /^Microsoft\.Internal\.FrameworkUdk\.dll$/,
  /^System\.[A-Za-z0-9.]+\.dll$/,
  /^(vcruntime140(_1)?|msvcp140(_1|_2|_atomic_wait|_codecvt_ids)?|concrt140)\.dll$/i,
];

const ALLOWED_LOCALE_SATELLITE_DLL_RE = /^(en-US|es-ES)\/Browxai\.[A-Za-z0-9.]+\.resources\.dll$/;
const ALLOWED_NATIVE_RUNTIME_DLL_PREFIX = "runtimes/win-x64/native/";

const FORBIDDEN_SECRET_OR_SIGNING_FILE_RE =
  /(\.(pfx|cer|p12|snk|key|pem|spc|pvk|crt|der|jks|keystore)$|^\.env(\..+)?$|^\.npmrc$|^\.netrc$|^id_rsa|^credentials\.json$|^secrets\.json$|\.storageState\.json$)/i;

const FORBIDDEN_BINARY_OR_SCRIPT_EXT_RE =
  /\.(com|scr|msi|msp|msu|sys|drv|cpl|ocx|hta|pif|vbs|vbe|wsf|wsh)$/i;

const FORBIDDEN_SHELL_SCRIPT_EXT_RE = /\.(cmd|bat|ps1)$/i;

const MAX_APPX_MANIFEST_BYTES = 256 * 1024;
const MAX_PACKAGE_JSON_BYTES = 2 * 1024 * 1024;
const MAX_PAYLOAD_MANIFEST_BYTES = 32 * 1024 * 1024;

const FORBIDDEN_DIST_ENTRY_RE =
  /(\.map$|\.test\.|\.spec\.|^__tests__$|^__fixtures__$|^node_modules$)/i;

const BANNED_LIFECYCLE_SCRIPTS = [
  "preinstall",
  "install",
  "postinstall",
  "preuninstall",
  "uninstall",
  "postuninstall",
];

const SHA256_LINE_RE = /^([0-9a-f]{64}) {2}(.+)$/;

function isAllowedStagedDll(relPath) {
  if (FORBIDDEN_WEBVIEW_RE.test(relPath)) return false;
  if (ALLOWED_LOCALE_SATELLITE_DLL_RE.test(relPath)) return true;
  if (relPath.startsWith(ALLOWED_NATIVE_RUNTIME_DLL_PREFIX)) {
    const rest = relPath.slice(ALLOWED_NATIVE_RUNTIME_DLL_PREFIX.length);
    if (rest.includes("/")) return false;
    return ALLOWED_ROOT_DLL_PATTERNS.some((re) => re.test(rest));
  }
  if (relPath.includes("/")) return false;
  return ALLOWED_ROOT_DLL_PATTERNS.some((re) => re.test(relPath));
}

function walkStageTree(rootDir) {
  const files = [];
  const symlinks = [];
  const dirs = [];

  function visit(currentDir) {
    const entries = readdirSync(currentDir).sort();
    for (const name of entries) {
      const full = join(currentDir, name);
      const relPath = relative(rootDir, full).split("\\").join("/");
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        symlinks.push(relPath);
        continue;
      }
      if (stat.isDirectory()) {
        dirs.push(relPath);
        visit(full);
      } else if (stat.isFile()) {
        files.push({ relPath, full, size: stat.size });
      } else {
        throw new Error(`unsupported non-regular filesystem entry in staged tree: ${relPath}`);
      }
    }
  }

  const rootStat = lstatSync(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("stage path must be a real directory (not a symlink)");
  }
  visit(rootDir);
  return { files, symlinks, dirs };
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function readRegularFileBounded(filePath, maxBytes, label) {
  const stat = lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file: ${filePath}`);
  }
  if (stat.size > maxBytes) {
    throw new Error(`${label} exceeds maximum allowed size (${maxBytes} bytes): ${filePath}`);
  }
  return readFileSync(filePath, "utf8");
}

/**
 * Audit a staged MSIX payload tree against all RFC 0028 W5 security gates.
 */
export function auditStagedMsixTree(stageDir, opts = {}) {
  const errors = [];
  const root = resolve(stageDir);
  let walked;
  try {
    walked = walkStageTree(root);
  } catch (err) {
    return {
      ok: false,
      errors: [err instanceof Error ? err.message : String(err)],
      fileCount: 0,
    };
  }

  for (const link of walked.symlinks) {
    errors.push(`symlink / reparse point forbidden in staged tree: ${link}`);
  }

  const fileSet = new Set(walked.files.map((f) => f.relPath));

  for (const required of REQUIRED_STAGED_FILES) {
    if (!fileSet.has(required)) {
      errors.push(`missing required staged file: ${required}`);
    }
  }

  for (const dir of walked.dirs) {
    if (dir === "Resources/app/node_modules/.pnpm") {
      errors.push("unhoisted pnpm store directory forbidden: Resources/app/node_modules/.pnpm");
    }
    if (dir.startsWith("Resources/app/dist/")) {
      const seg = basename(dir);
      if (FORBIDDEN_DIST_ENTRY_RE.test(seg)) {
        errors.push(`forbidden directory in staged dist: ${dir}`);
      }
    }
  }

  for (const { relPath, size } of walked.files) {
    const name = basename(relPath);
    if (FORBIDDEN_WEBVIEW_RE.test(relPath)) {
      errors.push(`WebView2 file forbidden in staged MSIX payload: ${relPath}`);
    }
    if (/\.exe$/i.test(name) && !ALLOWED_STAGED_EXES.has(relPath)) {
      errors.push(`unexpected .exe binary not in allowlist: ${relPath}`);
    }
    if (/\.node$/i.test(name) && !ALLOWED_STAGED_NODE_ADDONS.has(relPath)) {
      errors.push(`unexpected .node native addon not in allowlist: ${relPath}`);
    }
    if (
      /\.dll$/i.test(name) &&
      !FORBIDDEN_WEBVIEW_RE.test(relPath) &&
      !isAllowedStagedDll(relPath)
    ) {
      errors.push(`unexpected .dll binary not in allowlist: ${relPath}`);
    }
    if (FORBIDDEN_SECRET_OR_SIGNING_FILE_RE.test(name)) {
      errors.push(`signing or secret-shaped file forbidden in staged MSIX payload: ${relPath}`);
    }
    if (FORBIDDEN_BINARY_OR_SCRIPT_EXT_RE.test(name)) {
      errors.push(`forbidden executable or script extension in staged MSIX payload: ${relPath}`);
    }
    if (
      FORBIDDEN_SHELL_SCRIPT_EXT_RE.test(name) &&
      !relPath.startsWith("Resources/app/node_modules/")
    ) {
      errors.push(`unexpected shell script file in staged MSIX payload: ${relPath}`);
    }
    if (relPath.startsWith("Resources/app/dist/") && FORBIDDEN_DIST_ENTRY_RE.test(name)) {
      errors.push(`forbidden file in staged dist: ${relPath}`);
    }
    if (REQUIRED_STAGED_FILES.includes(relPath) && size === 0) {
      errors.push(`required staged file is empty: ${relPath}`);
    }
  }

  if (fileSet.has("AppxManifest.xml")) {
    try {
      const manifestText = readRegularFileBounded(
        join(root, "AppxManifest.xml"),
        MAX_APPX_MANIFEST_BYTES,
        "AppxManifest.xml",
      );
      errors.push(...auditAppxManifestXml(manifestText, opts));
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  if (fileSet.has("Resources/app/package.json")) {
    try {
      const pkgText = readRegularFileBounded(
        join(root, "Resources/app/package.json"),
        MAX_PACKAGE_JSON_BYTES,
        "Resources/app/package.json",
      );
      const pkg = JSON.parse(pkgText);
      const scripts = pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
      const banned = BANNED_LIFECYCLE_SCRIPTS.filter((k) => k in scripts);
      if (banned.length > 0) {
        errors.push(`lifecycle scripts forbidden in staged package.json: ${banned.join(", ")}`);
      }
    } catch (err) {
      if (err instanceof SyntaxError) {
        errors.push("Resources/app/package.json is not valid JSON");
      } else {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    fileCount: walked.files.length,
  };
}

/**
 * Generate deterministic sorted `<sha256>  <posix-rel-path>` manifest text for `stageDir`.
 */
export function generatePayloadManifest(stageDir) {
  const root = resolve(stageDir);
  const walked = walkStageTree(root);
  if (walked.symlinks.length > 0) {
    throw new Error(`refusing to hash staged tree containing symlinks: ${walked.symlinks[0]}`);
  }
  const lines = walked.files
    .map((f) => ({ relPath: f.relPath, hash: sha256File(f.full) }))
    .sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
    .map(({ relPath, hash }) => `${hash}  ${relPath}`);
  return `${lines.join("\n")}\n`;
}

/**
 * Verify every file in `stageDir` matches `manifestText` (fail-closed on any missing,
 * extra, symlinked, or modified file).
 */
export function verifyPayloadManifest(stageDir, manifestText) {
  const errors = [];
  const expected = new Map();
  const expectedLower = new Set();
  const rawLines = manifestText.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (line === "") continue;
    const m = SHA256_LINE_RE.exec(line);
    if (!m) {
      errors.push(`malformed manifest line ${i + 1}`);
      continue;
    }
    const hash = m[1];
    const relPath = m[2];
    const segments = relPath.split("/");
    if (
      relPath.length === 0 ||
      relPath.startsWith("/") ||
      relPath.endsWith("/") ||
      relPath.includes("\\") ||
      relPath.includes(":") ||
      // eslint-disable-next-line no-control-regex
      /[\x00-\x1f\x7f]/.test(relPath) ||
      relPath.endsWith(" ") ||
      segments.some((s) => s === "" || s === "." || s === ".." || s.endsWith(" "))
    ) {
      errors.push(`unsafe relative path in manifest line ${i + 1}: ${relPath}`);
      continue;
    }
    const lowerRel = relPath.toLowerCase();
    if (expected.has(relPath) || expectedLower.has(lowerRel)) {
      errors.push(`duplicate manifest path: ${relPath}`);
      continue;
    }
    expectedLower.add(lowerRel);
    expected.set(relPath, hash);
  }
  if (expected.size === 0) {
    errors.push("payload manifest contains no entries");
  }
  if (errors.length > 0) return { ok: false, errors };

  const root = resolve(stageDir);
  let walked;
  try {
    walked = walkStageTree(root);
  } catch (err) {
    return { ok: false, errors: [err instanceof Error ? err.message : String(err)] };
  }
  for (const link of walked.symlinks) {
    errors.push(`symlink forbidden in verified tree: ${link}`);
  }

  const seen = new Set();
  for (const { relPath, full } of walked.files) {
    seen.add(relPath);
    const want = expected.get(relPath);
    if (!want) {
      errors.push(`unexpected extra file not in manifest: ${relPath}`);
      continue;
    }
    const actual = sha256File(full);
    if (actual !== want) {
      errors.push(`SHA-256 mismatch for ${relPath}: expected ${want}, got ${actual}`);
    }
  }
  for (const relPath of expected.keys()) {
    if (!seen.has(relPath)) {
      errors.push(`missing file listed in manifest: ${relPath}`);
    }
  }

  return { ok: errors.length === 0, errors };
}

function parseCliArgs(argv) {
  const opts = {
    stage: "",
    writeManifest: "",
    verifyManifest: "",
    requirePlaceholderIdentity: false,
    releaseMode: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--stage" && i + 1 < argv.length) {
      opts.stage = argv[++i];
    } else if (arg === "--write-manifest" && i + 1 < argv.length) {
      opts.writeManifest = argv[++i];
    } else if (arg === "--verify-manifest" && i + 1 < argv.length) {
      opts.verifyManifest = argv[++i];
    } else if (arg === "--require-placeholder-identity") {
      opts.requirePlaceholderIdentity = true;
    } else if (arg === "--release-mode") {
      opts.releaseMode = true;
    } else {
      throw new Error(`unknown or incomplete argument: ${arg}`);
    }
  }
  if (!opts.stage) throw new Error("--stage <dir> is required");
  if (opts.requirePlaceholderIdentity && opts.releaseMode) {
    throw new Error("--require-placeholder-identity and --release-mode cannot be combined");
  }
  return opts;
}

function main(argv) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    console.error(`verify-msix-payload: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }

  const audit = auditStagedMsixTree(opts.stage, {
    requirePlaceholderIdentity: opts.requirePlaceholderIdentity,
    releaseMode: opts.releaseMode,
  });
  if (!audit.ok) {
    for (const e of audit.errors) console.error(`FAIL: ${e}`);
    return 1;
  }

  if (opts.verifyManifest) {
    let manifestText;
    try {
      manifestText = readRegularFileBounded(
        opts.verifyManifest,
        MAX_PAYLOAD_MANIFEST_BYTES,
        "--verify-manifest",
      );
    } catch (err) {
      console.error(`FAIL: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    const verified = verifyPayloadManifest(opts.stage, manifestText);
    if (!verified.ok) {
      for (const e of verified.errors) console.error(`FAIL: ${e}`);
      return 1;
    }
  }

  if (opts.writeManifest) {
    const manifest = generatePayloadManifest(opts.stage);
    writeFileSync(opts.writeManifest, manifest, "utf8");
  }

  console.log(`verify-msix-payload: ok (${audit.fileCount} files audited)`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)));
}
