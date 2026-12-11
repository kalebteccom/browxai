// Local self-check for the generated macOS .strings catalogs
// (macos/launcher/{en,es}.lproj/Localizable.strings), part of
// status-model-check.swift. Not compiled into Browxai.app and not run in CI.
//
// Foundation parses both files with NSDictionary(contentsOfFile:), proving
// Apple's runtime accepts them. This check then holds both locales to 1:1 key
// parity, placeholder parity, trimmed non-empty values, copy rules (no paths,
// bundle IDs, BROWX_ names, or em/en dashes), and CFBundleLocalizations in
// macos/Info.plist.in.

import Foundation

extension StatusModelCheck {
    static func readStringsTable(_ relative: String) -> [String: String] {
        let path = doctorRepoRoot.appendingPathComponent(relative).path
        guard let dict = NSDictionary(contentsOfFile: path) as? [String: String] else {
            check(false, "app strings: cannot parse \(path)")
            return [:]
        }
        return dict
    }

    static func placeholdersInString(_ text: String) -> [String] {
        guard let regex = try? NSRegularExpression(pattern: "\\{([A-Za-z][A-Za-z0-9]*)\\}") else {
            return []
        }
        let range = NSRange(text.startIndex..., in: text)
        var names = Set<String>()
        for match in regex.matches(in: text, range: range) {
            if let r = Range(match.range(at: 1), in: text) {
                names.insert(String(text[r]))
            }
        }
        return names.sorted()
    }

    static func checkAppStrings() {
        let en = readStringsTable("macos/launcher/en.lproj/Localizable.strings")
        let es = readStringsTable("macos/launcher/es.lproj/Localizable.strings")

        check(!en.isEmpty, "app strings: en catalog is non-empty")
        check(Set(en.keys) == Set(es.keys), "app strings: en and es hold the exact same keys")

        // Every doctor finding title and body key must exist in both .strings files.
        for spec in doctorFindingSpecs {
            check(en[spec.titleKey] != nil, "app strings: en holds \(spec.titleKey)")
            check(en[spec.bodyKey] != nil, "app strings: en holds \(spec.bodyKey)")
        }

        // Core RFC 0025 desktop prompt and Settings keys must exist.
        for required in [
            "prompt.desktop.ask.open.title",
            "prompt.desktop.always.label",
            "prompt.desktop.authReason.always",
            "settings.desktopApps.allow.title",
            "settings.desktopApps.ban.title",
            "settings.axTree.sheet.title",
        ] {
            check(en[required] != nil, "app strings: en holds \(required)")
        }

        let forbidden: [(String, NSRegularExpression)] = [
            ("em or en dash", try! NSRegularExpression(pattern: "[\\u2013\\u2014\\u2015]")),
            ("environment variable", try! NSRegularExpression(pattern: "\\bBROWX_|\\$[A-Z_]{2,}")),
            ("home path", try! NSRegularExpression(pattern: "~[/\\\\]")),
            ("app bundle path", try! NSRegularExpression(pattern: "\\.app/Contents")),
            ("reverse-DNS bundle id", try! NSRegularExpression(
                pattern: "\\b[a-z0-9-]+(?:\\.[a-z0-9-]+){2,}\\b",
                options: [.caseInsensitive])),
        ]

        var placeholderMismatches: [String] = []
        var emptyOrUntrimmed: [String] = []
        var forbiddenHits: [String] = []

        for key in en.keys.sorted() {
            guard let enVal = en[key], let esVal = es[key] else { continue }
            if placeholdersInString(enVal) != placeholdersInString(esVal) {
                placeholderMismatches.append(key)
            }
            for (lang, val) in [("en", enVal), ("es", esVal)] {
                if val.isEmpty || val != val.trimmingCharacters(in: .whitespacesAndNewlines) {
                    emptyOrUntrimmed.append("\(lang):\(key)")
                }
                let range = NSRange(val.startIndex..., in: val)
                for (rule, regex) in forbidden {
                    if regex.firstMatch(in: val, range: range) != nil {
                        forbiddenHits.append("\(lang):\(key) (\(rule))")
                    }
                }
            }
        }

        check(placeholderMismatches.isEmpty, "app strings: placeholder parity (\(placeholderMismatches.joined(separator: ", ")))")
        check(emptyOrUntrimmed.isEmpty, "app strings: all values trimmed and non-empty (\(emptyOrUntrimmed.joined(separator: ", ")))")
        check(forbiddenHits.isEmpty, "app strings: no paths, bundle ids, env vars or dashes (\(forbiddenHits.joined(separator: ", ")))")

        // Verify Info.plist.in declares CFBundleLocalizations with en and es.
        let plistPath = doctorRepoRoot.appendingPathComponent("macos/Info.plist.in").path
        let plistText = (try? String(contentsOfFile: plistPath, encoding: .utf8)) ?? ""
        check(plistText.contains("<key>CFBundleLocalizations</key>"), "app strings: Info.plist.in declares CFBundleLocalizations")
        check(plistText.contains("<string>en</string>") && plistText.contains("<string>es</string>"), "app strings: Info.plist.in lists en and es")

        // Pin `promptStringsEnglishFallback` 1:1 to `en.lproj/Localizable.strings` so standalone
        // fallback can never drift from the generated catalog.
        var fallbackDrift: [String] = []
        for (key, fallbackVal) in promptStringsEnglishFallback {
            if en[key] != fallbackVal {
                fallbackDrift.append(key)
            }
        }
        check(
            fallbackDrift.isEmpty,
            "app strings: promptStringsEnglishFallback matches en.lproj 1:1 (\(fallbackDrift.joined(separator: ", ")))")

        // Single-pass interpolation prevents `{other}` injection across params.
        check(
            renderAppString("{a} and {b}", params: ["a": "{b}", "b": "SAFE"]) == "{b} and SAFE",
            "app strings: single-pass substitution never re-interpolates param values")

        // Render a desktop prompt in both English and Spanish and verify zero raw `{placeholders}` or bundle IDs.
        let enStrings = AppStrings.fromTable(en)
        let esStrings = AppStrings.fromTable(es)
        let req = OperatorRequest(
            id: "req_i18n", session: "work", kind: .approval, scope: "native_desktop_app",
            tool: "open_session", summary: "s", prompt: "", choices: [],
            answers: [.approve, .deny], grantScopes: [], truncated: false, omittedChoices: 0,
            daemonTimeoutMs: 90_000, app: "com.example.Notes", category: "", rememberable: true)
        let facts = DesktopAppFacts(displayName: "Notes", signer: .identifiedDeveloper(name: "Acme", teamID: "ABCDE12345"))
        let enAlert = buildApprovalAlert(req, facts: facts, strings: enStrings, alwaysAllowOfferEnabled: true)
        let esAlert = buildApprovalAlert(req, facts: facts, strings: esStrings, alwaysAllowOfferEnabled: true)
        check(enAlert.title == "Let AI use Notes?" && esAlert.title == "¿Permitir usar Notes?", "app strings: localized prompt titles")
        check(enAlert.buttons == ["Deny", "Allow"] && esAlert.buttons == ["Rechazar", "Permitir"], "app strings: localized buttons")
        check(
            enAlert.alwaysLabel == "Don't ask again for Notes" && esAlert.alwaysLabel == "No preguntar por Notes",
            "app strings: localized no-prompt checkbox label")
        check(
            !enAlert.informative.contains("com.example.Notes") && !esAlert.informative.contains("com.example.Notes"),
            "app strings: bundle ID never appears in English or Spanish prompt")
        check(
            !enAlert.informative.contains("{") && !esAlert.informative.contains("{"),
            "app strings: no unfilled placeholders in English or Spanish prompt")
    }
}
