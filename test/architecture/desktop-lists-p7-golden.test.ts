// Drift guard for RFC 0025 Slice P7:
// - `build-app.sh` and `status-model-check.swift` wire all P7 Swift modules and checks;
// - P7 security invariants stay intact: `desktopAlwaysAllowOfferEnabled = true`,
//   `browxai-desktop-lists-seal-v4` covering `teamId`, `teamId` required on `prompt`/`settings`,
//   owner auth on `addAllow` and `removeBan` ONLY (narrowing actions require none),
//   no free-text bundle ID field in the P7 picker, and both lists excluded from export/import.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadSettingsRegistry } from "../../src/settings/settings-registry.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

describe("RFC 0025 Slice P7: Settings lists UI, teamId binding, and security invariants", () => {
  it("build-app.sh checks and compiles every new P7 Swift source file", () => {
    const script = read("scripts/macos/build-app.sh");
    const required = /for f in ([^;]*); do\n\s+\[ -f "\$MACOS_DIR\/\$f" \]/.exec(script)?.[1] ?? "";
    const reqList = required.split(/\s+/);
    const launcherBlock = /LAUNCHER_SOURCES=\(([\s\S]*?)\n\)/.exec(script)?.[1] ?? "";

    for (const rel of [
      "launcher/status-desktop-lists-pane-model.swift",
      "launcher/status-desktop-lists-pane-io.swift",
      "launcher/status-desktop-lists-pane.swift",
    ]) {
      expect(reqList, rel).toContain(rel);
      expect(launcherBlock, rel).toContain(`"$MACOS_DIR/${rel}"`);
    }
    // Production LAUNCHER_SOURCES MUST contain zero *-check.swift files.
    expect(launcherBlock).not.toContain("-check.swift");
  });

  it("status-model-check.swift compiles and invokes checkDesktopListsPane()", () => {
    const checkMain = read("macos/launcher/status-model-check.swift");
    const header = /\/\/ Run on macOS:\n([\s\S]*?)\n\nimport/.exec(checkMain)?.[1] ?? "";
    for (const file of [
      "macos/launcher/status-desktop-lists-pane-model.swift",
      "macos/launcher/status-desktop-lists-pane-io.swift",
      "macos/launcher/status-desktop-lists-pane-check.swift",
    ]) {
      expect(header, file).toContain(file);
    }
    expect(checkMain).toMatch(/\n\s+checkDesktopListsPane\(\)\n/);
  });

  it("preserves P7 seal v4, teamId binding, owner-auth gating, and no-free-text picker invariants", () => {
    const approval = read("macos/launcher/status-approval-model.swift");
    const seal = read("macos/launcher/status-desktop-seal-model.swift");
    const cap = read("macos/launcher/status-capability-model.swift");
    const envModel = read("macos/launcher/status-daemon-env-model.swift");
    const listsModel = read("macos/launcher/status-desktop-lists-pane-model.swift");
    const listsUI = read("macos/launcher/status-desktop-lists-pane.swift");

    expect(approval).toContain("let desktopAlwaysAllowOfferEnabled = true");
    expect(seal).toContain('let desktopSealDomainSeparator = "browxai-desktop-lists-seal-v4"');
    expect(seal).toContain('\\(entry.teamId ?? "")');
    expect(cap).toContain("if (via == .prompt || via == .settings) && teamId == nil");
    expect(envModel).toContain('let desktopAppsTeamsEnvKey = "BROWX_DESKTOP_APPS_TEAMS"');
    expect(envModel).toContain("out.removeValue(forKey: desktopAppsTeamsEnvKey)");

    // No free-text NSTextField in the installed-app picker (RFC 0025 section 8).
    expect(listsUI).toContain("NSPopUpButton");
    expect(listsUI).not.toContain("NSTextField");

    // P8 enables high-reach Always allow (with no expiry) in Settings and prompts,
    // while keeping built-in bans summary and unsigned exclusion intact.
    expect(listsModel).toContain("var allowHighReach: Bool = true");
    expect(listsModel).toContain("settings.desktopApps.ban.builtInLine");
    expect(approval).toContain("let desktopHighReachAlwaysAllowEnabled = true");
    expect(approval).toContain('"prompt.desktop.always.helpHighReach"');

    // P8 passive notice: status-item feedback + UserNotifications seam + framework link.
    const usageModel = read("macos/launcher/status-desktop-usage-model.swift");
    const statusBar = read("macos/launcher/status-bar.swift");
    const buildScript = read("scripts/macos/build-app.sh");
    expect(usageModel).toContain('"prompt.desktop.alwaysUsed.action"');
    expect(usageModel).toContain("protocol DesktopOpenUserNotifier");
    expect(statusBar).toContain("UserNotificationDesktopOpenNotifier");
    expect(buildScript).toContain("-framework UserNotifications");

    // P8 daemon invariants: highReachAlwaysAllow defaults true, R5 requires appChannel,
    // R5 passes allowHighReach ONLY on verified R5 (never on R4), and R8 emits no expiryDays.
    const policy = read("src/engine/adapters/desktop/desktop-app-policy.ts");
    const guardSrc = read("src/engine/adapters/desktop/desktop-guard.ts");
    expect(policy).toContain("options.highReachAlwaysAllow ?? true");
    expect(policy).toContain("if (!appChannel)");
    expect(policy).not.toContain("expiryDays: DESKTOP_HIGH_REACH_EXPIRY_DAYS");
    expect(guardSrc).toContain(
      "allowHighReach: allowHighReach === true && this.highReachAlwaysAllow",
    );

    // Kernel-backed PID verification (never ps -o comm=), mdfind -0, lstart PID-reuse check,
    // shared 20s budget + intra-operation bundle cache, bounded non-blocking plist reads,
    // single-use digest-bound OwnerAuthProof, and uncached Info.plist read.
    const signerVerify = read("src/engine/adapters/desktop/desktop-signer-verify.ts");
    const signerParse = read("src/engine/adapters/desktop/desktop-signer-parse.ts");
    const ownerAuth = read("macos/launcher/status-owner-auth-model.swift");
    const listsIO = read("macos/launcher/status-desktop-lists-pane-io.swift");
    const factsIO = read("macos/launcher/status-desktop-app-facts-io.swift");
    expect(signerVerify).not.toMatch(/["']comm=/);
    expect(signerVerify).not.toMatch(/\breadFile\b/);
    expect(signerVerify).toContain('"-0"');
    expect(signerVerify).toContain('"lstart="');
    expect(signerParse).toContain("OVERALL_VERIFY_BUDGET_MS = 20_000");
    expect(signerParse).toContain("MAX_FALLBACK_SCAN_BUNDLES = 128");
    expect(signerParse).toContain("O_NOFOLLOW");
    expect(signerParse).toContain("O_NONBLOCK");
    expect(ownerAuth).toContain("fileprivate init(reason: String, changeDigest: String)");
    expect(ownerAuth).toContain("func consume(expectedDigest: String) -> Bool");
    expect(listsIO).toContain("proof.consume(expectedDigest: prepared.changeDigest)");
    expect(factsIO).toContain("O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC");
    expect(cap).toContain('"public.app-category.developer-tools"');
    // P7/P8 invariant: structural-only developer-tools apps remain non-rememberable.
    expect(cap).toContain("func isStructuralOnlyHighReachApp(");
    expect(approval).toContain("isStructuralOnlyHighReachApp(");
    expect(listsModel).toContain("isStructuralOnlyHighReachApp(");
    expect(listsIO).toContain("isStructuralOnlyHighReachApp(");
    expect(factsIO).toContain("isStructuralOnlyHighReachApp(");
  });

  it("keeps both desktopAlwaysAllow and desktopPermaban excluded from settings import/export", () => {
    const registry = loadSettingsRegistry();
    const allow = registry.entries.find((e) => e.id === "desktop.apps");
    const ban = registry.entries.find((e) => e.id === "desktop.permaban");
    const teams = registry.entries.find((e) => e.id === "internal.desktopAppsTeams");
    expect(allow?.export).toBe(false);
    expect(ban?.export).toBe(false);
    expect(teams?.env).toBe("BROWX_DESKTOP_APPS_TEAMS");
    expect(teams?.export).toBe(false);
  });
});
