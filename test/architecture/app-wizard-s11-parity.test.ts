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
    expect(wizardModel).toContain("expectedBeforeBytes: Data?");
    expect(wizardModel).toContain("proposedAfterBytes: Data?");
    expect(wizardModel).toContain("enum AppWizardConsentOutcome");
    expect(wizardModel).toContain("func appWizardApplicableSteps(facts: AppWizardFacts)");
    expect(wizardModel).toContain("approvalPromptActive: Bool\n)");
    expect(wizardModel).toContain("buildApprovalPrompt(");
    expect(wizardModel).toContain("You're all set");
    expect(wizardModel).toContain("Almost there");
    expect(wizardModel).toContain("Review setup");
    expect(wizardModel).not.toMatch(/[\u2013\u2014]/);
  });

  it("documents S12 example-sheet isolation and compare-before-write in RFC 0024", () => {
    const rfc = read("docs/rfcs/0024-first-run-experience.md");
    expect(rfc).toContain("status-prompt-coordinator");
    expect(rfc).toContain("status-prompt-alert");
    expect(rfc).toContain("expectedBeforeBytes");
    expect(rfc).toContain("proposedAfterBytes");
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

  it.todo(
    "S12: example approval sheet renders the Example badge and never calls status-prompt-coordinator or status-prompt-alert",
  );
  it.todo(
    "S12: consent settings writer compares on-disk bytes against proposal.expectedBeforeBytes before writing proposal.proposedAfterBytes",
  );
});
