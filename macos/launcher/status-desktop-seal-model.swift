// Pure model for the HMAC-SHA-256 seal on desktop app permission settings
// (RFC 0025 sections 2.3 and 3.4). No Keychain IO, no file IO and no AppKit.
//
// SECURITY:
// - Any approved text editor can open daemon-settings.json and edit it, or
//   restore an older W3/W6 backup sitting beside it.
// - `desktopListsSeal` authenticates the canonical form of `desktopListsGeneration`,
//   `desktopAlwaysAllow` (including signer `teamId`), `desktopPermaban`, `desktopApp`,
//   `axTreeApps`, and the full normalized v2 `settings` map under
//   `browxai-desktop-lists-seal-v4` using a 256-bit key held in a login-keychain
//   item whose SecAccess ACL names ONLY Browxai's own designated requirement.
// - `capabilities` stays outside `desktopListsSeal` in P4 because existing
//   capability toggle writes (`status-capability-toggle-io.swift`) still go
//   through `writeDaemonSettings` (unsealed v1/v2 writer) until Settings UI
//   unification; sealing `capabilities` before that migration would invalidate
//   the desktop lists seal on every capability toggle.
// - Monotonic generation defense: `desktopListsGeneration` (>= 1) is stored in
//   both the sealed file and `DesktopSealKeychainRecord`. Replaying any older
//   sealed file or backup with `file.generation < record.generation` fails closed
//   with `.staleGeneration` (zero file allows; all bans still apply).
// - Every failure mode (missing/malformed/mismatched seal, missing/stale
//   generation, missing key, locked/unreadable keychain, untrusted keychain ACL,
//   or unsealed v1 downgrade while a keychain key exists) MUST fail closed on
//   allows while STILL enforcing file bans, keychain-mirrored last-good bans,
//   inherited env bans, and built-in bans.

import CryptoKit
import Foundation

// MARK: - Constants

let desktopSealKeyBytes = 32
let desktopSealHMACBytes = 32
let desktopSealDomainSeparator = "browxai-desktop-lists-seal-v4"
let desktopSealKCVPrefix = "browxai-desktop-seal-kcv-v1:"
let desktopSealKeychainRecordVersion = 1
let desktopSealKeychainService = "com.kalebtec.browxai.desktop-lists-seal"
let desktopSealKeychainAccount = "desktop-lists-seal-v1"
let desktopSealUntrustedACLCode = "untrusted-keychain-acl"

// MARK: - Canonical encoding & HMAC-SHA-256

/// Canonical byte representation of `desktopListsGeneration`, `desktopAlwaysAllow`
/// (including `teamId`), `desktopPermaban`, `desktopApp`, `axTreeApps`, and normalized
/// `settings` covered by `desktopListsSeal` (`browxai-desktop-lists-seal-v4`, RFC 0023 / RFC 0025).
///
/// SECURITY: Preserves exact entry order, exact id case, `added`, `via`, `teamId`,
/// `desktopApp`, `axTreeApps`, sorted `settings` entries with typed JSON literals,
/// and absent-vs-empty distinction so editing any field, swapping `teamId`, promoting
/// `via: migrated` to `via: prompt`, moving a sealed allow into `axTreeApps` or
/// `desktop.axEnhancedApps`, injecting or altering any `settings.*` entry, deleting a
/// ban, replaying an older generation, or reordering entries invalidates the HMAC.
func canonicalDesktopListsPayload(
    generation: UInt64,
    allow: [DesktopAlwaysAllowEntry]?,
    ban: [DesktopPermabanEntry]?,
    desktopApp: String? = nil,
    axTreeApps: [String]? = nil,
    settings: [String: SettingValue]? = nil
) -> Data {
    var lines: [String] = [
        desktopSealDomainSeparator,
        "gen:\(generation)",
    ]
    if let allow = allow {
        lines.append("allow:\(allow.count)")
        for entry in allow {
            lines.append("\(entry.id)\t\(entry.added)\t\(entry.via.rawValue)\t\(entry.teamId ?? "")")
        }
    } else {
        lines.append("allow:absent")
    }
    if let ban = ban {
        lines.append("ban:\(ban.count)")
        for entry in ban {
            lines.append("\(entry.id)\t\(entry.added)")
        }
    } else {
        lines.append("ban:absent")
    }
    if let desktopApp = desktopApp {
        lines.append("default:\(desktopApp)")
    } else {
        lines.append("default:absent")
    }
    if let axTreeApps = axTreeApps {
        lines.append("axTree:\(axTreeApps.count)")
        for id in axTreeApps {
            lines.append(id)
        }
    } else {
        lines.append("axTree:absent")
    }
    if let settings = settings {
        let keys = settings.keys.sorted()
        lines.append("settings:\(keys.count)")
        for id in keys {
            lines.append("\(id)\t\(jsonEncodeSettingValue(settings[id]!))")
        }
    } else {
        lines.append("settings:absent")
    }
    return Data((lines.joined(separator: "\n") + "\n").utf8)
}

/// Strict Base64 decode of an exact fixed-length byte sequence: refuses
/// whitespace, non-canonical padding, and any byte count other than `expectedLength`.
func decodeStrictBase64Bytes(_ raw: String, expectedLength: Int) -> Data? {
    guard !raw.isEmpty,
        let decoded = Data(base64Encoded: raw, options: []),
        decoded.count == expectedLength,
        decoded.base64EncodedString() == raw
    else { return nil }
    return decoded
}

/// Constant-time comparison for fixed-length authentication tags and digests.
func constantTimeEqual(_ a: Data, _ b: Data) -> Bool {
    guard a.count == b.count else { return false }
    var diff: UInt8 = 0
    for (x, y) in zip(a, b) {
        diff |= x ^ y
    }
    return diff == 0
}

/// Compute `SHA256("browxai-desktop-seal-kcv-v1:" + key)` as canonical Base64,
/// or nil when `key` is not `desktopSealKeyBytes` (32 bytes).
func desktopSealKeyCheckValue(key: Data) -> String? {
    guard key.count == desktopSealKeyBytes else { return nil }
    var input = Data(desktopSealKCVPrefix.utf8)
    input.append(key)
    return Data(SHA256.hash(data: input)).base64EncodedString()
}

/// Compute the Base64-encoded HMAC-SHA-256 seal over the canonical desktop
/// permission and settings payload, or nil when `key` is not 32 bytes or `generation < 1`.
func computeDesktopListsSeal(
    generation: UInt64,
    allow: [DesktopAlwaysAllowEntry]?,
    ban: [DesktopPermabanEntry]?,
    desktopApp: String? = nil,
    axTreeApps: [String]? = nil,
    settings: [String: SettingValue]? = nil,
    key: Data
) -> String? {
    guard key.count == desktopSealKeyBytes, generation >= 1, generation <= maxDesktopListsGeneration else {
        return nil
    }
    let payload = canonicalDesktopListsPayload(
        generation: generation, allow: allow, ban: ban,
        desktopApp: desktopApp, axTreeApps: axTreeApps, settings: settings)
    let mac = HMAC<SHA256>.authenticationCode(for: payload, using: SymmetricKey(data: key))
    return Data(mac).base64EncodedString()
}

// MARK: - Keychain ACL verification (pure model)

/// One decoded `SecACL` entry inspected from a file-keychain item's `SecAccess`.
struct KeychainACLEntry: Equatable {
    /// Authorization names (e.g. `ACLAuthorizationDecrypt`, `ACLAuthorizationChangeACL`).
    let authorizations: [String]
    /// Serialized `SecTrustedApplication` blobs. `nil` means wildcard (ANY app trusted).
    let trustedApplications: [Data]?
    /// Raw `SecKeychainPromptSelector` bits (`0` = standard trusted-app check only).
    let promptSelectorRaw: UInt32
}

private let sensitiveReadACLAuthorizations: Set<String> = [
    "ACLAuthorizationDecrypt",
    "ACLAuthorizationExportClear",
    "ACLAuthorizationExportWrapped",
    "ACLAuthorizationAny",
]

private let sensitiveModifyACLAuthorizations: Set<String> = [
    "ACLAuthorizationChangeACL",
    "ACLAuthorizationChangeOwner",
]

/// Verify that a file-keychain item's ACL list trusts ONLY Browxai's own
/// designated requirement (`expectedSelfAppData`).
///
/// SECURITY: Defends against same-user pre-seeding on the legacy file keychain
/// where another process calls `SecItemAdd` first with an open or foreign ACL.
/// - Requires at least one decrypt/any ACL entry.
/// - Every read/decrypt/export/any ACL entry must have a non-nil, non-empty
///   `trustedApplications` list whose ONLY blob equals `expectedSelfAppData`,
///   and `promptSelectorRaw == 0` (no open/unsigned/invalid bypass flags).
/// - Every change-ACL / change-owner entry must have non-nil `trustedApplications`
///   containing zero foreign apps (empty `[]` or `[expectedSelfAppData]` only).
func isKeychainACLListTrusted(_ entries: [KeychainACLEntry], expectedSelfAppData: Data) -> Bool {
    guard !expectedSelfAppData.isEmpty, !entries.isEmpty else { return false }
    var sawDecryptACL = false
    for entry in entries {
        let authSet = Set(entry.authorizations)
        if !authSet.isDisjoint(with: sensitiveReadACLAuthorizations) {
            if authSet.contains("ACLAuthorizationDecrypt") || authSet.contains("ACLAuthorizationAny") {
                sawDecryptACL = true
            }
            guard entry.promptSelectorRaw == 0,
                let apps = entry.trustedApplications,
                !apps.isEmpty,
                apps.allSatisfy({ $0 == expectedSelfAppData })
            else { return false }
        }
        if !authSet.isDisjoint(with: sensitiveModifyACLAuthorizations) {
            guard entry.promptSelectorRaw == 0,
                let apps = entry.trustedApplications,
                apps.allSatisfy({ $0 == expectedSelfAppData })
            else { return false }
        }
    }
    return sawDecryptACL
}

/// Candidate file paths for the user's login keychain, in preference order.
///
/// SECURITY: Keychain lookup, update, delete and add pin explicitly to the
/// user's login keychain instead of trusting the mutable default keychain or
/// keychain search list.
func loginKeychainCandidatePaths(home: String) -> [String] {
    let trimmed = home.hasSuffix("/") ? String(home.dropLast()) : home
    return [
        "\(trimmed)/Library/Keychains/login.keychain-db",
        "\(trimmed)/Library/Keychains/login.keychain",
    ]
}

// MARK: - Keychain record (key + KCV + generation + mirrored last-good bans)

/// Payload stored inside the login-keychain item bound to Browxai's designated
/// requirement (RFC 0025 sections 2.3 and 3.4). Holds the 256-bit HMAC key, its
/// `keyCheckValue`, the monotonic `generation` counter, and a mirror of the
/// last-good person Permaban list so tampering with, replaying, or deleting
/// daemon-settings.json can never widen allows or erase a person's bans.
struct DesktopSealKeychainRecord: Equatable {
    let key: Data
    let generation: UInt64
    let lastGoodPermaban: [String]

    init(key: Data, generation: UInt64 = 1, lastGoodPermaban: [String]) {
        self.key = key
        self.generation = generation
        self.lastGoodPermaban = lastGoodPermaban
    }

    var keyCheckValue: String? {
        desktopSealKeyCheckValue(key: key)
    }
}

private let desktopSealKeychainRecordKeys: Set<String> = [
    "version", "key", "keyCheckValue", "generation", "lastGoodPermaban",
]

/// Encode a keychain seal record as strict JSON, or nil when the key length,
/// generation counter, or any mirrored ban entry is invalid.
func encodeDesktopSealKeychainRecord(_ record: DesktopSealKeychainRecord) -> Data? {
    guard let kcv = desktopSealKeyCheckValue(key: record.key),
        record.generation >= 1,
        record.generation <= maxDesktopListsGeneration,
        record.lastGoodPermaban.count <= maxDesktopListEntries,
        validateDesktopEntries(record.lastGoodPermaban).allSatisfy({ $0 == .valid })
    else { return nil }
    let keyLiteral = jsonStringLiteral(record.key.base64EncodedString())
    let kcvLiteral = jsonStringLiteral(kcv)
    let bansLiteral = jsonStringArray(record.lastGoodPermaban)
    let text = "{\"version\":\(desktopSealKeychainRecordVersion),\"key\":\(keyLiteral),\"keyCheckValue\":\(kcvLiteral),\"generation\":\(record.generation),\"lastGoodPermaban\":\(bansLiteral)}"
    return Data(text.utf8)
}

/// Parse a keychain seal record strictly, verifying `keyCheckValue` and
/// `generation >= 1`. Returns nil on any error (fail closed).
func parseDesktopSealKeychainRecord(_ data: Data) -> DesktopSealKeychainRecord? {
    guard let value = parseJSONValue(data), !hasDuplicateJSONObjectKeys(data),
        let root = value as? [String: Any],
        Set(root.keys) == desktopSealKeychainRecordKeys,
        let versionNum = root["version"] as? NSNumber, !isJSONBool(versionNum),
        versionNum.doubleValue == Double(desktopSealKeychainRecordVersion),
        let keyRaw = root["key"].flatMap(jsonString),
        let key = decodeStrictBase64Bytes(keyRaw, expectedLength: desktopSealKeyBytes),
        let kcvRaw = root["keyCheckValue"].flatMap(jsonString),
        let kcvBytes = decodeStrictBase64Bytes(kcvRaw, expectedLength: desktopSealHMACBytes),
        let expectedKCVRaw = desktopSealKeyCheckValue(key: key),
        let expectedKCVBytes = decodeStrictBase64Bytes(expectedKCVRaw, expectedLength: desktopSealHMACBytes),
        constantTimeEqual(kcvBytes, expectedKCVBytes),
        let genNum = root["generation"] as? NSNumber, !isJSONBool(genNum),
        genNum.doubleValue.isFinite, genNum.doubleValue >= 1,
        genNum.doubleValue <= Double(maxDesktopListsGeneration),
        genNum.doubleValue == floor(genNum.doubleValue),
        let rawBans = root["lastGoodPermaban"] as? [Any]
    else { return nil }
    var bans: [String] = []
    for item in rawBans {
        guard let id = jsonString(item) else { return nil }
        bans.append(id)
    }
    guard bans.count <= maxDesktopListEntries,
        validateDesktopEntries(bans).allSatisfy({ $0 == .valid })
    else { return nil }
    return DesktopSealKeychainRecord(
        key: key, generation: UInt64(genNum.doubleValue), lastGoodPermaban: bans)
}

// MARK: - Keychain read state & seal verification

enum DesktopSealKeychainRead: Equatable {
    /// Keychain item exists, passed ACL inspection, and parsed cleanly.
    case present(DesktopSealKeychainRecord)
    /// No keychain item exists yet (`errSecItemNotFound`).
    case missing
    /// Login keychain is locked or interactive auth would be required.
    case locked
    /// Keychain returned another error, failed ACL inspection, or stored invalid bytes.
    case unreadable(String)

    /// Mirrored last-good person permabans when the keychain record is readable.
    var mirroredPermaban: [String] {
        if case .present(let record) = self { return record.lastGoodPermaban }
        return []
    }
}

enum DesktopSealFailureReason: String, CaseIterable, Equatable {
    case sealMissing = "seal-missing"
    case sealMalformed = "seal-malformed"
    case sealMismatch = "seal-mismatch"
    case generationMissing = "generation-missing"
    case staleGeneration = "stale-generation"
    case keyMissing = "key-missing"
    case keychainLocked = "keychain-locked"
    case keychainUnreadable = "keychain-unreadable"
    case unsealedLegacyDowngrade = "unsealed-legacy-downgrade"
}

enum DesktopSealVerification: Equatable {
    /// Valid HMAC-SHA-256 seal and current generation on a version 2 settings file.
    case verified
    /// Settings file carries no desktop permission keys that require a seal.
    case noAllowsToSeal
    /// Legacy version 1 file with `desktopApps` on a Mac with no seal key yet.
    case legacyUnmigratedV1
    /// Seal or generation check failed: file allows MUST be dropped; bans still apply.
    case failed(DesktopSealFailureReason)

    /// True only when file-sourced allows may be handed off to the daemon.
    var allowsFileDesktopAllows: Bool {
        switch self {
        case .verified, .noAllowsToSeal, .legacyUnmigratedV1: return true
        case .failed: return false
        }
    }
}

/// Settable app- and device-target identifiers that select which mobile
/// application binary or connected handset a session targets even when
/// `kind` is `operational`.
private let sealedTargetSettingIds: Set<String> = [
    "phones.iosAppId",
    "phones.androidAppId",
    "phones.iosDevice",
    "phones.androidAppSerial",
    "attach.androidSerial",
]

/// True when handing off or sealing `spec` with `value` requires a verified HMAC seal.
/// Purely operational settings (`type` not path/url/map/structured list, `widens == .none`,
/// `gate == .none`, non-widening, non-path, non-secret-adjacent, non-app-target) and
/// purely restrictive/strictest narrowing values (such as
/// `credentials.requireMaskedInput = true`) do not widen posture and may still apply
/// when the seal fails; every widening, secret-adjacent, path, URL, map, structured list,
/// app-target, fail-closed, or gated setting is dropped unless the seal is `.verified`.
func settingRequiresVerifiedSeal(spec: SettingSpec, value: SettingValue) -> Bool {
    if spec.kind.contains(.narrowing), let strict = strictestSettingValue(for: spec), value == strict {
        return false
    }
    switch spec.type {
    case .path, .url, .map, .bundleIdList, .originList, .schemeList, .nameList:
        return true
    case .bool, .int, .string, .enum, .list:
        break
    }
    if sealedTargetSettingIds.contains(spec.id) {
        return true
    }
    if spec.kind.contains(.widening) || spec.kind.contains(.path)
        || spec.kind.contains(.secretAdjacent) || spec.kind.contains(.secret)
        || spec.onInvalid == .failClosed || spec.widens != .none
        || spec.emptyWidens || spec.gate != .none
    {
        return true
    }
    return false
}

/// True when a version 2 settings object contains any sealed desktop permission,
/// seal metadata, or non-empty `settings` map.
func hasV2SealedDesktopFields(_ settings: DaemonSettings) -> Bool {
    settings.desktopAlwaysAllow != nil || settings.desktopPermaban != nil
        || settings.desktopApp != nil || settings.axTreeApps != nil
        || settings.desktopListsGeneration != nil || settings.desktopListsSeal != nil
        || !settings.settings.isEmpty
}

/// Verify `desktopListsSeal` and `desktopListsGeneration` against `settings` and
/// `keychain` (RFC 0025 sections 2.3 and 3.4). Pure and fail-closed.
func verifyDesktopListsSeal(
    settings: DaemonSettings,
    keychain: DesktopSealKeychainRead
) -> DesktopSealVerification {
    if settings.version == daemonSettingsVersion {
        guard let legacyApps = settings.desktopApps, !legacyApps.isEmpty else {
            return .noAllowsToSeal
        }
        // SECURITY: Once a keychain seal key exists (or if the keychain is locked
        // or unreadable), an unsealed v1 `desktopApps` file is treated as a
        // downgrade attempt and fails closed.
        switch keychain {
        case .missing: return .legacyUnmigratedV1
        case .present: return .failed(.unsealedLegacyDowngrade)
        case .locked: return .failed(.keychainLocked)
        case .unreadable: return .failed(.keychainUnreadable)
        }
    }

    // Version 2 settings file: any desktop permission or seal field requires a
    // verified keychain record, valid generation >= record.generation, and HMAC.
    guard hasV2SealedDesktopFields(settings) else { return .noAllowsToSeal }

    switch keychain {
    case .locked:
        return .failed(.keychainLocked)
    case .unreadable:
        return .failed(.keychainUnreadable)
    case .missing:
        return .failed(.keyMissing)
    case .present(let record):
        guard let fileGen = settings.desktopListsGeneration, fileGen >= 1 else {
            return .failed(.generationMissing)
        }
        // SECURITY: Reject any replayed older file or W3/W6 backup.
        if fileGen < record.generation {
            return .failed(.staleGeneration)
        }
        guard let seal = settings.desktopListsSeal else {
            return .failed(.sealMissing)
        }
        guard let sealBytes = decodeStrictBase64Bytes(seal, expectedLength: desktopSealHMACBytes) else {
            return .failed(.sealMalformed)
        }
        let payload = canonicalDesktopListsPayload(
            generation: fileGen,
            allow: settings.desktopAlwaysAllow,
            ban: settings.desktopPermaban,
            desktopApp: settings.desktopApp,
            axTreeApps: settings.axTreeApps,
            settings: settings.settings.isEmpty ? nil : settings.settings)
        let expected = Data(
            HMAC<SHA256>.authenticationCode(for: payload, using: SymmetricKey(data: record.key)))
        return constantTimeEqual(sealBytes, expected) ? .verified : .failed(.sealMismatch)
    }
}

// MARK: - Sealing settings for write

/// Strip any desktop allow (`desktopAlwaysAllow`, `desktopApp`, `axTreeApps`)
/// or widening/sensitive `settings.*` entry from `migrated` that did not come
/// from a verified prior on-disk file OR an explicit owner-authorized change
/// on this write call.
///
/// SECURITY: Ensures an unrelated save (or adding one entry to a list setting)
/// can never bless editor-tampered or unverified allows or widening settings after
/// seal mismatch, `key-missing`, `stale-generation`, or `replaceUntrusted`:
/// - `authorizedSettings`: exact owner-authorized value for a setting id (taken
///   directly, never blending untrusted disk entries).
/// - `authorizedSettingListEntries`: per-entry authorization for list settings
///   (merges ONLY verified prior entries + explicitly authorized entries, so a
///   tampered list entry on disk is stripped even when the owner adds a new entry).
func sanitizeDesktopAllowsForSealedWrite(
    _ migrated: DaemonSettings,
    verifiedPriorAllows: [String: DesktopAlwaysAllowEntry],
    verifiedPriorDesktopApp: String?,
    verifiedPriorAxTree: Set<String>,
    verifiedPriorSettings: [String: SettingValue] = [:],
    authorizedAllowIds: Set<String> = [],
    authorizedDesktopApp: String? = nil,
    authorizedAxTreeApps: Set<String> = [],
    authorizedSettings: [String: SettingValue] = [:],
    authorizedSettingListEntries: [String: Set<String>] = [:]
) -> DaemonSettings {
    let authorizedAllowLower = Set(authorizedAllowIds.map { $0.lowercased() })
    let authorizedDesktopAppLower = authorizedDesktopApp?.lowercased()
    let authorizedAxTreeLower = Set(authorizedAxTreeApps.map { $0.lowercased() })
    let priorDesktopAppLower = verifiedPriorDesktopApp?.lowercased()
    let priorAxTreeLower = Set(verifiedPriorAxTree.map { $0.lowercased() })

    var out = migrated
    if let allow = out.desktopAlwaysAllow {
        var kept: [DesktopAlwaysAllowEntry] = []
        for entry in allow {
            let key = entry.id.lowercased()
            if authorizedAllowLower.contains(key) {
                kept.append(entry)
            } else if let priorEntry = verifiedPriorAllows[key] {
                kept.append(priorEntry)
            }
        }
        out.desktopAlwaysAllow = kept
    }

    let finalAllowedLower = Set((out.desktopAlwaysAllow ?? []).map { $0.id.lowercased() })

    if let desktopApp = out.desktopApp {
        let key = desktopApp.lowercased()
        let allowedAsDefault =
            finalAllowedLower.contains(key)
            && (key == authorizedDesktopAppLower || key == priorDesktopAppLower)
        if !allowedAsDefault {
            out.desktopApp = nil
        }
    }

    if let axTree = out.axTreeApps {
        let keptAx = axTree.filter { id in
            let key = id.lowercased()
            return finalAllowedLower.contains(key)
                && (authorizedAxTreeLower.contains(key) || priorAxTreeLower.contains(key))
        }
        out.axTreeApps = (keptAx.isEmpty && !axTree.isEmpty) ? nil : keptAx
    }

    let finalAxTreeLower = Set((out.axTreeApps ?? []).map { $0.lowercased() })
    let allSettingIds = Set(out.settings.keys)
        .union(authorizedSettings.keys)
        .union(authorizedSettingListEntries.keys)
        .sorted()
    if !allSettingIds.isEmpty {
        var sanitizedSettings: [String: SettingValue] = [:]
        for id in allSettingIds {
            guard let spec = settingSpec(id: id) else { continue }
            if let exactAuthorized = authorizedSettings[id] {
                sanitizedSettings[id] = exactAuthorized
                continue
            }
            if let authorizedItems = authorizedSettingListEntries[id] {
                let caseInsensitive = spec.type == .bundleIdList
                let norm: (String) -> String = { caseInsensitive ? $0.lowercased() : $0 }
                let authorizedNorm = Set(authorizedItems.map(norm))
                var priorNorm = Set<String>()
                if case .stringList(let priorList) = verifiedPriorSettings[id] {
                    priorNorm = Set(priorList.map(norm))
                }
                if case .stringList(let candidate) = out.settings[id] {
                    let kept = candidate.filter { item in
                        let k = norm(item)
                        return authorizedNorm.contains(k) || priorNorm.contains(k)
                    }
                    if !kept.isEmpty || candidate.isEmpty {
                        sanitizedSettings[id] = .stringList(kept)
                    } else if let priorVal = verifiedPriorSettings[id] {
                        sanitizedSettings[id] = priorVal
                    }
                } else if !authorizedItems.isEmpty {
                    var merged: [String] = []
                    var seen = Set<String>()
                    if case .stringList(let priorList) = verifiedPriorSettings[id] {
                        for item in priorList where seen.insert(norm(item)).inserted {
                            merged.append(item)
                        }
                    }
                    for item in authorizedItems.sorted() where seen.insert(norm(item)).inserted {
                        merged.append(item)
                    }
                    sanitizedSettings[id] = .stringList(merged)
                }
                continue
            }
            guard let val = out.settings[id] else { continue }
            if settingRequiresVerifiedSeal(spec: spec, value: val) {
                if verifiedPriorSettings[id] == val {
                    sanitizedSettings[id] = val
                } else if let priorVal = verifiedPriorSettings[id] {
                    sanitizedSettings[id] = priorVal
                }
            } else {
                sanitizedSettings[id] = val
            }
        }
        if case .stringList(let enhanced) = sanitizedSettings["desktop.axEnhancedApps"] {
            let keptEnhanced = enhanced.filter { entry in
                let lower = entry.lowercased()
                return finalAllowedLower.contains(lower) && finalAxTreeLower.contains(lower)
            }
            if keptEnhanced.isEmpty && !enhanced.isEmpty {
                sanitizedSettings.removeValue(forKey: "desktop.axEnhancedApps")
            } else {
                sanitizedSettings["desktop.axEnhancedApps"] = .stringList(keptEnhanced)
            }
        }
        out.settings = sanitizedSettings
    }

    return out
}

enum DesktopSealError: Error, Equatable {
    case invalidKeyLength
    case invalidGeneration
    case invalidSettings(DaemonSettingsError)
}

/// Attach `desktopListsGeneration` and a fresh HMAC-SHA-256 `desktopListsSeal`
/// to a version 2 `DaemonSettings` and validate that the resulting document
/// round-trips through `encodeDaemonSettings`.
func sealDaemonSettings(
    _ settings: DaemonSettings,
    key: Data,
    generation: UInt64
) -> Result<DaemonSettings, DesktopSealError> {
    guard key.count == desktopSealKeyBytes else { return .failure(.invalidKeyLength) }
    guard generation >= 1, generation <= maxDesktopListsGeneration else {
        return .failure(.invalidGeneration)
    }
    guard settings.version == daemonSettingsVersionV2, settings.desktopApps == nil else {
        return .failure(.invalidSettings(.invalidFile))
    }
    var sealed = settings
    let needsSeal =
        sealed.desktopAlwaysAllow != nil || sealed.desktopPermaban != nil
        || sealed.desktopApp != nil || sealed.axTreeApps != nil
        || !sealed.settings.isEmpty
    if needsSeal {
        guard let tag = computeDesktopListsSeal(
            generation: generation,
            allow: sealed.desktopAlwaysAllow,
            ban: sealed.desktopPermaban,
            desktopApp: sealed.desktopApp,
            axTreeApps: sealed.axTreeApps,
            settings: sealed.settings.isEmpty ? nil : sealed.settings,
            key: key)
        else { return .failure(.invalidKeyLength) }
        sealed.desktopListsGeneration = generation
        sealed.desktopListsSeal = tag
    } else {
        sealed.desktopListsGeneration = nil
        sealed.desktopListsSeal = nil
    }
    switch encodeDaemonSettings(sealed) {
    case .failure(let err): return .failure(.invalidSettings(err))
    case .success: return .success(sealed)
    }
}
