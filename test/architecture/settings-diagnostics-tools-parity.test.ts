// Architecture parity guard for RFC 0023 operational panes after S7
// (Diagnostics and Tools panes: S9 Tools and S11 Diagnostics):
// pins build-app.sh wiring, zero *-check.swift files in production build,
// status-model-check.swift invocation, pure model isolation, and security guards.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

describe("RFC 0023 Diagnostics and Tools panes parity and build wiring", () => {
  it("includes Diagnostics and Tools model source in build-app.sh and excludes every *-check.swift file", () => {
    const buildScript = read("scripts/macos/build-app.sh");
    expect(buildScript).toContain("launcher/status-diagnostics-tools-model.swift");
    expect(buildScript).toContain('"$MACOS_DIR/launcher/status-diagnostics-tools-model.swift"');
    expect(buildScript).not.toMatch(/-check\.swift/);
  });

  it("wires status-diagnostics-tools-check.swift and checkDiagnosticsAndToolsPanes() into status-model-check.swift", () => {
    const runner = read("macos/launcher/status-model-check.swift");
    expect(runner).toContain("macos/launcher/status-diagnostics-tools-model.swift");
    expect(runner).toContain("macos/launcher/status-diagnostics-tools-check.swift");
    expect(runner).toMatch(/\n\s+checkDiagnosticsAndToolsPanes\(\)\n/);
  });

  it("keeps Diagnostics and Tools pure model AppKit-free and wired to S4 gate, validator, and seal guards", () => {
    const model = read("macos/launcher/status-diagnostics-tools-model.swift");
    const s7Model = read("macos/launcher/status-approvals-sites-model.swift");
    const companionModel = read("macos/launcher/status-companion-model.swift");

    expect(model).not.toMatch(/\bimport\s+AppKit\b/);
    expect(model).toContain("func buildDiagnosticsPane(");
    expect(model).toContain("func buildToolsPane(");
    expect(model).toContain("func prepareDiagnosticsToolsWrite(");
    expect(model).toContain("evaluateSettingsBytesGate(");
    expect(model).toContain("validateSettingValue(");
    expect(model).toContain("sanitizeDesktopAllowsForSealedWrite(");
    expect(model).toContain("settingRequiresVerifiedSeal(");
    expect(model).toContain("settingsPaneChangeDigest(");
    expect(model).toContain("unusualInheritedEnv");

    expect(s7Model).toContain("settingSpecsForPane(.diagnostics)");
    expect(s7Model).toContain("settingSpecsForPane(.tools)");

    expect(companionModel).toContain("case diagnostics");
    expect(companionModel).toContain("case tools");

    const validatorModel = read("macos/launcher/status-settings-validator-model.swift");
    const s7Io = read("macos/launcher/status-approvals-sites-io.swift");
    const statusBar = read("macos/launcher/status-bar.swift");
    expect(validatorModel).toContain("func isValidNpmPackageName(");
    expect(validatorModel).toContain('case "npm-package-name-list":');
    expect(s7Io).toContain("func resolveSafeDaemonLogRevealTarget(");
    expect(statusBar).toContain("resolveSafeDaemonLogRevealTarget()");
  });
});
