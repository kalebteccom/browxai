// Local self-check for the generated doctor findings table
// (status-doctor-findings.generated.swift), part of status-model-check.swift. Not
// compiled into Browxai.app and not run in CI.
//
// Compiling the table proves it parses. This file then holds it to its source,
// src/doctor/findings.json, field by field, checks every code is unique and well
// formed, and checks every code test/fixtures/doctor/facts-to-findings.json expects
// is in the table. test/architecture/doctor-findings-generated.test.ts holds the
// text of the table to the generator in CI.

import Foundation

extension StatusModelCheck {
    static let doctorRepoRoot: URL = {
        let here = URL(fileURLWithPath: #filePath)
        return here.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    }()

    static func doctorJSON(_ relative: String) -> [String: Any] {
        let path = doctorRepoRoot.appendingPathComponent(relative).path
        guard let data = FileManager.default.contents(atPath: path),
            let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            check(false, "doctor findings: cannot read \(path)")
            return [:]
        }
        return object
    }

    static func checkDoctorFindings() {
        let registry = doctorJSON("src/doctor/findings.json")
        let source = registry["findings"] as? [[String: Any]] ?? []
        check(doctorFindingSpecs.count == 36, "doctor findings: the table holds 36 findings")
        check(source.count == doctorFindingSpecs.count, "doctor findings: the table and the JSON hold the same count")
        check(registry["version"] as? Int == doctorFindingsRegistryVersion, "doctor findings: registry version")
        checkDoctorFindingCodes()
        for (spec, json) in zip(doctorFindingSpecs, source) {
            checkDoctorFindingMatches(spec, json)
        }
        let appActions = registry["appFixActions"] as? [String] ?? []
        check(
            DoctorAppFixAction.allCases.map(\.rawValue) == appActions,
            "doctor findings: the app fix enum is the JSON's appFixActions, in order")
        check(
            doctorCLIFixActions == registry["cliFixActions"] as? [String] ?? [],
            "doctor findings: the CLI action list is the JSON's cliFixActions")
        check(doctorRetiredFindings.count == (registry["retired"] as? [Any])?.count ?? -1, "doctor findings: retired count")
        checkDoctorFindingGoldens()
    }

    static func checkDoctorFindingCodes() {
        let codes = doctorFindingSpecs.map(\.code)
        check(Set(codes).count == codes.count, "doctor findings: every code is unique")
        check(Set(doctorFindingSpecs.map(\.detect)).count == codes.count, "doctor findings: every detector is used once")
        let segment = "[a-z][a-z0-9]*(-[a-z0-9]+)*"
        let pattern = try? NSRegularExpression(pattern: "^\(segment)\\.\(segment)$")
        for spec in doctorFindingSpecs {
            let range = NSRange(spec.code.startIndex..., in: spec.code)
            check(pattern?.firstMatch(in: spec.code, range: range) != nil, "doctor findings: \(spec.code) is area.condition")
            check(spec.code.hasPrefix(spec.area + "."), "doctor findings: \(spec.code) starts with its area")
            check(spec.titleKey == "doctor.\(spec.code).title", "doctor findings: \(spec.code) title key")
            check(spec.bodyKey == "doctor.\(spec.code).body", "doctor findings: \(spec.code) body key")
            check(!spec.surfaces.contains(.app) || spec.appFix != nil, "doctor findings: \(spec.code) has an app fix")
            check(!spec.surfaces.contains(.cli) || spec.cliFix != nil, "doctor findings: \(spec.code) has a CLI fix")
            for retired in doctorRetiredFindings {
                check(retired.code != spec.code, "doctor findings: \(spec.code) is not also retired")
            }
        }
    }

    static func doctorCLIFixFromJSON(_ value: Any?) -> DoctorCLIFix? {
        guard let fix = value as? [String: Any] else { return nil }
        if let action = fix["action"] as? String { return .action(action) }
        if let command = fix["command"] as? [String] { return .command(command) }
        if let key = fix["instruction"] as? String { return .instruction(key) }
        return nil
    }

    static func checkDoctorFindingMatches(_ spec: DoctorFindingSpec, _ json: [String: Any]) {
        let code = json["code"] as? String ?? "?"
        let fix = json["fix"] as? [String: Any] ?? [:]
        let text = json["text"] as? [String: Any] ?? [:]
        check(spec.code == code, "doctor findings: \(spec.code) is in JSON order (JSON has \(code))")
        check(spec.area == json["area"] as? String, "doctor findings: \(code) area")
        check(spec.severity.rawValue == json["severity"] as? String, "doctor findings: \(code) severity")
        check(spec.detect == json["detect"] as? String, "doctor findings: \(code) detect")
        check(spec.step == json["step"] as? String, "doctor findings: \(code) step")
        check(spec.surfaces.map(\.rawValue) == json["surfaces"] as? [String], "doctor findings: \(code) surfaces")
        check(spec.platforms.map(\.rawValue) == json["platforms"] as? [String], "doctor findings: \(code) platforms")
        check(spec.appFix?.rawValue == fix["app"] as? String, "doctor findings: \(code) app fix")
        check(spec.cliFix == doctorCLIFixFromJSON(fix["cli"]), "doctor findings: \(code) CLI fix")
        check(spec.titleKey == text["title"] as? String, "doctor findings: \(code) title")
        check(spec.bodyKey == text["body"] as? String, "doctor findings: \(code) body")
        check(spec.details == json["details"] as? [String], "doctor findings: \(code) details")
    }

    /// Every code the shared fact goldens expect is a code in the table, and every
    /// code in the table is expected by at least one case.
    static func checkDoctorFindingGoldens() {
        let golden = doctorJSON("test/fixtures/doctor/facts-to-findings.json")
        let cases = golden["cases"] as? [[String: Any]] ?? []
        check(cases.count >= 10, "doctor goldens: cases are populated")
        let codes = Set(doctorFindingSpecs.map(\.code))
        var expected = Set<String>()
        for c in cases {
            let name = c["name"] as? String ?? "?"
            check(DoctorFindingSurface(rawValue: c["surface"] as? String ?? "") != nil, "doctor goldens: \(name) surface")
            let facts = c["facts"] as? [String: Any] ?? [:]
            check(DoctorFindingPlatform(rawValue: facts["platform"] as? String ?? "") != nil, "doctor goldens: \(name) platform")
            for code in c["expected"] as? [String] ?? [] {
                check(codes.contains(code), "doctor goldens: \(name) expects \(code), which the table lacks")
                expected.insert(code)
            }
        }
        check(expected == codes, "doctor goldens: every code in the table is expected by some case")
    }
}
