// Drift guard for RFC 0025 Slice P5:
// - `desktop-prompt-v2` feature negotiation pinned between TS (`DESKTOP_PROMPT_V2_FEATURE`)
//   and Swift (`operatorDesktopPromptV2Feature` emitted in `OperatorServerMachine`'s `ready` frame);
// - `build-app.sh` and `status-model-check.swift` wire every new P5 Swift source and check;
// - P5 security invariants in Swift source stay intact: owner auth on every `native_desktop_app`
//   Allow, unsigned/ad-hoc/invalid apps never rememberable, write-then-answer through P4's
//   `writeSealedDaemonSettings` with `authorizedAllowIds`, and zero bundle IDs in desktop prompt copy.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DESKTOP_PROMPT_V2_FEATURE } from "../../src/helper/operator-channel-remember.js";
import { requestFrame } from "../../src/helper/operator-frames.js";
import { desktopAppPrompt } from "../../src/policy/desktop-app-prompt.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

describe("RFC 0025 Slice P5: prompt model, feature negotiation, and build wiring", () => {
  it("Swift operator server advertises the exact TS DESKTOP_PROMPT_V2_FEATURE constant on ready", () => {
    const proto = read("macos/launcher/status-operator-protocol-model.swift");
    const server = read("macos/launcher/status-operator-server-model.swift");

    expect(proto).toContain(`let operatorDesktopPromptV2Feature = "${DESKTOP_PROMPT_V2_FEATURE}"`);
    expect(server).toContain("features: [String] = [operatorDesktopPromptV2Feature]");
    expect(server).toContain('readyFields["features"] = features');
  });

  it("build-app.sh checks and compiles every new P5 Swift source file", () => {
    const script = read("scripts/macos/build-app.sh");
    const required = /for f in ([^;]*); do\n\s+\[ -f "\$MACOS_DIR\/\$f" \]/.exec(script)?.[1] ?? "";
    const checkList = required.split(/\s+/);
    const launcherBlock = /LAUNCHER_SOURCES=\(([\s\S]*?)\n\)/.exec(script)?.[1] ?? "";

    for (const rel of [
      "launcher/status-strings-model.swift",
      "launcher/status-desktop-app-facts-model.swift",
      "launcher/status-desktop-app-facts-io.swift",
    ]) {
      expect(checkList, rel).toContain(rel);
      expect(launcherBlock, rel).toContain(`"$MACOS_DIR/${rel}"`);
    }
  });

  it("status-model-check.swift compiles and invokes the P5 app-facts self-check", () => {
    const checkMain = read("macos/launcher/status-model-check.swift");
    const header = /\/\/ Run on macOS:\n([\s\S]*?)\n\nimport/.exec(checkMain)?.[1] ?? "";
    expect(header).toContain("macos/launcher/status-strings-model.swift");
    expect(header).toContain("macos/launcher/status-desktop-app-facts-model.swift");
    expect(header).toContain("macos/launcher/status-desktop-app-facts-io.swift");
    expect(header).toContain("macos/launcher/status-desktop-app-facts-check.swift");
    expect(checkMain).toMatch(/\n\s+checkDesktopAppFacts\(\)\n/);
  });

  it("Swift approval and signer models preserve P5 hard security invariants", () => {
    const approval = read("macos/launcher/status-approval-model.swift");
    const prompt = read("macos/launcher/status-prompt-model.swift");
    const factsModel = read("macos/launcher/status-desktop-app-facts-model.swift");
    const factsIO = read("macos/launcher/status-desktop-app-facts-io.swift");
    const flow = read("macos/launcher/status-prompt-flow-model.swift");
    const alert = read("macos/launcher/status-prompt-alert.swift");

    // Every desktop prompt Allow requires owner authentication.
    expect(prompt).toContain(
      'case "native_desktop_app", "native_device_app", "native_secret_type": return true',
    );
    expect(approval).toContain(
      'request.kind == .approval && request.scope == "native_desktop_app"',
    );

    // Always-allow checkbox is enabled in Slice P7 now that Settings > Desktop Apps revocation UI ships.
    expect(approval).toContain("let desktopAlwaysAllowOfferEnabled = true");
    expect(approval).toContain("guard alwaysAllowOfferEnabled else { return false }");

    // Unsigned / ad-hoc / invalid / identifier-mismatched apps are NEVER rememberable.
    expect(factsModel).toContain("case .unsigned: return false");
    expect(factsModel).toContain(
      "guard inputs.signatureValid, !inputs.isAdHoc else { return .unsigned }",
    );
    expect(factsModel).toContain("case permabanned");
    expect(factsModel).toContain("final class PersistCancellationToken");
    expect(factsModel).toContain("let desktopAppFactsTimeoutSeconds: TimeInterval = 1.5");
    expect(factsIO).toContain("kSecCSStrictValidate");
    expect(factsIO).toContain("kSecCodeInfoIdentifier");
    expect(factsIO).toContain("guard verifiedFacts.signer.isRememberable");
    expect(factsIO).toContain("verifiedFacts.signer.boundTeamId");
    expect(factsIO).toContain("keychain.read().mirroredPermaban");
    expect(factsIO).toContain("if cancel.isCancelled { return .cancelled }");
    expect(factsIO).toContain("func resolveAppFacts(");
    expect(approval).toContain("guard facts.signer.isRememberable else { return false }");

    // Write-then-answer through P4 writeSealedDaemonSettings with authorizedAllowIds + post-write verify,
    // cancellation, never-silent abandoned saved notices, and async off-main facts resolution.
    expect(flow).toContain("case resolvingFacts(OperatorRequest)");
    expect(flow).toContain("case .persisting(");
    expect(flow).toContain("case persistAlwaysAllow(id: String, bundleID: String)");
    expect(flow).toContain("case cancelPersistence(id: String)");
    expect(flow).toContain("abandonedPersisting");
    expect(factsIO).toContain("writeSealedDaemonSettings(");
    expect(factsIO).toContain("authorizedAllowIds: [bundleID]");
    expect(factsIO).toContain(
      "verifyDesktopListsSeal(settings: reread, keychain: rereadKeychain) == .verified",
    );

    // Checkbox starts clear, never takes initial key focus, and composites target icon as a badge.
    expect(alert).toContain("box.state = .off");
    expect(alert).toContain("if let first = popUp ?? field {");
    expect(alert).toContain("func compositeDesktopAlertIcon(");
    expect(alert).toContain("NSApp.applicationIconImage");

    // RFC 0025 Slice P7 tracks flipping desktopAlwaysAllowOfferEnabled and signer teamID binding.
    const rfc = read("docs/rfcs/0025-desktop-app-permissions.md");
    expect(rfc).toContain("flip `desktopAlwaysAllowOfferEnabled` to `true` in P7");
    expect(rfc).toContain("teamID");
  });

  it("desktopAppPrompt and requestFrame emit axTree and backgroundAx facts only when true", () => {
    const basePrompt = desktopAppPrompt("open_session", {
      identity: "com.example.Notes",
      why: "not on list",
      rememberable: true,
    });
    expect(basePrompt).not.toHaveProperty("axTree");
    expect(basePrompt).not.toHaveProperty("backgroundAx");

    const withFacts = desktopAppPrompt("open_session", {
      identity: "com.example.Notes",
      why: "not on list",
      rememberable: true,
      axTree: true,
      backgroundAx: true,
    });
    expect(withFacts).toMatchObject({ axTree: true, backgroundAx: true });

    const { frame } = requestFrame(
      "req_p5_facts",
      {
        session: "default",
        timeoutMs: 90_000,
        mask: (v) => v,
        prompt: withFacts,
      },
      1_790_000_000_000,
    );
    expect(frame.axTree).toBe(true);
    expect(frame.backgroundAx).toBe(true);
    expect(frame.rememberable).toBe(true);
  });
});
