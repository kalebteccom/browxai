// Settings registry inventory, parity and self-service fitness tests (RFC 0023
// section 7).
//
// 1. Source-grep inventory: every BROWX_* token under src/, macos/, helpers/,
//    and scripts/ (outside tests, src/settings/, the generated Swift file, and
//    the generator script) and every process.env BROWX_* access in src/ must be
//    registered in src/settings/registry.json, every registered env var must
//    still appear in source, and no scanned source file may construct BROWX_*
//    env names dynamically.
// 2. Registry parity: every ConfigLayer key appears once, every envLayer() var
//    carries its configKey, policy widening directions match config-ceiling.ts
//    and STRICTER_WHEN_ABSENT, and validator goldens agree with real TS readers.
// 3. Self-service isolation: only src/util/workspace.ts names daemon-settings.json
//    or daemon-effective.json (solely in PROTECTED_FILES so no tool resolves to
//    them, and never reads/opens them); settable configKeys stay within envLayer()
//    plus the three operational store keys; no tool module mentions a registry id;
//    no runtime src/ module imports src/settings/.

import { readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import "../../src/tools/tool-metadata.js";

import {
  doesSettingChangeWiden,
  gateForSettingChange,
  loadSettingsRegistry,
  type SettingSpec,
} from "../../src/settings/settings-registry.js";
import {
  SETTING_VALIDATORS,
  serializeSettingForEnv,
  validateSettingValue,
  type SettingValidatorName,
} from "../../src/settings/settings-validators.js";
import {
  STRICTER_WHEN_ABSENT,
  resolveCapabilities,
  resolveConfirmHooks,
} from "../../src/util/capabilities.js";
import { BUILTIN_DEFAULTS, envLayer } from "../../src/util/config-store.js";
import { parseChromiumSandbox } from "../../src/util/chromium-sandbox.js";
import { resolveRetentionDays } from "../../src/util/diagnostics.js";
import { parseToolList } from "../../src/util/tool-list.js";
import { parseToolProfile } from "../../src/util/tool-profile.js";
import { isValidNpmPackageName } from "../../src/util/npm-package-name.js";
import { resolveCredentialsProvider } from "../../src/util/credentials-providers.js";
import { resolveNavigateExtraSchemes } from "../../src/policy/navigation-scheme.js";
import { resolveOriginPolicy } from "../../src/policy/origin.js";
import { validateEngine } from "../../src/engine/select.js";
import { firefoxChannelFromEnv } from "../../src/engine/adapters/playwright-firefox.js";
import {
  desktopAppsFrom,
  desktopPermabanFrom,
  quitOnCloseFrom,
  wholeNumberFrom,
} from "../../src/engine/adapters/desktop/desktop-config.js";
import { iosTargetFrom } from "../../src/engine/adapters/ios/device-config.js";
import { deviceLimitsFrom } from "../../src/engine/adapters/ios/device-limits.js";
import { androidDeviceLimitsFrom } from "../../src/engine/adapters/android-app/device-limits.js";
import {
  parseAndroidCdpMode,
  parseAndroidTargetSelector,
} from "../../src/engine/adapters/android-cdp-policy.js";
import { parseNativeSecretNames } from "../../src/page/native-secret-policy.js";
import { resolveCaptchaProvider } from "../../src/page/solve-captcha.js";
import { operatorExtensionsDir } from "../../src/session/extensions.js";
import { assertByobAttach } from "../../src/session/byob-attach.js";
import { mebibytesFrom } from "../../src/util/capture-limits.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const GENERATED_SWIFT = "macos/launcher/status-settings-registry.generated.swift";
const GENERATED_CSHARP = "windows/Browxai.Core/SettingsRegistry.generated.cs";
const GENERATOR_SCRIPTS = new Set([
  "scripts/gen-settings-registry.mjs",
  "scripts/gen-settings-registry-emit.mjs",
]);
const SKIP_DIRS = new Set(["node_modules", "target", "dist", ".git", "bin", "obj"]);
const BINARY_EXT =
  /\.(png|jpe?g|gif|webp|icns|ico|pdf|woff2?|ttf|zip|tar|gz|dex|jar|class|o|a|dylib|so|exe|bin)$/i;
const WILDCARD_ENV_RE = /BROWX_[A-Z0-9_]*_\*(?!\/)/g;
const DYNAMIC_ENV_RE = /BROWX_(?:[A-Z0-9_]*_)?(?:\$\{|["']\s*\+|\\\()/g;

function walkFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, acc);
    else acc.push(full);
  }
  return acc;
}

const rel = (abs: string): string => relative(ROOT, abs).split("\\").join("/");

// Exclude Rust integration tests (`helpers/**/tests/**`) from product source scans:
// test-only controls like `BROWX_REQUIRE_LIVE_*` live there and are never registered
// as product settings. Production Rust code under `helpers/**/src/**` remains scanned.
const RUST_INTEGRATION_TEST_RE = /^helpers\/(?:.+\/)?tests\//;
const isRustIntegrationTestPath = (relPath: string): boolean =>
  RUST_INTEGRATION_TEST_RE.test(relPath);

// CI/release helper scripts that intentionally name the test-only control
// `BROWX_REQUIRE_LIVE_TPM` (guarding against setting it in GitHub-hosted CI and
// printing the off-CI hardware verification command). Still scanned for all
// other `BROWX_*` tokens and dynamic env construction.
const HELPER_RELEASE_TPM_GUARD_SCRIPTS = new Set([
  "scripts/check-helpers-workflow.mjs",
  "scripts/check-helpers-workflow-rules.mjs",
  "scripts/render-helper-pins-snippet.mjs",
  "scripts/render-helper-pins-format.mjs",
]);

// Release script that invokes `pnpm test:keystone` with the test-only control
// `BROWX_REQUIRE_BROWSER=1`. Still scanned for all other `BROWX_*` tokens and
// dynamic env construction.
const RELEASE_KEYSTONE_ENV_SCRIPTS = new Set(["scripts/release.sh"]);

function nonTestSourceFiles(roots: readonly string[]): string[] {
  const out: string[] = [];
  for (const r of roots) {
    for (const full of walkFiles(join(ROOT, r))) {
      const p = rel(full);
      if (
        p.endsWith(".test.ts") ||
        p.endsWith(".test.mjs") ||
        p.endsWith("-check.swift") ||
        p.includes(".Tests/") ||
        isRustIntegrationTestPath(p)
      ) {
        continue;
      }
      if (
        p.startsWith("src/settings/") ||
        p === GENERATED_SWIFT ||
        p === GENERATED_CSHARP ||
        GENERATOR_SCRIPTS.has(p)
      ) {
        continue;
      }
      if (BINARY_EXT.test(p)) continue;
      out.push(full);
    }
  }
  return out;
}

const SCANNED_ROOTS = ["src", "macos", "windows", "helpers", "scripts"] as const;

const sourceTexts = new Map<string, Promise<string>>();

/** Every scanned file with its text. Files are read together, and once for all the
 *  scans below: on a busy disk, one cold read after another takes many seconds. */
function readSources(roots: readonly string[]): Promise<Array<{ path: string; text: string }>> {
  return Promise.all(
    nonTestSourceFiles(roots).map(async (full) => {
      const text = sourceTexts.get(full) ?? readFile(full, "utf8");
      sourceTexts.set(full, text);
      return { path: rel(full), text: await text };
    }),
  );
}

interface ValidatorGolden {
  accepted: Array<{ value: unknown; env: string | null }>;
  refused: Array<{ value: unknown; code: string }>;
}

interface RegistryGolden {
  version: number;
  counts: {
    total: number;
    settable: number;
    hardLine: number;
    notApp: number;
    notASetting: number;
    envVars: number;
    configKeys: number;
  };
  topLevelFileKeys: string[];
  hardLineEnvVars: Array<{ env: string; rule: string; showReadOnly: boolean }>;
  policyWidening: Array<{
    configKey: string;
    widens: SettingSpec["widens"];
    widensExceptions: string[];
    emptyWidens: boolean;
    gate: SettingSpec["gate"];
    ownerValues: SettingSpec["ownerValues"];
  }>;
  gateTransitions: Array<{
    label: string;
    id: string;
    before: unknown;
    after: unknown;
    widens: boolean;
    gate: SettingSpec["gate"];
  }>;
  validators: Record<string, ValidatorGolden>;
}

const GOLDEN = JSON.parse(
  readFileSync(join(ROOT, "test/fixtures/app-settings/settings-registry.json"), "utf8"),
) as RegistryGolden;

describe("settings registry inventory", () => {
  const registry = loadSettingsRegistry();
  const registeredEnvs = new Set(
    registry.entries.map((e) => e.env).filter((v): v is string => v !== null),
  );

  it("excludes Rust integration tests under helpers/**/tests/** without hiding src/ or helpers/**/src/**", () => {
    const rustIntegrationTest =
      "helpers/desktop/crates/backend-windows/tests/windows_seal_store.rs";
    const rustSourcePaths = [
      "helpers/desktop/crates/backend-windows/src/seal_store.rs",
      "helpers/desktop/crates/bin/src/main.rs",
      "helpers/desktop/crates/backend-windows/src/tests_helper.rs",
    ];
    const tsSourcePaths = ["src/util/config-store.ts", "src/tests/hypothetical.ts"];

    expect(isRustIntegrationTestPath(rustIntegrationTest)).toBe(true);
    for (const p of [...rustSourcePaths, ...tsSourcePaths]) {
      expect(isRustIntegrationTestPath(p), p).toBe(false);
    }

    const helperRelPaths = new Set(nonTestSourceFiles(["helpers"]).map(rel));
    expect(helperRelPaths.has(rustIntegrationTest)).toBe(false);
    expect(helperRelPaths.has("helpers/desktop/crates/backend-windows/src/seal_store.rs")).toBe(
      true,
    );
    expect(helperRelPaths.has("helpers/desktop/crates/protocol/src/lib.rs")).toBe(true);

    const srcRelPaths = new Set(nonTestSourceFiles(["src"]).map(rel));
    expect(srcRelPaths.has("src/util/config-store.ts")).toBe(true);
    for (const p of srcRelPaths) {
      expect(isRustIntegrationTestPath(p), p).toBe(false);
    }
  });

  it("accounts for every BROWX_* match in src/, macos/, windows/, helpers/, and scripts/ with zero unregistered or stale names", async () => {
    const found = new Set<string>();
    for (const source of await readSources(SCANNED_ROOTS)) {
      const relPath = source.path;
      const text = source.text.replace(WILDCARD_ENV_RE, "");
      for (const m of text.matchAll(/BROWX_[A-Z0-9_]+/g)) {
        if (m[0] === "BROWX_REQUIRE_LIVE_TPM" && HELPER_RELEASE_TPM_GUARD_SCRIPTS.has(relPath)) {
          continue;
        }
        if (m[0] === "BROWX_REQUIRE_BROWSER" && RELEASE_KEYSTONE_ENV_SCRIPTS.has(relPath)) {
          continue;
        }
        found.add(m[0]);
      }
    }
    const unregistered = [...found].filter((name) => !registeredEnvs.has(name)).sort();
    const stale = [...registeredEnvs].filter((name) => !found.has(name)).sort();
    expect(unregistered).toEqual([]);
    expect(stale).toEqual([]);
  });

  it("forbids dynamic BROWX_* env name construction in scanned sources", async () => {
    // Prove the detector itself catches JS template, string concat, and Swift interpolation forms.
    const probeSamples = [
      "`BROWX_DESKTOP_${suffix}`",
      '"BROWX_DESKTOP_" + suffix',
      "'BROWX_' + suffix",
      '"BROWX_DESKTOP_\\(suffix)"',
    ];
    for (const sample of probeSamples) {
      expect(sample.match(DYNAMIC_ENV_RE), sample).not.toBeNull();
    }

    const violations: string[] = [];
    for (const source of await readSources(SCANNED_ROOTS)) {
      const text = source.text.replace(WILDCARD_ENV_RE, "");
      for (const m of text.matchAll(DYNAMIC_ENV_RE)) {
        violations.push(`${source.path}: ${m[0]}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("accounts for every process.env BROWX_* read in src/", async () => {
    const found = new Set<string>();
    for (const { text } of await readSources(["src"])) {
      for (const m of text.matchAll(
        /process\.env(?:\.(BROWX_[A-Z0-9_]+)|\[["'](BROWX_[A-Z0-9_]+)["']\])/g,
      )) {
        const name = m[1] ?? m[2];
        if (name) found.add(name);
      }
    }
    expect(found.size).toBeGreaterThan(0);
    const unregistered = [...found].filter((name) => !registeredEnvs.has(name)).sort();
    expect(unregistered).toEqual([]);
  });
});

describe("settings registry parity", () => {
  const registry = loadSettingsRegistry();
  const byConfigKey = new Map(
    registry.entries
      .filter((e): e is SettingSpec & { configKey: string } => e.configKey !== null)
      .map((e) => [e.configKey, e]),
  );
  const byEnv = new Map(
    registry.entries
      .filter((e): e is SettingSpec & { env: string } => e.env !== null)
      .map((e) => [e.env, e]),
  );

  it("covers every ConfigLayer key in config-store.ts exactly once", () => {
    const optionalResolvedKeys = [
      "actionTimeoutMs",
      "disableWebSecurity",
      "channel",
      "defaultDevice",
      "defaultViewport",
    ];
    const expected = [
      ...new Set([...Object.keys(BUILTIN_DEFAULTS), ...optionalResolvedKeys]),
    ].sort();
    expect([...byConfigKey.keys()].sort()).toEqual(expected);
  });

  it("maps every envLayer() variable in config-store.ts to its exact configKey", () => {
    const storeSource = readFileSync(join(ROOT, "src/util/config-store.ts"), "utf8");
    const envLayerBody = /export function envLayer\([\s\S]*?\n\}/.exec(storeSource)?.[0] ?? "";
    const envVars = [
      ...new Set([...envLayerBody.matchAll(/env\.(BROWX_[A-Z0-9_]+)/g)].map((m) => m[1]!)),
    ];
    expect(envVars.length).toBe(13);
    for (const envVar of envVars) {
      const spec = byEnv.get(envVar);
      expect(spec, envVar).toBeDefined();
      expect(spec?.configKey, envVar).not.toBeNull();
      expect(spec?.status, envVar).toBe("settable");
    }
    // Verify envLayer() actually produces those configKeys on valid sample inputs.
    const sample = envLayer({
      BROWX_TEST_ATTRIBUTES: "data-testid",
      BROWX_CAPABILITIES: "read",
      BROWX_CONFIRM_REQUIRED: "byob_action",
      BROWX_ALLOWED_ORIGINS: "https://example.com",
      BROWX_BLOCKED_ORIGINS: "https://ads.example.com",
      BROWX_HEADLESS: "1",
      BROWX_HIDE_OVERLAY_SELECTORS: ".banner",
      BROWX_CHANNEL: "chromium",
      BROWX_DISABLE_WEB_SECURITY: "1",
      BROWX_PLUGINS: "demo",
      BROWX_TOOL_LIST: "all",
      BROWX_TOOL_PROFILE: "core",
      BROWX_CHROMIUM_SANDBOX: "on",
    });
    expect(Object.keys(sample).sort()).toEqual(envVars.map((v) => byEnv.get(v)!.configKey!).sort());
  });

  it("matches config-ceiling.ts policy widening directions and STRICTER_WHEN_ABSENT", () => {
    const ceilingSource = readFileSync(join(ROOT, "src/util/config-ceiling.ts"), "utf8");
    const ceilingKeys =
      /export interface PolicyCeiling \{([\s\S]*?)\}/.exec(ceilingSource)?.[1] ?? "";
    const parsedKeys = [...ceilingKeys.matchAll(/^\s+([a-zA-Z0-9]+):/gm)].map((m) => m[1]!);
    expect(parsedKeys.sort()).toEqual(GOLDEN.policyWidening.map((p) => p.configKey).sort());

    for (const row of GOLDEN.policyWidening) {
      const spec = byConfigKey.get(row.configKey);
      expect(spec, row.configKey).toBeDefined();
      expect(spec?.widens).toEqual(row.widens);
      expect(spec?.widensExceptions).toEqual(row.widensExceptions);
      expect(spec?.emptyWidens).toBe(row.emptyWidens);
      expect(spec?.gate).toBe(row.gate);
      expect(spec?.ownerValues).toEqual(row.ownerValues);
    }
    expect(byConfigKey.get("confirmRequired")?.widensExceptions).toEqual([...STRICTER_WHEN_ABSENT]);
  });

  it("gate transition goldens match registry widening and gate semantics", () => {
    const byId = new Map(registry.entries.map((e) => [e.id, e]));
    expect(GOLDEN.gateTransitions.length).toBeGreaterThan(0);
    for (const row of GOLDEN.gateTransitions) {
      const spec = byId.get(row.id);
      expect(spec, row.label).toBeDefined();
      expect(doesSettingChangeWiden(spec!, row.before, row.after), `${row.label} widens`).toBe(
        row.widens,
      );
      expect(gateForSettingChange(spec!, row.before, row.after), `${row.label} gate`).toBe(
        row.gate,
      );
    }
  });

  it("matches counts, top-level file keys, and hard-line rows in the golden fixture", () => {
    expect(registry.version).toBe(GOLDEN.version);
    expect(registry.entries.length).toBe(GOLDEN.counts.total);
    expect(registry.entries.filter((e) => e.status === "settable").length).toBe(
      GOLDEN.counts.settable,
    );
    expect(registry.entries.filter((e) => e.status === "hard-line").length).toBe(
      GOLDEN.counts.hardLine,
    );
    expect(registry.entries.filter((e) => e.status === "not-app").length).toBe(
      GOLDEN.counts.notApp,
    );
    expect(registry.entries.filter((e) => e.status === "not-a-setting").length).toBe(
      GOLDEN.counts.notASetting,
    );
    expect(byEnv.size).toBe(GOLDEN.counts.envVars);
    expect(byConfigKey.size).toBe(GOLDEN.counts.configKeys);
    expect(registry.entries.map((e) => e.fileKey).filter(Boolean)).toEqual(GOLDEN.topLevelFileKeys);
    for (const hl of GOLDEN.hardLineEnvVars) {
      const spec = byEnv.get(hl.env);
      expect(spec?.status, hl.env).toBe("hard-line");
      expect(spec?.hardLine?.rule, hl.env).toBe(hl.rule);
      expect(spec?.hardLine?.showReadOnly, hl.env).toBe(hl.showReadOnly);
    }
  });

  it("validator goldens cover every validator and agree with validateSettingValue", () => {
    expect(Object.keys(GOLDEN.validators).sort()).toEqual([...SETTING_VALIDATORS].sort());
    for (const name of SETTING_VALIDATORS) {
      const suite = GOLDEN.validators[name];
      expect(suite, name).toBeDefined();
      expect(suite!.accepted.length, name).toBeGreaterThan(0);
      expect(suite!.refused.length, name).toBeGreaterThan(0);
      for (const okCase of suite!.accepted) {
        expect(validateSettingValue(name, okCase.value), `${name} accept`).toEqual({ ok: true });
        if (okCase.env !== null) {
          expect(serializeSettingForEnv(okCase.value), `${name} env`).toBe(okCase.env);
        }
      }
      for (const badCase of suite!.refused) {
        expect(validateSettingValue(name, badCase.value), `${name} refuse`).toEqual({
          ok: false,
          code: badCase.code,
        });
      }
    }
  });

  it("accepted and refused golden env values agree with the real daemon TS readers", () => {
    const envsOf = (name: SettingValidatorName) =>
      GOLDEN.validators[name]!.accepted.map((c) => c.env!);

    for (const raw of envsOf("capability-list")) {
      expect(resolveCapabilities({ BROWX_CAPABILITIES: raw }).warnings).toEqual([]);
    }
    expect(() => resolveCapabilities({ BROWX_CAPABILITIES: "read,not-a-cap" })).toThrow();

    for (const raw of envsOf("confirm-hook-list")) {
      expect(() => resolveConfirmHooks({ BROWX_CONFIRM_REQUIRED: raw })).not.toThrow();
    }
    expect(() => resolveConfirmHooks({ BROWX_CONFIRM_REQUIRED: "unknown_hook" })).toThrow();

    for (const raw of envsOf("origin-list")) {
      expect(() => resolveOriginPolicy({ BROWX_ALLOWED_ORIGINS: raw })).not.toThrow();
    }
    expect(() => resolveOriginPolicy({ BROWX_ALLOWED_ORIGINS: "example.com" })).toThrow();

    for (const raw of envsOf("navigate-extra-scheme-list")) {
      expect(() =>
        resolveNavigateExtraSchemes({ BROWX_NAVIGATE_EXTRA_SCHEMES: raw }),
      ).not.toThrow();
    }
    expect(() =>
      resolveNavigateExtraSchemes({ BROWX_NAVIGATE_EXTRA_SCHEMES: "javascript" }),
    ).toThrow();

    for (const raw of envsOf("chromium-sandbox")) {
      expect(parseChromiumSandbox(raw)).toBe(raw);
    }
    expect(() => parseChromiumSandbox("strict")).toThrow();

    for (const raw of envsOf("engine-kind")) {
      expect(validateEngine(raw)).toBe(raw);
    }
    expect(() => validateEngine("opera")).toThrow();

    for (const raw of envsOf("firefox-channel")) {
      expect(firefoxChannelFromEnv({ BROWX_FIREFOX_CHANNEL: raw })).toBe(raw);
    }
    expect(() => firefoxChannelFromEnv({ BROWX_FIREFOX_CHANNEL: "firefox" })).toThrow();

    for (const raw of envsOf("tool-list-mode")) expect(parseToolList(raw)).toBe(raw);
    expect(() => parseToolList("minimal")).toThrow();

    for (const raw of envsOf("npm-package-name-list")) {
      for (const name of raw.split(",").filter(Boolean)) {
        expect(isValidNpmPackageName(name), name).toBe(true);
      }
    }
    expect(isValidNpmPackageName("../../downloads/helper")).toBe(false);
    expect(isValidNpmPackageName("file:../local")).toBe(false);

    for (const raw of envsOf("tool-profile")) expect(parseToolProfile(raw)).toBe(raw);
    expect(() => parseToolProfile("tiny")).toThrow();

    for (const raw of envsOf("non-negative-int")) {
      expect(resolveRetentionDays({ BROWX_DIAGNOSTICS_RETENTION_DAYS: raw })).toBe(Number(raw));
      expect(
        wholeNumberFrom({ BROWX_DESKTOP_HUMAN_IDLE_MS: raw }, "BROWX_DESKTOP_HUMAN_IDLE_MS", 1500),
      ).toBe(Number(raw));
      expect(deviceLimitsFrom({ BROWX_IOS_DEVICE_MAX_INSTALLS: raw }).install).toBe(Number(raw));
      expect(androidDeviceLimitsFrom({ BROWX_ANDROID_DEVICE_MAX_INSTALLS: raw }).install).toBe(
        Number(raw),
      );
    }
    expect(() =>
      wholeNumberFrom({ BROWX_DESKTOP_HUMAN_IDLE_MS: "-1" }, "BROWX_DESKTOP_HUMAN_IDLE_MS", 1500),
    ).toThrow();

    for (const raw of envsOf("positive-int")) {
      expect(
        mebibytesFrom({ BROWX_HEAP_SNAPSHOT_MAX_MB: raw }, "BROWX_HEAP_SNAPSHOT_MAX_MB", 7),
      ).toBe(Number(raw));
    }
    expect(
      mebibytesFrom({ BROWX_HEAP_SNAPSHOT_MAX_MB: "0" }, "BROWX_HEAP_SNAPSHOT_MAX_MB", 7),
    ).toBe(7);
    expect(
      mebibytesFrom({ BROWX_HEAP_SNAPSHOT_MAX_MB: "-5" }, "BROWX_HEAP_SNAPSHOT_MAX_MB", 7),
    ).toBe(7);

    for (const raw of envsOf("bool-01")) {
      expect(quitOnCloseFrom({ BROWX_DESKTOP_QUIT_ON_CLOSE: raw })).toBe(raw === "1");
    }
    expect(() => quitOnCloseFrom({ BROWX_DESKTOP_QUIT_ON_CLOSE: "true" })).toThrow();

    for (const raw of envsOf("macos-bundle-id-list")) {
      expect(() => desktopAppsFrom({ BROWX_DESKTOP_APPS: raw }, "macos")).not.toThrow();
      expect(() => desktopPermabanFrom({ BROWX_DESKTOP_PERMABAN: raw }, "macos")).not.toThrow();
    }
    expect(() => desktopAppsFrom({ BROWX_DESKTOP_APPS: "not-a-bundle" }, "macos")).toThrow();
    expect(() =>
      desktopPermabanFrom({ BROWX_DESKTOP_PERMABAN: "not-a-bundle" }, "macos"),
    ).toThrow();

    for (const raw of envsOf("ios-target")) {
      expect(iosTargetFrom({ BROWX_IOS_TARGET: raw })).toBe(raw);
    }
    expect(() => iosTargetFrom({ BROWX_IOS_TARGET: "phone" })).toThrow();

    for (const raw of envsOf("android-package-name")) {
      expect(parseAndroidCdpMode({ BROWX_ANDROID_WEBVIEW_APP: raw })).toEqual({
        kind: "webview",
        appId: raw,
      });
    }
    expect(() => parseAndroidCdpMode({ BROWX_ANDROID_WEBVIEW_APP: "com.example.*" })).toThrow();

    for (const raw of envsOf("absolute-url")) {
      expect(parseAndroidTargetSelector({ BROWX_ANDROID_TARGET_URL: raw }).targetUrl).toBe(raw);
    }
    expect(() =>
      parseAndroidTargetSelector({ BROWX_ANDROID_TARGET_URL: "/relative/path" }),
    ).toThrow();

    for (const raw of envsOf("loopback-url")) {
      expect(() => assertByobAttach({ attachCdp: raw })).not.toThrow();
    }
    expect(() => assertByobAttach({ attachCdp: "http://192.168.1.5:9222" })).toThrow();

    for (const raw of envsOf("secret-name-list")) {
      expect(() => parseNativeSecretNames(raw)).not.toThrow();
    }
    expect(() => parseNativeSecretNames("app_password")).toThrow();

    for (const raw of envsOf("credentials-provider")) {
      const resolved = resolveCredentialsProvider({ BROWX_CREDENTIALS_PROVIDER: raw });
      expect(resolved.config.provider).toBe(raw);
      expect(resolved.config.warnings).toEqual([]);
    }
    expect(
      resolveCredentialsProvider({ BROWX_CREDENTIALS_PROVIDER: "vault" }).config.warnings.length,
    ).toBeGreaterThan(0);

    for (const raw of envsOf("captcha-provider")) {
      expect(
        resolveCaptchaProvider({
          BROWX_CAPTCHA_PROVIDER: raw,
          BROWX_CAPTCHA_API_KEY: "test-key",
        }).ok,
      ).toBe(true);
    }
    expect(
      resolveCaptchaProvider({
        BROWX_CAPTCHA_PROVIDER: "anticaptcha",
        BROWX_CAPTCHA_API_KEY: "test-key",
      }).ok,
    ).toBe(false);

    for (const raw of envsOf("https-or-loopback-url")) {
      expect(
        resolveCaptchaProvider({
          BROWX_CAPTCHA_PROVIDER: "2captcha",
          BROWX_CAPTCHA_API_KEY: "test-key",
          BROWX_CAPTCHA_API_BASE: raw,
        }).ok,
      ).toBe(true);
    }
    expect(
      resolveCaptchaProvider({
        BROWX_CAPTCHA_PROVIDER: "2captcha",
        BROWX_CAPTCHA_API_KEY: "test-key",
        BROWX_CAPTCHA_API_BASE: "http://api.capmonster.cloud",
      }).ok,
    ).toBe(false);

    expect(
      operatorExtensionsDir("/tmp/browx-ws-other", "extensions_install", {
        BROWX_EXTENSIONS_DIR: "/Users/alice/extensions",
      }),
    ).toBe("/Users/alice/extensions");
    expect(() =>
      operatorExtensionsDir("/tmp/browx-ws-other", "extensions_install", {
        BROWX_EXTENSIONS_DIR: "relative/dir",
      }),
    ).toThrow();
  });
});

describe("settings self-service isolation", () => {
  const registry = loadSettingsRegistry();

  it("only workspace.ts names daemon-settings.json and daemon-effective.json (solely to protect them)", () => {
    const allSrc = walkFiles(join(ROOT, "src")).filter((f) => !f.endsWith(".test.ts"));
    const namingEffective = allSrc
      .filter((f) => /daemon-effective\.json/.test(readFileSync(f, "utf8")))
      .map(rel);
    const namingSettings = allSrc
      .filter((f) => /daemon-settings\.json/.test(readFileSync(f, "utf8")))
      .map(rel);
    expect(namingEffective).toEqual(["src/util/workspace.ts"]);
    expect(namingSettings).toEqual(["src/util/workspace.ts"]);

    // Confirm workspace.ts lists both files strictly inside PROTECTED_FILES and never reads/writes them.
    const wsSource = readFileSync(join(ROOT, "src/util/workspace.ts"), "utf8");
    const protectedBlock = /const PROTECTED_FILES = \[([\s\S]*?)\];/.exec(wsSource)?.[1] ?? "";
    expect(protectedBlock).toContain('"daemon-settings.json"');
    expect(protectedBlock).toContain('"daemon-effective.json"');
    const outsideProtected = wsSource.replace(protectedBlock, "");
    expect(outsideProtected).not.toMatch(/daemon-effective\.json/);
    expect(outsideProtected).not.toMatch(/daemon-settings\.json/);
  });

  it("enforces secret/secret-adjacent export=false and hard-line showReadOnly invariants for S6", () => {
    const secretOrAdjacent = registry.entries.filter(
      (e) => e.kind.includes("secret") || e.kind.includes("secret-adjacent"),
    );
    expect(secretOrAdjacent.length).toBeGreaterThan(0);
    for (const entry of secretOrAdjacent) {
      expect(entry.export, `${entry.id} must never be exportable`).toBe(false);
    }

    const hardLines = registry.entries.filter((e) => e.status === "hard-line");
    expect(hardLines.length).toBe(GOLDEN.counts.hardLine);
    for (const entry of hardLines) {
      expect(entry.hardLine, entry.id).not.toBeNull();
      expect(typeof entry.hardLine?.showReadOnly, entry.id).toBe("boolean");
      expect((entry.hardLine?.reason ?? "").length, entry.id).toBeGreaterThan(0);
      if (entry.hardLine?.rule === "H1" && entry.kind.includes("secret")) {
        expect(entry.hardLine.showReadOnly, `${entry.id} H1 token must never show`).toBe(false);
      }
      if (entry.hardLine?.showReadOnly) {
        expect(entry.title.length, `${entry.id} title`).toBeGreaterThan(0);
      }
    }

    for (const entry of registry.entries.filter((e) => e.status === "settable")) {
      expect(entry.title.length, `${entry.id} title`).toBeGreaterThan(0);
    }

    // Default-deny naming guard: every env name matching TOKEN/KEY/SECRET/SEED/PASS/AUTH
    // must carry `secret` or `secret-adjacent`, except explicitly allowlisted boolean policy toggles.
    const sensitiveNameRe = /TOKEN|KEY|SECRET|SEED|PASS|AUTH/i;
    const nonSecretBooleanPolicyAllowlist = new Set(["BROWX_NATIVE_SECRET_REQUIRE_MASKED_INPUT"]);
    const sensitiveNameMatches = registry.entries.filter(
      (e) => e.env !== null && sensitiveNameRe.test(e.env),
    );
    expect(sensitiveNameMatches.length).toBeGreaterThan(0);
    for (const entry of sensitiveNameMatches) {
      if (nonSecretBooleanPolicyAllowlist.has(entry.env!)) {
        expect(entry.type, `${entry.env} allowlisted policy flag must be bool`).toBe("bool");
        expect(entry.kind, `${entry.env} allowlisted policy flag must be narrowing`).toContain(
          "narrowing",
        );
        continue;
      }
      const tagged = entry.kind.includes("secret") || entry.kind.includes("secret-adjacent");
      expect(
        tagged,
        `${entry.id} (${entry.env}) matches sensitive env pattern and must be tagged secret or secret-adjacent`,
      ).toBe(true);
    }
  });

  it("wires S6 effective record and Advanced pane Swift files in build-app.sh, main.swift, and status-model-check.swift", () => {
    const buildApp = readFileSync(join(ROOT, "scripts/macos/build-app.sh"), "utf8");
    const required =
      /for f in ([^;]*); do\n\s+\[ -f "\$MACOS_DIR\/\$f" \]/.exec(buildApp)?.[1] ?? "";
    const sources = /LAUNCHER_SOURCES=\(\n([\s\S]*?)\n\)/.exec(buildApp)?.[1] ?? "";
    for (const file of [
      "status-effective-record-model.swift",
      "status-effective-record-io.swift",
      "status-advanced-model.swift",
    ]) {
      expect(required.split(/\s+/), `build-app.sh precondition ${file}`).toContain(
        `launcher/${file}`,
      );
      expect(sources, `build-app.sh LAUNCHER_SOURCES ${file}`).toContain(`launcher/${file}`);
    }

    const mainSwift = readFileSync(join(ROOT, "macos/launcher/main.swift"), "utf8");
    expect(mainSwift).toContain("buildDaemonEffectiveRecord(");
    expect(mainSwift).toContain("writeDaemonEffectiveRecord(");

    const checkSwift = readFileSync(join(ROOT, "macos/launcher/status-model-check.swift"), "utf8");
    const command = /\/\/ Run on macOS:\n([\s\S]*?)\n\nimport/.exec(checkSwift)?.[1] ?? "";
    for (const file of [
      "status-effective-record-model.swift",
      "status-effective-record-io.swift",
      "status-advanced-model.swift",
      "status-effective-advanced-check.swift",
    ]) {
      expect(command, `status-model-check.swift header ${file}`).toContain(
        `macos/launcher/${file}`,
      );
    }
    expect(checkSwift).toMatch(/\n\s+checkEffectiveRecordAndAdvancedPane\(\)\n/);
  });

  it("no settable entry has a configKey outside envLayer() plus the three operational store keys", () => {
    const allowedStoreOnly = new Set(["actionTimeoutMs", "defaultDevice", "defaultViewport"]);
    for (const entry of registry.entries) {
      if (entry.status !== "settable" || entry.configKey === null) continue;
      if (entry.env === null) {
        expect(allowedStoreOnly.has(entry.configKey), entry.id).toBe(true);
      }
    }
  });

  it("no runtime module outside src/settings/ imports src/settings/ and no tool names a registry id", () => {
    const allSrc = walkFiles(join(ROOT, "src")).filter(
      (f) => !f.endsWith(".test.ts") && !rel(f).startsWith("src/settings/"),
    );
    const importers = allSrc
      .filter((f) =>
        /from\s+["'][./]*(?:\.\.\/)*settings\/[^"']+["']/.test(readFileSync(f, "utf8")),
      )
      .map(rel);
    expect(importers).toEqual([]);

    const settableIds = registry.entries.filter((e) => e.status === "settable").map((e) => e.id);
    const toolFiles = walkFiles(join(ROOT, "src/tools")).filter((f) => !f.endsWith(".test.ts"));
    for (const file of toolFiles) {
      const text = readFileSync(file, "utf8");
      for (const id of settableIds) {
        expect(text.includes(`"${id}"`) || text.includes(`'${id}'`), `${rel(file)}: ${id}`).toBe(
          false,
        );
      }
    }
  });
});
