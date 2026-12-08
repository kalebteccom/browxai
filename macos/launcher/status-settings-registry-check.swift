// Local self-check for the generated settings registry table
// (status-settings-registry.generated.swift), part of status-model-check.swift.
// Not compiled into Browxai.app and not run in CI.
//
// Compiling the table proves it parses. This file then holds it to its source,
// src/settings/registry.json, field by field, verifies uniqueness and posture
// invariants, and cross-checks counts, hard-line keys, policy widening, and
// validator names against test/fixtures/app-settings/settings-registry.json.
// test/architecture/settings-registry-generated.test.ts holds the text of the
// table to the generator in CI.

import Foundation

extension StatusModelCheck {
    static let settingsRegistryRepoRoot: URL = {
        let here = URL(fileURLWithPath: #filePath)
        return here.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    }()

    static func settingsRegistryJSON(_ relative: String) -> [String: Any] {
        let path = settingsRegistryRepoRoot.appendingPathComponent(relative).path
        guard let data = FileManager.default.contents(atPath: path),
            let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            check(false, "settings registry: cannot read \(path)")
            return [:]
        }
        return object
    }

    static func settingDefaultFromJSON(_ value: Any?) -> SettingDefault? {
        if value == nil || value is NSNull { return SettingDefault.none }
        if let num = value as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() { return .bool(num.boolValue) }
            return .int(num.intValue)
        }
        if let s = value as? String { return .string(s) }
        if let list = value as? [String] { return .stringList(list) }
        if let dict = value as? [String: Any], dict.isEmpty { return .emptyMap }
        return nil
    }

    static func settingWidensFromJSON(_ value: Any?) -> SettingWidens? {
        if let s = value as? String {
            switch s {
            case "add": return .add
            case "remove": return .remove
            case "up": return .up
            case "down": return .down
            case "true": return .boolTrue
            case "false": return .boolFalse
            case "set": return .set
            case "none": return SettingWidens.none
            default: return nil
            }
        }
        if let dict = value as? [String: Any], let order = dict["order"] as? [String] {
            return .order(order)
        }
        return nil
    }

    static func settingOwnerValuesFromJSON(_ value: Any?) -> [SettingValueToken]? {
        guard let list = value as? [Any] else { return nil }
        var out: [SettingValueToken] = []
        for item in list {
            if let s = item as? String {
                out.append(.string(s))
            } else if let num = item as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() {
                out.append(.int(num.intValue))
            } else {
                return nil
            }
        }
        return out
    }

    static func settingHardLineFromJSON(_ value: Any?) -> SettingHardLine? {
        guard let dict = value as? [String: Any],
            let ruleRaw = dict["rule"] as? String,
            let rule = SettingHardLineRule(rawValue: ruleRaw),
            let reason = dict["reason"] as? String,
            let show = dict["showReadOnly"] as? Bool
        else { return nil }
        return SettingHardLine(rule: rule, reason: reason, showReadOnly: show)
    }

    static func checkSettingsRegistry() {
        let registry = settingsRegistryJSON("src/settings/registry.json")
        let source = registry["entries"] as? [[String: Any]] ?? []
        check(
            registry["version"] as? Int == settingsRegistryVersion,
            "settings registry: version matches JSON")
        check(
            source.count == settingSpecs.count,
            "settings registry: Swift table and JSON hold the same count (\(settingSpecs.count) vs \(source.count))")
        for (spec, json) in zip(settingSpecs, source) {
            checkSettingSpecMatches(spec, json)
        }
        checkSettingsRegistryInvariants()
        checkSettingsRegistryGoldens()
    }

    static func checkSettingSpecMatches(_ spec: SettingSpec, _ json: [String: Any]) {
        let id = json["id"] as? String ?? "?"
        check(spec.id == id, "settings registry: \(spec.id) order matches JSON (\(id))")
        check(spec.env == json["env"] as? String, "settings registry: \(id) env")
        check(spec.configKey == json["configKey"] as? String, "settings registry: \(id) configKey")
        check(spec.fileKey?.rawValue == json["fileKey"] as? String, "settings registry: \(id) fileKey")
        check(spec.kind.map(\.rawValue) == json["kind"] as? [String], "settings registry: \(id) kind")
        check(spec.type.rawValue == json["type"] as? String, "settings registry: \(id) type")
        check(spec.validator == json["validator"] as? String, "settings registry: \(id) validator")
        check(
            spec.defaultValue == settingDefaultFromJSON(json["default"]),
            "settings registry: \(id) default")
        check(
            spec.widens == settingWidensFromJSON(json["widens"]),
            "settings registry: \(id) widens")
        check(
            spec.widensExceptions == json["widensExceptions"] as? [String],
            "settings registry: \(id) widensExceptions")
        check(
            spec.emptyWidens == json["emptyWidens"] as? Bool,
            "settings registry: \(id) emptyWidens")
        check(spec.gate.rawValue == json["gate"] as? String, "settings registry: \(id) gate")
        check(
            spec.ownerValues == settingOwnerValuesFromJSON(json["ownerValues"]),
            "settings registry: \(id) ownerValues")
        check(spec.onInvalid?.rawValue == json["onInvalid"] as? String, "settings registry: \(id) onInvalid")
        check(spec.restart?.rawValue == json["restart"] as? String, "settings registry: \(id) restart")
        check(spec.pane?.rawValue == json["pane"] as? String, "settings registry: \(id) pane")
        check(spec.control == json["control"] as? String, "settings registry: \(id) control")
        check(spec.title == json["title"] as? String, "settings registry: \(id) title")
        check(spec.keywords == json["keywords"] as? [String], "settings registry: \(id) keywords")
        check(spec.exportable == json["export"] as? Bool, "settings registry: \(id) export")
        check(spec.status.rawValue == json["status"] as? String, "settings registry: \(id) status")
        check(
            spec.hardLine == settingHardLineFromJSON(json["hardLine"]),
            "settings registry: \(id) hardLine")
    }

    static func checkSettingsRegistryInvariants() {
        let ids = settingSpecs.map(\.id)
        check(Set(ids).count == ids.count, "settings registry: every id is unique")
        let envs = settingSpecs.compactMap(\.env)
        check(Set(envs).count == envs.count, "settings registry: every env is unique")
        let configKeys = settingSpecs.compactMap(\.configKey)
        check(Set(configKeys).count == configKeys.count, "settings registry: every configKey is unique")
        let fileKeys = settingSpecs.compactMap(\.fileKey)
        check(Set(fileKeys).count == fileKeys.count, "settings registry: every fileKey is unique")
        for spec in settingSpecs {
            check(settingSpec(id: spec.id) == spec, "settings registry: lookup by id \(spec.id)")
            if let env = spec.env {
                check(settingSpec(env: env) == spec, "settings registry: lookup by env \(env)")
            }
            if spec.kind.contains(.secret) {
                check(spec.status == .hardLine, "settings registry: \(spec.id) secret entry must be hard-line")
            }
            if spec.kind.contains(.secret) || spec.kind.contains(.secretAdjacent) {
                check(!spec.exportable, "settings registry: \(spec.id) secret-like is not exportable")
            }
            if spec.status == .settable {
                check(spec.validator != nil, "settings registry: \(spec.id) has validator")
                check(spec.pane != nil && spec.control != nil, "settings registry: \(spec.id) has pane and control")
                let canWiden = spec.widens != .none || spec.emptyWidens || !spec.widensExceptions.isEmpty
                if canWiden {
                    check(
                        spec.gate != .none || !spec.ownerValues.isEmpty,
                        "settings registry: \(spec.id) widening settable entry must have gate or ownerValues")
                }
                if spec.kind.contains(.widening) {
                    check(spec.onInvalid == .failClosed, "settings registry: \(spec.id) widening fails closed")
                }
            } else {
                check(!spec.exportable, "settings registry: non-settable \(spec.id) is not exportable")
                check(spec.gate == .none, "settings registry: non-settable \(spec.id) has gate none")
            }
            if spec.status == .hardLine {
                check(spec.hardLine != nil, "settings registry: hard-line \(spec.id) carries hardLine")
            } else {
                check(spec.hardLine == nil, "settings registry: non-hard-line \(spec.id) has nil hardLine")
            }
        }
    }

    static func checkSettingsRegistryGoldens() {
        let golden = settingsRegistryJSON("test/fixtures/app-settings/settings-registry.json")
        let counts = golden["counts"] as? [String: Int] ?? [:]
        check(settingSpecs.count == counts["total"], "settings goldens: total count")
        check(
            settingSpecs.filter { $0.status == .settable }.count == counts["settable"],
            "settings goldens: settable count")
        check(
            settingSpecs.filter { $0.status == .hardLine }.count == counts["hardLine"],
            "settings goldens: hard-line count")
        check(
            settingSpecs.filter { $0.status == .notApp }.count == counts["notApp"],
            "settings goldens: not-app count")
        check(
            settingSpecs.filter { $0.status == .notASetting }.count == counts["notASetting"],
            "settings goldens: not-a-setting count")
        check(
            settingSpecs.compactMap(\.env).count == counts["envVars"],
            "settings goldens: env var count")
        check(
            settingSpecs.compactMap(\.configKey).count == counts["configKeys"],
            "settings goldens: config key count")

        let expectedTopKeys = golden["topLevelFileKeys"] as? [String] ?? []
        let actualTopKeys = settingSpecs.compactMap(\.fileKey).map(\.rawValue)
        check(actualTopKeys == expectedTopKeys, "settings goldens: top-level file keys match in order")

        let hardLines = golden["hardLineEnvVars"] as? [[String: Any]] ?? []
        check(
            hardLines.count == settingSpecs.filter { $0.status == .hardLine }.count,
            "settings goldens: hard-line list count matches")
        for item in hardLines {
            let env = item["env"] as? String ?? "?"
            let spec = settingSpec(env: env)
            check(spec?.status == .hardLine, "settings goldens: \(env) is hard-line")
            check(spec?.hardLine?.rule.rawValue == item["rule"] as? String, "settings goldens: \(env) rule")
            check(
                spec?.hardLine?.showReadOnly == item["showReadOnly"] as? Bool,
                "settings goldens: \(env) showReadOnly")
        }

        let policy = golden["policyWidening"] as? [[String: Any]] ?? []
        check(policy.count == 7, "settings goldens: 7 policy ceiling keys")
        for row in policy {
            let key = row["configKey"] as? String ?? "?"
            let spec = settingSpecs.first { $0.configKey == key }
            check(spec != nil, "settings goldens: policy key \(key) exists")
            check(
                spec?.widens == settingWidensFromJSON(row["widens"]),
                "settings goldens: \(key) widens matches")
            check(
                spec?.widensExceptions == row["widensExceptions"] as? [String],
                "settings goldens: \(key) widensExceptions matches")
            check(
                spec?.emptyWidens == row["emptyWidens"] as? Bool,
                "settings goldens: \(key) emptyWidens matches")
            check(
                spec?.gate.rawValue == row["gate"] as? String,
                "settings goldens: \(key) gate matches")
            check(
                spec?.ownerValues == settingOwnerValuesFromJSON(row["ownerValues"]),
                "settings goldens: \(key) ownerValues matches")
        }

        let transitions = golden["gateTransitions"] as? [[String: Any]] ?? []
        check(!transitions.isEmpty, "settings goldens: gateTransitions is non-empty")
        for row in transitions {
            let id = row["id"] as? String ?? "?"
            let label = row["label"] as? String ?? id
            guard let spec = settingSpec(id: id) else {
                check(false, "settings goldens: gate transition spec \(id) exists")
                continue
            }
            let result = evaluateSettingChange(spec, before: row["before"], after: row["after"])
            check(
                result.widens == row["widens"] as? Bool,
                "settings goldens: gate transition widens (\(label))")
            check(
                result.gate.rawValue == row["gate"] as? String,
                "settings goldens: gate transition gate (\(label))")
        }

        let validators = golden["validators"] as? [String: Any] ?? [:]
        let usedValidators = Set(settingSpecs.compactMap(\.validator))
        check(
            Set(validators.keys) == usedValidators,
            "settings goldens: golden validator set equals validators used by registry")
    }

    static func evaluateSettingChange(
        _ spec: SettingSpec, before: Any?, after: Any?
    ) -> (widens: Bool, gate: SettingGate) {
        func upgrade(_ base: SettingGate, owner: Bool) -> SettingGate {
            owner ? .owner : base
        }
        switch spec.widens {
        case .none:
            return (false, .none)
        case .add, .remove:
            let prev = before as? [String] ?? []
            let next = after as? [String] ?? []
            if spec.emptyWidens {
                if prev.isEmpty { return (false, .none) }
                if next.isEmpty { return (true, spec.gate) }
            }
            let prevSet = Set(prev)
            let nextSet = Set(next)
            let exceptions = Set(spec.widensExceptions)
            var wideningItems: [String] = []
            for item in nextSet where !prevSet.contains(item) {
                let isAdd = spec.widens == .add
                if (isAdd && !exceptions.contains(item)) || (!isAdd && exceptions.contains(item)) {
                    wideningItems.append(item)
                }
            }
            for item in prevSet where !nextSet.contains(item) {
                let isRemove = spec.widens == .remove
                if (isRemove && !exceptions.contains(item)) || (!isRemove && exceptions.contains(item)) {
                    wideningItems.append(item)
                }
            }
            if wideningItems.isEmpty { return (false, .none) }
            let hitsOwner = wideningItems.contains { item in
                spec.ownerValues.contains(.string(item))
            }
            return (true, upgrade(spec.gate, owner: hitsOwner))
        case .up, .down:
            guard let b = before as? NSNumber, CFGetTypeID(b) != CFBooleanGetTypeID(),
                let a = after as? NSNumber, CFGetTypeID(a) != CFBooleanGetTypeID()
            else { return (false, .none) }
            let widened = spec.widens == .up ? a.intValue > b.intValue : a.intValue < b.intValue
            if !widened { return (false, .none) }
            let hitsOwner = spec.ownerValues.contains(.int(a.intValue))
            return (true, upgrade(spec.gate, owner: hitsOwner))
        case .boolTrue, .boolFalse:
            guard let b = before as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID(),
                let a = after as? NSNumber, CFGetTypeID(a) == CFBooleanGetTypeID()
            else { return (false, .none) }
            let target = spec.widens == .boolTrue
            let widened = b.boolValue != a.boolValue && a.boolValue == target
            return (widened, widened ? spec.gate : .none)
        case .set:
            if after == nil || after is NSNull { return (false, .none) }
            let bStr = before as? String
            let aStr = after as? String
            let widened = bStr != aStr
            if !widened { return (false, .none) }
            let hitsOwner = aStr.map { spec.ownerValues.contains(.string($0)) } ?? false
            return (true, upgrade(spec.gate, owner: hitsOwner))
        case .order(let order):
            guard let b = before as? String, let a = after as? String,
                let fromIdx = order.firstIndex(of: b), let toIdx = order.firstIndex(of: a),
                toIdx > fromIdx
            else { return (false, .none) }
            let hitsOwner = spec.ownerValues.contains(.string(a))
            return (true, upgrade(spec.gate, owner: hitsOwner))
        }
    }
}
