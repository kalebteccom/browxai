// Architecture parity guard for RFC 0024 Slice S11 (App wizard pure model,
// shared findingsFrom goldens, shared setup-record merge goldens, and build wiring).

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

describe("RFC 0024 S11 app wizard model parity and build wiring", () => {
  it("compiles status-wizard-model.swift into Browxai.app and excludes every *-check.swift file", () => {
    const buildScript = read("scripts/macos/build-app.sh");
    expect(buildScript).toContain("launcher/status-wizard-model.swift");
    expect(buildScript).toContain('"$MACOS_DIR/launcher/status-wizard-model.swift"');
    expect(buildScript).not.toMatch(/-check\.swift/);
  });

  it("keeps status-wizard-model.swift pure (no AppKit) and wired to findingsFrom, S4 gate, and prompt model", () => {
    const wizardModel = read("macos/launcher/status-wizard-model.swift");
    expect(wizardModel).not.toMatch(/\bimport\s+AppKit\b/);
    expect(wizardModel).toContain("doctorFindingsFrom(");
    expect(wizardModel).toContain("evaluateSettingsBytesGate(");
    expect(wizardModel).toContain("buildApprovalPrompt(");
    expect(wizardModel).toContain("You're all set");
    expect(wizardModel).toContain("Almost there");
    expect(wizardModel).toContain("Review setup");
    expect(wizardModel).not.toMatch(/[\u2013\u2014]/);
  });

  it("enforces st_nlink <= 1 hardlink refusal in status-setup-record-io.swift", () => {
    const recordIo = read("macos/launcher/status-setup-record-io.swift");
    expect(recordIo).toContain("O_NOFOLLOW");
    expect(recordIo).toContain("st_nlink > 1");
  });

  it("wires status-wizard-check.swift and both shared golden fixtures into status-model-check.swift", () => {
    const runner = read("macos/launcher/status-model-check.swift");
    const wizardCheck = read("macos/launcher/status-wizard-check.swift");
    expect(runner).toContain("macos/launcher/status-wizard-model.swift");
    expect(runner).toContain("macos/launcher/status-wizard-check.swift");
    expect(runner).toMatch(/\n\s+checkWizardModel\(\)\n/);
    expect(wizardCheck).toContain("#filePath");
    expect(wizardCheck).toContain("test/fixtures/doctor/facts-to-findings.json");
    expect(wizardCheck).toContain("test/fixtures/setup-record/merge.json");
  });
});
