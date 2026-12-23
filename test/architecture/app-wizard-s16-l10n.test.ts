// Architecture guard for RFC 0024 Slice S16 (macOS app wizard step chrome,
// first-run state, command-link step, and Health EN/ES localization).
//
// Proves:
// 1. Zero user-visible string literals remain outside catalogs across the S16
//    Swift files (status-onboarding.swift, status-wizard-model.swift,
//    status-wizard-io.swift, status-command-link-model.swift,
//    status-first-run-model.swift, status-health-model.swift, and the wizard
//    controller methods in status-bar.swift).
// 2. Every catalog key referenced by those files exists in EN, ES,
//    en.lproj/Localizable.strings, es.lproj/Localizable.strings, and
//    promptStringsEnglishFallback with 100% placeholder parity.
// 3. status-bar.swift resolves AppStrings from setupRecord?.language via
//    AppStrings.forLocaleCode so the Welcome language picker switches the
//    wizard and popover live without restart.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { EN, type MessageKey } from "../../src/i18n/catalog-en.js";
import { ES } from "../../src/i18n/catalog-es.js";
import { placeholdersOf } from "../../src/i18n/translate.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

interface ExtractedLiteral {
  readonly line: number;
  readonly value: string;
  readonly isCatalogLookup: boolean;
  readonly hasInterpolation: boolean;
}

/** Tokenize Swift source (skipping line and nested block comments) and return
 *  every string literal with its 1-based line number and whether it is the
 *  first argument to `.text("...")`. */
function extractSwiftStringLiterals(source: string): ExtractedLiteral[] {
  const out: ExtractedLiteral[] = [];
  let i = 0;
  let line = 1;
  const n = source.length;

  while (i < n) {
    const ch = source[i]!;
    if (ch === "\n") {
      line++;
      i++;
      continue;
    }
    // Single-line comment
    if (ch === "/" && source[i + 1] === "/") {
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    // Block comment (Swift supports nesting)
    if (ch === "/" && source[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (source[i] === "\n") line++;
        if (source[i] === "/" && source[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }
    // Raw string literal #"..."#
    if (ch === "#" && source[i + 1] === '"') {
      const startLine = line;
      i += 2;
      let val = "";
      while (i < n && !(source[i] === '"' && source[i + 1] === "#")) {
        if (source[i] === "\n") line++;
        val += source[i];
        i++;
      }
      i += 2;
      out.push({ line: startLine, value: val, isCatalogLookup: false, hasInterpolation: false });
      continue;
    }
    // Standard string literal "..."
    if (ch === '"') {
      const startLine = line;
      const before = source.slice(Math.max(0, i - 32), i);
      const isCatalogLookup = /\.text\(\s*$/.test(before);
      i++;
      let val = "";
      let hasInterpolation = false;
      while (i < n && source[i] !== '"') {
        if (source[i] === "\n") line++;
        if (source[i] === "\\") {
          const next = source[i + 1];
          if (next === "(") {
            hasInterpolation = true;
            // Skip balanced interpolation (...) and extract any inner strings recursively.
            let paren = 1;
            const interpStart = i + 2;
            i += 2;
            while (i < n && paren > 0) {
              if (source[i] === "\n") line++;
              if (source[i] === "(") paren++;
              else if (source[i] === ")") paren--;
              else if (source[i] === '"') {
                // Skip inner quoted string while balancing parens.
                i++;
                while (i < n && source[i] !== '"') {
                  if (source[i] === "\\") i++;
                  if (source[i] === "\n") line++;
                  i++;
                }
              }
              i++;
            }
            const innerSrc = source.slice(interpStart, i - 1);
            for (const inner of extractSwiftStringLiterals(innerSrc)) {
              out.push({
                line: startLine,
                value: inner.value,
                isCatalogLookup: inner.isCatalogLookup,
                hasInterpolation: inner.hasInterpolation,
              });
            }
            val += "\\(...)";
            continue;
          }
          val += source[i]! + (next ?? "");
          i += 2;
          continue;
        }
        val += source[i];
        i++;
      }
      if (i < n) i++;
      out.push({ line: startLine, value: val, isCatalogLookup, hasInterpolation });
      continue;
    }
    i++;
  }
  return out;
}

const CATALOG_KEY_RE =
  /^(?:wizard|first-run|health|doctor|popover|approvals|sites|settings-write|settings|prompt)\.[a-z0-9._-]+$/i;

/** Non-user-visible technical string literals allowed in S16 Swift files:
 *  developer assertions, key equivalents, asset/env/capability/client/finding
 *  IDs, placeholder parameter keys, POSIX paths, CLI commands, and internal
 *  JSON/YAML parser or diagnostic report tokens. */
const TECHNICAL_LITERAL_ALLOWLIST = new Set<string>([
  // Developer / AppKit runtime constants
  "",
  " ",
  "\n",
  "\\n",
  "\\r",
  "\\u{1b}",
  "AppIcon",
  "init(coder:) is not supported",
  "UTC",
  "Contents",
  // Placeholder parameter names passed to AppStrings.text(_:_:)
  "step",
  "total",
  "last",
  "location",
  "oldInstall",
  "hint",
  "day",
  "month",
  "date",
  "count",
  "code",
  "reason",
  // Defaults / capability / env / wire / client identifiers
  "com.kalebtec.browxai.wizard.finish-later.v1",
  "com.kalebtec.browxai.onboarding.completed.v1",
  "native-desktop",
  "credentials",
  "capabilities.enabled",
  "BROWX_CAPABILITIES",
  "invalid-setting-value",
  "wizard-example",
  "native_desktop_app",
  "desktop_launch",
  "claude-desktop",
  "cursor",
  "antigravity",
  "browxai",
  "command-link.json",
  // Internal MCP card / snippet comparison & shell command strings (not prose)
  "Not found",
  "Not connected",
  "Claude Code",
  "Codex",
  "Codex (command)",
  "claude mcp add --scope user browxai -- browxai bridge",
  "codex mcp add browxai -- browxai bridge",
  'export PATH="$HOME/.local/bin:$PATH"',
  // POSIX path / shell quoting / JSON schema tokens
  "/",
  "//",
  ".",
  "..",
  "-",
  "+",
  ":",
  "T",
  "1",
  "-_./:",
  ".app",
  "/tmp",
  "/private/tmp",
  "/var/folders",
  "/private/var/folders",
  "/opt/homebrew/bin",
  "/usr/local/bin",
  ".app/Contents/Resources/bin/browxai",
  "/.browxai-runtime/bin/browxai",
  "/node_modules/browxai/dist/cli.js",
  "/Contents/Resources/bin/browxai",
  "version",
  "linkPath",
  "target",
  "createdBy",
  "updatedAt",
  "{",
  "}",
  // Command-link enum rawValues & internal JSON parse diagnostics
  "empty-entry",
  "relative-entry",
  "missing",
  "not-directory",
  "temp-directory",
  "app-bundle",
  "workspace",
  "other-owner",
  "world-writable",
  "group-writable",
  "ancestor-writable",
  "not-writable",
  "eligible",
  "shadowed-by-file",
  "shadowed-by-foreign-link",
  "shadowed-in-unsafe-directory",
  "link-home-directory",
  "link-path-directory",
  "link-homebrew-directory",
  "alreadyLinked",
  "replace",
  "shadowed",
  "caskManaged",
  "link",
  "noSafeDirectory",
  "already-linked",
  "replace-browxai",
  "cask-managed",
  "no-safe-directory",
  "UTF-8 BOM is not allowed",
  "duplicate object key",
  "not valid JSON",
  "root is not an object",
  "version is not a whole number",
  "target must be a normalized absolute path",
  "createdBy must be app or cli",
  "updatedAt must be a UTC ISO-8601 second timestamp",
  // Doctor finding codes / detector IDs / Health sanitized report tokens
  "needs-relaunch",
  "off-failed",
  "off-another-instance",
  "off-unsigned",
  "node-below-22",
  "cli-build-missing",
  "app-signature-invalid",
  "app-outside-applications",
  "command-not-on-path",
  "command-shadowed",
  "service-not-registered",
  "service-needs-approval",
  "service-not-running",
  "service-not-answering",
  "helper-not-running",
  "accessibility-missing",
  "screen-recording-missing",
  "screen-recording-needs-relaunch",
  "approvals-channel-failed",
  "approvals-another-instance",
  "approvals-unsigned",
  "approvals-token-invalid",
  "owner-auth-unavailable",
  "clients-none",
  "client-entry-stale",
  "client-entry-own-server",
  "consent-missing-or-old",
  "settings-failed-closed",
  "saved-list-narrows",
  "browser-unavailable",
  "workspace-not-writable",
  "desktop-no-apps",
  "atspi-unreachable",
  "credentials-provider-missing",
  "windows-long-paths-disabled",
  "windows-powershell-policy-restricted",
  "windows-path-shim-missing",
  "windows-not-interactive-session",
  "windows-onedrive-workspace",
  "windows-defender-quarantine-hint",
  "service.needs-approval",
  "service.not-registered",
  "service.not-running",
  "service.not-answering",
  "helper.not-running",
  "permission.accessibility-missing",
  "permission.screen-recording-missing",
  "approvals.channel-failed",
  "approvals.another-copy",
  "approvals.unsigned-build",
  "client.none-connected",
  "command.not-on-path",
  "consent.pending",
  "unknown",
  "arm64",
  "x86_64",
  "arm64e",
  "true",
  "false",
  "none",
  "first-run",
  "set-up",
  "browxai-health-report: v1",
  "facts:",
  "findings: none",
  "findings:",
]);

/** Patterns for pure structural interpolation templates (paths, shell commands,
 *  JSON serialization, YAML report lines, developer detail lines). */
const TECHNICAL_TEMPLATE_PATTERNS: readonly RegExp[] = [
  /^\\\(\.\.\.\) \\\(\.\.\.\)$/,
  /^ \\\(\.\.\.\)$/,
  /^\\\(\.\.\.\)\/\.local\/bin$/,
  /^\\\(\.\.\.\)\/bin\/browxai$/,
  /^npx -y \\\(\.\.\.\)$/,
  /^\\\(\.\.\.\) -- \\\(\.\.\.\) \\\(\.\.\.\)$/,
  /^\\\(\.\.\.\): \\\(\.\.\.\)$/,
  /^\\\(\.\.\.\) \(\\\(\.\.\.\)\)$/,
  /^setup record not used: \\\(\.\.\.\)$/,
  /^ {2}\\"[a-zA-Z]+\\": \\\(\.\.\.\),?$/,
  /^(?:app|macos|arch|phase): \\\(\.\.\.\)$/,
  /^ {2}[a-zA-Z0-9.]+: \\\(\.\.\.\)$/,
  /^ {2}- \\\(\.\.\.\) \(\\\(\.\.\.\)\)$/,
  /^(?:command-link record exceeds|unknown field|version |linkPath must be|target must be)/,
];

function isAllowedNonCatalogLiteral(lit: ExtractedLiteral): boolean {
  if (lit.isCatalogLookup && CATALOG_KEY_RE.test(lit.value)) return true;
  if (TECHNICAL_LITERAL_ALLOWLIST.has(lit.value)) return true;
  if (lit.hasInterpolation && TECHNICAL_TEMPLATE_PATTERNS.some((re) => re.test(lit.value))) {
    return true;
  }
  return false;
}

const S16_PURE_FILES = [
  "macos/launcher/status-onboarding.swift",
  "macos/launcher/status-wizard-model.swift",
  "macos/launcher/status-wizard-io.swift",
  "macos/launcher/status-command-link-model.swift",
  "macos/launcher/status-first-run-model.swift",
  "macos/launcher/status-health-model.swift",
] as const;

/** Extract the wizard/onboarding + clipboard controller slice of status-bar.swift
 *  (from `evaluateLaunchAutoOpenWizard` through `copyToClipboard`). */
function statusBarWizardSlice(): string {
  const src = read("macos/launcher/status-bar.swift");
  const start = src.indexOf("private func evaluateLaunchAutoOpenWizard()");
  const end = src.indexOf("/// The list of every release");
  if (start < 0 || end <= start) {
    throw new Error("Could not locate wizard controller section in status-bar.swift");
  }
  return src.slice(start, end);
}

describe("RFC 0024 S16 macOS wizard step chrome EN/ES localization", () => {
  it("leaves zero user-visible string literals outside catalogs in S16 Swift files", () => {
    const violations: string[] = [];

    for (const rel of S16_PURE_FILES) {
      const literals = extractSwiftStringLiterals(read(rel));
      for (const lit of literals) {
        if (!isAllowedNonCatalogLiteral(lit)) {
          violations.push(`${rel}:${lit.line}: ${JSON.stringify(lit.value)}`);
        }
      }
    }

    const barLiterals = extractSwiftStringLiterals(statusBarWizardSlice());
    for (const lit of barLiterals) {
      if (!isAllowedNonCatalogLiteral(lit)) {
        violations.push(
          `status-bar.swift (wizard section):${lit.line}: ${JSON.stringify(lit.value)}`,
        );
      }
    }

    expect(violations).toEqual([]);
  });

  it("rejects hardcoded user-visible English literals outside catalogs (guard self-test)", () => {
    const sample = `
      let btn = NSButton(title: "Continue", target: self, action: nil)
      let ok = strings.text("wizard.footer.continue")
    `;
    const violations = extractSwiftStringLiterals(sample)
      .filter((lit) => !isAllowedNonCatalogLiteral(lit))
      .map((lit) => lit.value);
    expect(violations).toEqual(["Continue"]);
  });

  it("wires every catalog key referenced in S16 Swift files across EN, ES, .strings, and Swift fallback with 100% placeholder parity", () => {
    const enStrings = read("macos/launcher/en.lproj/Localizable.strings");
    const esStrings = read("macos/launcher/es.lproj/Localizable.strings");
    const fallbackSwift = read("macos/launcher/status-strings-model.swift");

    const referenced = new Set<string>();
    for (const rel of S16_PURE_FILES) {
      for (const lit of extractSwiftStringLiterals(read(rel))) {
        if (lit.isCatalogLookup) referenced.add(lit.value);
      }
    }
    for (const lit of extractSwiftStringLiterals(statusBarWizardSlice())) {
      if (lit.isCatalogLookup) referenced.add(lit.value);
    }

    expect(referenced.size).toBeGreaterThanOrEqual(180);

    for (const key of [...referenced].sort()) {
      expect(key in EN, `EN missing ${key}`).toBe(true);
      expect(key in ES, `ES missing ${key}`).toBe(true);
      const enVal = EN[key as MessageKey];
      const esVal = ES[key as MessageKey];
      expect(placeholdersOf(esVal), `placeholder parity for ${key}`).toEqual(placeholdersOf(enVal));
      expect(enStrings, `en.lproj missing ${key}`).toContain(`"${key}" = `);
      expect(esStrings, `es.lproj missing ${key}`).toContain(`"${key}" = `);
      expect(fallbackSwift, `promptStringsEnglishFallback missing ${key}`).toContain(`"${key}":`);
    }
  });

  it("resolves live wizard language from setupRecord?.language via AppStrings.forLocaleCode", () => {
    const stringsModel = read("macos/launcher/status-strings-model.swift");
    const statusBar = read("macos/launcher/status-bar.swift");

    expect(stringsModel).toContain("static func forLocaleCode(");
    expect(statusBar).toContain("AppStrings.forLocaleCode(setupRecord?.language?.value.rawValue)");
    expect(statusBar).toContain(
      "openAppWizard(facts: facts, record: setupRecord, mode: mode, strings: strings)",
    );
    expect(statusBar).toContain(
      "onboarding.update(viewModel: vm, commandLinkStepModel: stepModel, strings: strings)",
    );
    expect(statusBar).toContain(
      "buildFirstRunState(\n            facts: firstRunFacts, record: setupRecord, strings: currentAppStrings())",
    );
  });
});
