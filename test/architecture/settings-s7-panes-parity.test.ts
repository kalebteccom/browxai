// Architecture parity guard for RFC 0023 Slice S7 (Approvals and Sites panes):
// pins build-app.sh wiring, zero *-check.swift files in production build,
// status-model-check.swift invocation, pure model isolation, and security guards.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

describe("RFC 0023 S7 Approvals and Sites panes parity and build wiring", () => {
  it("includes S7 model and IO sources in build-app.sh and excludes every *-check.swift file", () => {
    const buildScript = read("scripts/macos/build-app.sh");
    expect(buildScript).toContain("launcher/status-approvals-sites-model.swift");
    expect(buildScript).toContain("launcher/status-approvals-sites-io.swift");
    expect(buildScript).toContain('"$MACOS_DIR/launcher/status-approvals-sites-model.swift"');
    expect(buildScript).toContain('"$MACOS_DIR/launcher/status-approvals-sites-io.swift"');
    expect(buildScript).not.toMatch(/-check\.swift/);
  });

  it("wires status-approvals-sites-check.swift and checkApprovalsAndSitesPanes() into status-model-check.swift", () => {
    const runner = read("macos/launcher/status-model-check.swift");
    expect(runner).toContain("macos/launcher/status-approvals-sites-model.swift");
    expect(runner).toContain("macos/launcher/status-approvals-sites-io.swift");
    expect(runner).toContain("macos/launcher/status-approvals-sites-check.swift");
    expect(runner).toMatch(/\n\s+checkApprovalsAndSitesPanes\(\)\n/);
  });

  it("keeps S7 pure model AppKit-free and wired to S4 gate, validator, and single-use OwnerAuthProof", () => {
    const model = read("macos/launcher/status-approvals-sites-model.swift");
    const io = read("macos/launcher/status-approvals-sites-io.swift");
    const companionModel = read("macos/launcher/status-companion-model.swift");

    expect(model).not.toMatch(/\bimport\s+AppKit\b/);
    expect(io).not.toMatch(/\bimport\s+AppKit\b/);
    expect(model).toContain("func prepareSettingsPaneWrite(");
    expect(model).toContain("evaluateSettingsBytesGate(");
    expect(model).toContain("validateSettingValue(");
    expect(model).toContain("authenticateForOwnerProof(");
    expect(model).toContain("authorizedSettingValues");
    expect(model).toContain("expectedBeforeBytes");
    expect(model).toContain("sanitizedBeforeBytes");
    expect(model).toContain("proposedAfterBytes");
    expect(model).toContain("unusualInheritedEnv");
    expect(model).toContain("effectiveLaunchEnvironment(");
    expect(model).toContain("configReadonlyFromEnvironment(");

    expect(io).toContain("func performSettingsPaneWrite(");
    expect(io).toContain("writeSealedDaemonSettings(");
    expect(io).toContain("authorizedSettings: prepared.authorizedSettingValues");
    expect(io).toContain("proof.consume(expectedDigest: prepared.changeDigest)");
    expect(io).toContain("prepared.expectedBeforeBytes != currentBytes");
    expect(io).toContain("prepared.sanitizedBeforeBytes");

    expect(companionModel).toContain("case approvals");
    expect(companionModel).toContain("case sites");
  });
});
