// Drift guard and end-to-end golden suite for RFC 0023 Slice S3:
// - version 2 `"settings"` object parser, `onInvalid` rules (`fail-closed`,
//   `ignore`, `strictest`), hard-line / top-level / store-only refusals,
//   duplicate key detection, and version 1 compatibility,
// - registry-driven launcher handoff and whole-file fail-closed widening
//   clearing verified through the real TS daemon readers,
// - build-app.sh and status-model-check.swift wiring for the Swift validator
//   and S3 self-check modules.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import "../../src/tools/tool-metadata.js";

import { loadSettingsRegistry, type SettingSpec } from "../../src/settings/settings-registry.js";
import {
  serializeSettingForEnv,
  validateSettingValue,
} from "../../src/settings/settings-validators.js";
import {
  DEFAULT_CAPABILITIES,
  resolveCapabilities,
  resolveConfirmHooks,
  type Capability,
} from "../../src/util/capabilities.js";
import { envLayer } from "../../src/util/config-store.js";
import { parseChromiumSandbox } from "../../src/util/chromium-sandbox.js";
import { resolveRetentionDays } from "../../src/util/diagnostics.js";
import { parseToolList } from "../../src/util/tool-list.js";
import { parseToolProfile } from "../../src/util/tool-profile.js";
import { resolveCredentialsProvider } from "../../src/util/credentials-providers.js";
import { resolveNavigateExtraSchemes } from "../../src/policy/navigation-scheme.js";
import { resolveOriginPolicy } from "../../src/policy/origin.js";
import { validateEngine } from "../../src/engine/select.js";
import { firefoxChannelFromEnv } from "../../src/engine/adapters/playwright-firefox.js";
import {
  axEnhancedAppsFrom,
  axTreeAppsFrom,
  desktopAppsFrom,
  desktopAppsSourceFrom,
  desktopPermabanFrom,
  desktopTargetFrom,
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

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const GOLDEN_PATH = join(ROOT, "test", "fixtures", "app-settings", "settings-v2-handoff.json");

interface DiagnosticExpectation {
  id: string;
  code: string;
  action: "ignored" | "strictest";
}

interface S3ParserCase {
  name: string;
  text: string;
  accepted: boolean;
  expectedVersion?: number;
  expectedSettings?: Record<string, unknown>;
  expectedDiagnostics?: DiagnosticExpectation[];
  error?: string;
  detail?: string;
}

interface S3HandoffCase {
  name: string;
  fileText: string | null;
  keychain: {
    state: "present" | "missing" | "locked" | "unreadable";
    generation?: number;
    lastGoodPermaban?: string[];
    reason?: string;
  };
  inheritedEnv: Record<string, string>;
  expectedOutcome: string;
  expectedSeal?: string;
  expectedEnv: Record<string, string>;
  expectedLogLines: string[];
}

interface S3GoldenDoc {
  version: number;
  testKeyBase64: string;
  parserCases: S3ParserCase[];
  handoffCases: S3HandoffCase[];
}

const GOLDEN = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as S3GoldenDoc;
const REGISTRY = loadSettingsRegistry();
const SPEC_BY_ID = new Map<string, SettingSpec>(REGISTRY.entries.map((e) => [e.id, e]));

/** Verify every present BROWX_* variable in `env` parses cleanly in its real TS daemon reader. */
function assertEnvAcceptedByDaemonReaders(env: NodeJS.ProcessEnv, label: string): void {
  const caps = resolveCapabilities(env);
  expect(caps.warnings, label).toEqual([]);
  expect(() => envLayer(env), label).not.toThrow();

  if (env.BROWX_CONFIRM_REQUIRED) {
    expect(() => resolveConfirmHooks(env), label).not.toThrow();
  }
  if (env.BROWX_ALLOWED_ORIGINS || env.BROWX_BLOCKED_ORIGINS) {
    expect(() => resolveOriginPolicy(env), label).not.toThrow();
  }
  if (env.BROWX_NAVIGATE_EXTRA_SCHEMES) {
    expect(() => resolveNavigateExtraSchemes(env), label).not.toThrow();
  }
  if (env.BROWX_CHROMIUM_SANDBOX) {
    expect(parseChromiumSandbox(env.BROWX_CHROMIUM_SANDBOX), label).toBe(
      env.BROWX_CHROMIUM_SANDBOX,
    );
  }
  if (env.BROWX_ENGINE) {
    expect(validateEngine(env.BROWX_ENGINE), label).toBe(env.BROWX_ENGINE);
  }
  if (env.BROWX_FIREFOX_CHANNEL) {
    expect(firefoxChannelFromEnv(env), label).toBe(env.BROWX_FIREFOX_CHANNEL);
  }
  if (env.BROWX_TOOL_LIST) {
    expect(parseToolList(env.BROWX_TOOL_LIST), label).toBe(env.BROWX_TOOL_LIST);
  }
  if (env.BROWX_TOOL_PROFILE) {
    expect(parseToolProfile(env.BROWX_TOOL_PROFILE), label).toBe(env.BROWX_TOOL_PROFILE);
  }
  if (env.BROWX_DIAGNOSTICS_RETENTION_DAYS) {
    expect(resolveRetentionDays(env), label).toBe(Number(env.BROWX_DIAGNOSTICS_RETENTION_DAYS));
  }
  if (env.BROWX_EXTENSIONS_DIR) {
    expect(operatorExtensionsDir("/tmp/browx-s3-other", "extensions_install", env), label).toBe(
      env.BROWX_EXTENSIONS_DIR,
    );
  }
  if (env.BROWX_ATTACH_CDP) {
    expect(() => assertByobAttach({ attachCdp: env.BROWX_ATTACH_CDP }), label).not.toThrow();
  }

  const apps = desktopAppsFrom(env, "macos");
  const permaban = desktopPermabanFrom(env, "macos");
  const fileAllows = desktopAppsSourceFrom(env, "macos", apps);
  expect(fileAllows.length, label).toBeLessThanOrEqual(apps.length);
  if (env.BROWX_DESKTOP_APP) {
    expect(() => desktopTargetFrom(env, "macos", apps, { permaban }), label).not.toThrow();
  }
  const axTree = axTreeAppsFrom(env, "macos", apps);
  const axEnhanced = axEnhancedAppsFrom(env, "macos", apps, axTree);
  expect(axEnhanced.length, label).toBeLessThanOrEqual(axTree.length);

  if (env.BROWX_DESKTOP_QUIT_ON_CLOSE) {
    expect(() => quitOnCloseFrom(env), label).not.toThrow();
  }
  if (env.BROWX_DESKTOP_HUMAN_IDLE_MS) {
    expect(wholeNumberFrom(env, "BROWX_DESKTOP_HUMAN_IDLE_MS", 1500), label).toBe(
      Number(env.BROWX_DESKTOP_HUMAN_IDLE_MS),
    );
  }
  if (env.BROWX_IOS_TARGET) {
    expect(iosTargetFrom(env), label).toBe(env.BROWX_IOS_TARGET);
  }
  expect(() => deviceLimitsFrom(env), label).not.toThrow();
  expect(() => androidDeviceLimitsFrom(env), label).not.toThrow();
  if (env.BROWX_ANDROID_WEBVIEW_APP) {
    expect(parseAndroidCdpMode(env), label).toEqual({
      kind: "webview",
      appId: env.BROWX_ANDROID_WEBVIEW_APP,
    });
  }
  if (env.BROWX_ANDROID_TARGET_URL) {
    expect(parseAndroidTargetSelector(env).targetUrl, label).toBe(env.BROWX_ANDROID_TARGET_URL);
  }
  if (env.BROWX_NATIVE_SECRET_NAMES) {
    expect(() => parseNativeSecretNames(env.BROWX_NATIVE_SECRET_NAMES), label).not.toThrow();
  }
  if (env.BROWX_CREDENTIALS_PROVIDER) {
    const resolved = resolveCredentialsProvider(env);
    expect(resolved.config.provider, label).toBe(env.BROWX_CREDENTIALS_PROVIDER);
    expect(resolved.config.warnings, label).toEqual([]);
  }
  if (env.BROWX_CAPTCHA_PROVIDER || env.BROWX_CAPTCHA_API_BASE) {
    expect(
      resolveCaptchaProvider({
        ...env,
        BROWX_CAPTCHA_PROVIDER: env.BROWX_CAPTCHA_PROVIDER ?? "2captcha",
        BROWX_CAPTCHA_API_KEY: "test-key",
      }).ok,
      label,
    ).toBe(true);
  }
}

describe("settings-v2-handoff.json parser goldens (RFC 0023 S3)", () => {
  const accepted = GOLDEN.parserCases.filter((c) => c.accepted);
  const refused = GOLDEN.parserCases.filter((c) => !c.accepted);

  it("covers v1 compatibility, all onInvalid modes, hard-line, top-level smuggling, store-only, and duplicates", () => {
    expect(GOLDEN.version).toBe(2);
    expect(accepted.length).toBeGreaterThanOrEqual(5);
    expect(refused.length).toBeGreaterThanOrEqual(20);
    const errorCodes = new Set(refused.map((c) => c.error));
    for (const required of [
      "unknown-key",
      "wrong-type",
      "invalid-json",
      "hard-line-key",
      "top-level-key-in-settings",
      "store-only-key",
      "invalid-setting-value",
      "ax-enhanced-app-not-listed",
    ]) {
      expect(errorCodes.has(required), required).toBe(true);
    }
    expect(accepted.some((c) => c.expectedDiagnostics?.some((d) => d.action === "ignored"))).toBe(
      true,
    );
    expect(accepted.some((c) => c.expectedDiagnostics?.some((d) => d.action === "strictest"))).toBe(
      true,
    );
  });

  it.each(accepted.map((c) => [c.name, c] as const))(
    "accepted parser case agrees with TS registry validators and daemon readers: %s",
    (_name, c) => {
      const parsedJson = JSON.parse(c.text) as {
        version: number;
        capabilities?: string[];
        desktopApps?: string[];
        desktopAlwaysAllow?: Array<{ id: string }>;
        desktopPermaban?: Array<{ id: string }>;
        desktopApp?: string;
        axTreeApps?: string[];
        settings?: Record<string, unknown>;
      };
      expect(parsedJson.version).toBe(c.expectedVersion);

      const env: NodeJS.ProcessEnv = {};
      if (parsedJson.capabilities) env.BROWX_CAPABILITIES = parsedJson.capabilities.join(",");
      if (parsedJson.desktopApps) env.BROWX_DESKTOP_APPS = parsedJson.desktopApps.join(",");
      if (parsedJson.desktopAlwaysAllow) {
        env.BROWX_DESKTOP_APPS = parsedJson.desktopAlwaysAllow.map((e) => e.id).join(",");
      }
      if (parsedJson.desktopPermaban) {
        env.BROWX_DESKTOP_PERMABAN = parsedJson.desktopPermaban.map((e) => e.id).join(",");
      }
      if (parsedJson.desktopApp) env.BROWX_DESKTOP_APP = parsedJson.desktopApp;
      if (parsedJson.axTreeApps) env.BROWX_DESKTOP_AX_TREE_APPS = parsedJson.axTreeApps.join(",");

      for (const [id, val] of Object.entries(c.expectedSettings ?? {})) {
        const spec = SPEC_BY_ID.get(id);
        expect(spec, id).toBeDefined();
        expect(spec!.status, id).toBe("settable");
        expect(spec!.fileKey, id).toBeNull();
        expect(spec!.env, id).not.toBeNull();
        expect(validateSettingValue(spec!.validator!, val), id).toEqual({ ok: true });
        const serialized = serializeSettingForEnv(val);
        if (serialized.length > 0) env[spec!.env!] = serialized;
      }

      for (const diag of c.expectedDiagnostics ?? []) {
        const spec = SPEC_BY_ID.get(diag.id);
        expect(spec, diag.id).toBeDefined();
        expect(spec!.onInvalid, diag.id).toBe(diag.action === "ignored" ? "ignore" : "strictest");
        const rawVal = parsedJson.settings?.[diag.id];
        expect(validateSettingValue(spec!.validator!, rawVal), diag.id).toEqual({
          ok: false,
          code: diag.code,
        });
        if (diag.action === "strictest") {
          expect(c.expectedSettings?.[diag.id], diag.id).toBe(true);
        } else {
          expect(c.expectedSettings?.[diag.id], diag.id).toBeUndefined();
        }
      }

      assertEnvAcceptedByDaemonReaders(env, c.name);
    },
  );

  it.each(refused.map((c) => [c.name, c] as const))(
    "refused parser case agrees with TS registry metadata and validators: %s",
    (_name, c) => {
      if (c.error === "hard-line-key") {
        const spec = SPEC_BY_ID.get(c.detail!);
        expect(spec?.status, c.name).toBe("hard-line");
        return;
      }
      if (c.error === "top-level-key-in-settings") {
        const spec = SPEC_BY_ID.get(c.detail!);
        expect(spec?.fileKey, c.name).not.toBeNull();
        return;
      }
      if (c.error === "store-only-key") {
        const spec = SPEC_BY_ID.get(c.detail!);
        expect(spec?.status, c.name).toBe("settable");
        expect(spec?.env, c.name).toBeNull();
        return;
      }
      if (c.error === "invalid-setting-value") {
        const [id, code] = c.detail!.split(":");
        const spec = SPEC_BY_ID.get(id!);
        expect(spec?.onInvalid, c.name).toBe("fail-closed");
        const parsed = JSON.parse(c.text) as { settings: Record<string, unknown> };
        expect(validateSettingValue(spec!.validator!, parsed.settings[id!]), c.name).toEqual({
          ok: false,
          code,
        });
        return;
      }
      if (c.error === "unknown-key" && c.detail && c.detail !== "settings") {
        const spec = SPEC_BY_ID.get(c.detail);
        expect(
          spec === undefined || spec.status === "not-app" || spec.status === "not-a-setting",
        ).toBe(true);
      }
    },
  );
});

describe("settings-v2-handoff.json handoff goldens (RFC 0023 S3)", () => {
  it("covers registry handoff, empty clearing, onInvalid ignore/strictest, fail-closed widening clearing, stricter inherited capabilities, seal coupling, and v1 compat", () => {
    expect(GOLDEN.handoffCases.length).toBeGreaterThanOrEqual(12);
    expect(
      GOLDEN.handoffCases.some(
        (c) =>
          c.expectedOutcome.startsWith("failClosed:") &&
          c.expectedEnv.BROWX_CAPABILITIES !== undefined &&
          c.expectedEnv.BROWX_CAPABILITIES !== DEFAULT_CAPABILITIES.join(","),
      ),
    ).toBe(true);
  });

  it.each(GOLDEN.handoffCases.map((c) => [c.name, c] as const))(
    "handed-off env parses cleanly in daemon TS readers and logs redact values: %s",
    (_name, c) => {
      assertEnvAcceptedByDaemonReaders(c.expectedEnv, c.name);
      for (const line of c.expectedLogLines) {
        expect(line).not.toContain("secret-bad-engine");
        expect(line).not.toContain("off-please");
        expect(line).not.toContain("10.0.0.99");
        expect(line).not.toMatch(/[\u2013\u2014]/);
      }
      if (c.expectedOutcome.startsWith("failClosed:")) {
        // Every non-stricter widening env var MUST be absent after whole-file fail-closed;
        // any widening env var preserved MUST be proven equal-or-stricter than default.
        for (const spec of REGISTRY.entries) {
          if (!spec.env || !spec.kind.includes("widening")) continue;
          if (spec.env === "BROWX_CAPABILITIES" || spec.env === "BROWX_DESKTOP_PERMABAN") continue;
          const kept = c.expectedEnv[spec.env];
          if (kept === undefined) continue;
          const isAllowedStricter =
            spec.emptyWidens ||
            spec.widens === "remove" ||
            (spec.widens === "up" &&
              typeof spec.default === "number" &&
              /^\d+$/.test(kept) &&
              Number(kept) <= spec.default) ||
            (spec.widens === "down" &&
              typeof spec.default === "number" &&
              /^\d+$/.test(kept) &&
              Number(kept) >= spec.default) ||
            (typeof spec.widens === "object" &&
              typeof spec.default === "string" &&
              spec.widens.order.indexOf(kept) >= 0 &&
              spec.widens.order.indexOf(kept) <= spec.widens.order.indexOf(spec.default));
          expect(isAllowedStricter, `${c.name}: ${spec.env}=${kept} must be <= default`).toBe(true);
        }
        const expectedCapsRaw = c.expectedEnv.BROWX_CAPABILITIES;
        expect(expectedCapsRaw, c.name).toBeDefined();
        const expectedCaps = expectedCapsRaw!
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        expect(expectedCaps.length, c.name).toBeGreaterThan(0);
        const defaultCaps = new Set<string>(DEFAULT_CAPABILITIES);
        for (const cap of expectedCaps) {
          expect(defaultCaps.has(cap as Capability), `${c.name}: ${cap} must be in defaults`).toBe(
            true,
          );
        }
        const inheritedCapsRaw = c.inheritedEnv.BROWX_CAPABILITIES;
        const inheritedCaps = inheritedCapsRaw
          ? [
              ...new Set(
                inheritedCapsRaw
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean),
              ),
            ]
          : [];
        const inheritedIsEqualOrStricter =
          inheritedCaps.length > 0 &&
          validateSettingValue("capability-list", inheritedCaps).ok &&
          inheritedCaps.every((cap) => defaultCaps.has(cap));
        expect(expectedCapsRaw, c.name).toBe(
          inheritedIsEqualOrStricter ? inheritedCaps.join(",") : DEFAULT_CAPABILITIES.join(","),
        );
        expect(c.expectedEnv.BROWX_DESKTOP_APPS_SOURCE, c.name).toBeUndefined();
      }
    },
  );
});

describe("macOS build and self-check wiring for RFC 0023 S3 modules", () => {
  const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

  it("build-app.sh checks and compiles status-settings-validator-model.swift", () => {
    const script = read("scripts/macos/build-app.sh");
    const required = /for f in ([^;]*); do\n\s+\[ -f "\$MACOS_DIR\/\$f" \]/.exec(script)?.[1] ?? "";
    const reqList = required.split(/\s+/);
    const sources = /LAUNCHER_SOURCES=\(\n([\s\S]*?)\n\)/.exec(script)?.[1] ?? "";
    expect(reqList).toContain("launcher/status-settings-validator-model.swift");
    expect(sources).toContain('"$MACOS_DIR/launcher/status-settings-validator-model.swift"');
  });

  it("status-model-check.swift compiles the validator and S3 check and invokes checkSettingsV2AndHandoff()", () => {
    const header = read("macos/launcher/status-model-check.swift");
    const command = /\/\/ Run on macOS:\n([\s\S]*?)\n\nimport/.exec(header)?.[1] ?? "";
    expect(command).toContain("macos/launcher/status-settings-validator-model.swift");
    expect(command).toContain("macos/launcher/status-settings-v2-check.swift");
    expect(header).toMatch(/\n\s+checkSettingsV2AndHandoff\(\)\n/);
  });
});
