#!/usr/bin/env node
// MSIX staged payload auditor and deterministic SHA-256 manifest verifier
// (RFC 0028 sections 7.1, 7.2, 8.2, 8.3).
//
// Enforces:
//   - Zero symlinks / reparse points anywhere in the staged tree (including node_modules)
//   - Zero WebView2 files (*WebView2*, WebView2Loader*)
//   - Zero signing/certificate/secret files (*.pfx, *.cer, *.p12, *.snk, *.pem, *.key, .env, ...)
//   - Required MSIX layout files present and non-empty
//   - Minimal AppxManifest.xml capabilities (strictly rescap:runFullTrust only)
//   - Deterministic sorted per-file SHA-256 manifest generation and fail-closed verification
//
// Usage:
//   node scripts/windows/verify-msix-payload.mjs --stage <dir> [--write-manifest <file>] [--require-placeholder-identity]
//   node scripts/windows/verify-msix-payload.mjs --stage <dir> --verify-manifest <file>

import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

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
  "Resources/THIRD_PARTY_NOTICES.md",
  "Resources/sbom.cdx.json",
];

const FORBIDDEN_SECRET_OR_SIGNING_FILE_RE =
  /(\.(pfx|cer|p12|snk|key|pem|spc|pvk)$|^\.env(\..+)?$|^\.npmrc$|^\.netrc$|^id_rsa|^credentials\.json$|^secrets\.json$|\.storageState\.json$)/i;

const FORBIDDEN_WEBVIEW_RE = /webview2/i;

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
const SYNTHETIC_MSFT_PFN_SUFFIX_RE = /8wekyb3d8bbwe/i;

function stripXmlComments(xml) {
  return xml.replace(/<!--[\s\S]*?-->/g, "");
}

/**
 * Audit an AppxManifest.xml document for RFC 0028 security invariants.
 * Returns an array of failure descriptions (empty means valid).
 */
export function auditAppxManifestXml(xmlText, opts = {}) {
  const errors = [];
  const active = stripXmlComments(xmlText);

  if (FORBIDDEN_WEBVIEW_RE.test(xmlText)) {
    errors.push("AppxManifest.xml must not reference WebView2");
  }
  if (SYNTHETIC_MSFT_PFN_SUFFIX_RE.test(xmlText)) {
    errors.push("AppxManifest.xml must not contain synthetic Microsoft package family suffixes");
  }

  const identityMatch = /<Identity\b([^>]*)\/>/i.exec(active);
  if (!identityMatch) {
    errors.push("AppxManifest.xml is missing <Identity ... />");
  } else {
    const attrs = identityMatch[1] ?? "";
    const name = /\bName="([^"]+)"/.exec(attrs)?.[1] ?? "";
    const publisher = /\bPublisher="([^"]+)"/.exec(attrs)?.[1] ?? "";
    const arch = /\bProcessorArchitecture="([^"]+)"/.exec(attrs)?.[1] ?? "";
    if (!name) errors.push("AppxManifest.xml Identity is missing Name");
    if (!publisher || !publisher.startsWith("CN=")) {
      errors.push("AppxManifest.xml Identity Publisher must start with CN=");
    }
    if (arch !== "x64") {
      errors.push(`AppxManifest.xml ProcessorArchitecture must be x64 (got "${arch}")`);
    }
    if (opts.requirePlaceholderIdentity) {
      if (name !== "Kalebtec.Browxai.Placeholder") {
        errors.push(`expected placeholder Identity Name, got "${name}"`);
      }
      if (publisher !== "CN=PlaceholderPublisher") {
        errors.push(`expected placeholder Identity Publisher, got "${publisher}"`);
      }
    }
  }

  if (
    !/<desktop6:FileSystemWriteVirtualization>\s*disabled\s*<\/desktop6:FileSystemWriteVirtualization>/i.test(
      active,
    )
  ) {
    errors.push(
      "AppxManifest.xml must set <desktop6:FileSystemWriteVirtualization>disabled</desktop6:FileSystemWriteVirtualization>",
    );
  }

  const startupMatch = /<desktop:StartupTask\b([^>]*)\/>/i.exec(active);
  if (!startupMatch) {
    errors.push("AppxManifest.xml is missing <desktop:StartupTask ... />");
  } else {
    const attrs = startupMatch[1] ?? "";
    if (!/\bTaskId="BrowxaiStartupTask"/.test(attrs)) {
      errors.push('AppxManifest.xml StartupTask TaskId must be "BrowxaiStartupTask"');
    }
    if (!/\bEnabled="false"/.test(attrs)) {
      errors.push('AppxManifest.xml StartupTask must default to Enabled="false"');
    }
  }

  const aliasExtMatch = /<uap5:Extension\b([^>]*)>([\s\S]*?)<\/uap5:Extension>/i.exec(active);
  if (
    !aliasExtMatch ||
    !/\bCategory="windows\.appExecutionAlias"/.test(aliasExtMatch[1] ?? "") ||
    !/\bExecutable="Resources\\bin\\browxai\.exe"/.test(aliasExtMatch[1] ?? "") ||
    !/<uap5:ExecutionAlias\b[^>]*\bAlias="browxai\.exe"/.test(aliasExtMatch[2] ?? "")
  ) {
    errors.push(
      'AppxManifest.xml must declare AppExecutionAlias "browxai.exe" targeting "Resources\\bin\\browxai.exe"',
    );
  }

  const capBlockMatch = /<Capabilities>([\s\S]*?)<\/Capabilities>/i.exec(active);
  if (!capBlockMatch) {
    errors.push("AppxManifest.xml is missing <Capabilities>");
  } else {
    const declared = [];
    const capRe = /<((?:[A-Za-z0-9_]+:)?(?:Capability|DeviceCapability))\b([^>]*)\/>/gi;
    let m;
    while ((m = capRe.exec(capBlockMatch[1] ?? "")) !== null) {
      const tag = m[1] ?? "";
      const name = /\bName="([^"]+)"/.exec(m[2] ?? "")?.[1] ?? "";
      declared.push(`${tag}:${name}`);
    }
    if (declared.length !== 1 || declared[0] !== "rescap:Capability:runFullTrust") {
      errors.push(
        `AppxManifest.xml must declare strictly rescap:Capability Name="runFullTrust" only (got: ${declared.join(", ") || "none"})`,
      );
    }
  }

  return errors;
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
    if (FORBIDDEN_SECRET_OR_SIGNING_FILE_RE.test(name)) {
      const insideNodeModules = relPath.startsWith("Resources/app/node_modules/");
      if (!insideNodeModules || /\.(pfx|cer|p12|snk|spc|pvk)$/i.test(name)) {
        errors.push(`signing or secret-shaped file forbidden in staged MSIX payload: ${relPath}`);
      }
    }
    if (relPath.startsWith("Resources/app/dist/") && FORBIDDEN_DIST_ENTRY_RE.test(name)) {
      errors.push(`forbidden file in staged dist: ${relPath}`);
    }
    if (REQUIRED_STAGED_FILES.includes(relPath) && size === 0) {
      errors.push(`required staged file is empty: ${relPath}`);
    }
  }

  if (fileSet.has("AppxManifest.xml")) {
    const manifestText = readFileSync(join(root, "AppxManifest.xml"), "utf8");
    errors.push(...auditAppxManifestXml(manifestText, opts));
  }

  if (fileSet.has("Resources/app/package.json")) {
    try {
      const pkg = JSON.parse(readFileSync(join(root, "Resources/app/package.json"), "utf8"));
      const scripts = pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
      const banned = BANNED_LIFECYCLE_SCRIPTS.filter((k) => k in scripts);
      if (banned.length > 0) {
        errors.push(`lifecycle scripts forbidden in staged package.json: ${banned.join(", ")}`);
      }
    } catch {
      errors.push("Resources/app/package.json is not valid JSON");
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
    if (
      relPath.startsWith("/") ||
      relPath.includes("\\") ||
      relPath.split("/").includes("..") ||
      relPath.split("/").includes(".")
    ) {
      errors.push(`unsafe relative path in manifest line ${i + 1}: ${relPath}`);
      continue;
    }
    if (expected.has(relPath)) {
      errors.push(`duplicate manifest path: ${relPath}`);
      continue;
    }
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
    } else {
      throw new Error(`unknown or incomplete argument: ${arg}`);
    }
  }
  if (!opts.stage) throw new Error("--stage <dir> is required");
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
  });
  if (!audit.ok) {
    for (const e of audit.errors) console.error(`FAIL: ${e}`);
    return 1;
  }

  if (opts.verifyManifest) {
    const manifestText = readFileSync(opts.verifyManifest, "utf8");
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
