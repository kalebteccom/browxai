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

  it("S12: example approval sheet renders the Example badge and never calls status-prompt-coordinator or status-prompt-alert", () => {
    const onboardingView = read("macos/launcher/status-onboarding.swift");
    const wizardIo = read("macos/launcher/status-wizard-io.swift");
    const statusBar = read("macos/launcher/status-bar.swift");

    // Standalone read-only / dismiss-only Example sheet controller and model.
    expect(onboardingView).toContain("final class AppWizardExampleSheetController");
    expect(onboardingView).toContain("model.badge");
    expect(onboardingView).toContain("presentExamplePromptSheet(");
    expect(wizardIo).toContain("func buildWizardExampleSheetModel(");
    expect(wizardIo).toContain("buildWizardExamplePrompt(");
    expect(statusBar).toContain("presentExamplePromptSheet(");

    // Must NEVER touch live prompt coordinator or alert presenter (which answer daemon requests by id).
    for (const src of [onboardingView, wizardIo]) {
      expect(src).not.toContain("PromptCoordinator");
      expect(src).not.toContain("NSAlertPromptPresenter");
      expect(src).not.toContain("PromptPresenter");
      expect(src).not.toContain("OperatorHost");
      expect(src).not.toContain("status-prompt-coordinator");
      expect(src).not.toContain("status-prompt-alert");
    }
  });

  it("S12: consent settings writer compares on-disk bytes against proposal.expectedBeforeBytes before writing proposal.proposedAfterBytes", () => {
    const wizardIo = read("macos/launcher/status-wizard-io.swift");
    const statusBar = read("macos/launcher/status-bar.swift");
    const buildScript = read("scripts/macos/build-app.sh");
    const runner = read("macos/launcher/status-model-check.swift");

    expect(wizardIo).toContain("func writeWizardDesktopAppsChecked(");
    expect(wizardIo).toContain("expectedBeforeBytes: Data?");
    expect(wizardIo).toContain("proposedAfterBytes: Data?");
    expect(wizardIo).toContain("expectedBeforeBytes != currentBytes");
    expect(wizardIo).toContain("replaceSettingsFile(");
    expect(wizardIo).toContain("expected: expectedBeforeBytes");

    expect(statusBar).toContain("runWizardDesktopAppsToggleGate(");
    expect(statusBar).toContain("writeWizardDesktopAppsChecked(");
    expect(statusBar).toContain("expectedBeforeBytes: proposal.expectedBeforeBytes");
    expect(statusBar).toContain("proposedAfterBytes: proposal.proposedAfterBytes");
    expect(statusBar).toContain("wizardConfirmConsent(");

    // Build and self-check wiring for status-wizard-io.swift (zero *-check.swift in build-app.sh).
    expect(buildScript).toContain("launcher/status-wizard-io.swift");
    expect(buildScript).toContain('"$MACOS_DIR/launcher/status-wizard-io.swift"');
    expect(buildScript).not.toMatch(/-check\.swift/);
    expect(runner).toContain("macos/launcher/status-wizard-io.swift");
  });

  it("S12: hardens helper requestPermissions(kind:), keeps peer-auth allowlist fixed, and passes live approvalPromptActive", () => {
    const helperProto = read("macos/desktop-helper/protocol.swift");
    const helperMain = read("macos/desktop-helper/main.swift");
    const peerAuth = read("macos/desktop-helper/peer-auth.swift");
    const statusBar = read("macos/launcher/status-bar.swift");
    const statusActions = read("macos/launcher/status-actions.swift");

    expect(helperProto).toContain("enum DesktopPermissionKind");
    expect(helperProto).toContain("func parseRequestPermissionsKind(");
    expect(helperProto).toContain("rpcErrorInvalidParams");
    expect(helperMain).toContain("parseRequestPermissionsKind(params)");
    expect(helperMain).toContain("case .accessibility?:");
    expect(helperMain).toContain("case .screenRecording?:");

    // launcherStatusAllowedMethods MUST stay strictly ["hello", "close", "requestPermissions"].
    expect(peerAuth).toContain(
      'let launcherStatusAllowedMethods: Set<String> = ["hello", "close", "requestPermissions"]',
    );

    // Launcher sends optional kind via helperRequestPermissionsLine.
    expect(statusActions).toContain("func requestHelperPermissionsDetailed(");
    expect(statusActions).toContain("helperRequestPermissionsLine(kind: kind?.rawValue)");

    // status-bar.swift passes LIVE approvalPromptActive into shouldAutoOpenAppWizard (never hardcoded false).
    expect(statusBar).toContain("approvalPromptActive: self.isApprovalPromptActive()");
    expect(statusBar).toContain("coordinator.phase != .idle");
    expect(statusBar).not.toMatch(/shouldAutoOpenAppWizard\([\s\S]*?approvalPromptActive:\s*false/);
  });
});
