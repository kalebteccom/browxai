// Pure model for the HMAC-SHA-256 seal on desktop app permission lists
// (RFC 0025 sections 2.3 and 3.4). No Keychain IO, no file IO and no AppKit.
//
// SECURITY: Any approved text editor can open daemon-settings.json and edit it.
// `desktopListsSeal` authenticates the canonical form of both `desktopAlwaysAllow`
// and `desktopPermaban` using a 256-bit key held in a login-keychain item whose
// access list names only Browxai's designated requirement. A missing, malformed,
// or mismatched seal, or a missing/locked/unreadable keychain item, MUST fail
// closed on allows (zero file allows) while STILL enforcing file bans, the
// keychain's mirrored last-good ban list, inherited env bans, and built-in bans.

import CryptoKit
import Foundation

// MARK: - Constants

let desktopSealKeyBytes = 32
let desktopSealHMACBytes = 32
let desktopSealDomainSeparator = "browxai-desktop-lists-seal-v1"
let desktopSealKeychainRecordVersion = 1
let desktopSealKeychainService = "com.kalebtec.browxai.desktop-lists-seal"
let desktopSealKeychainAccount = "desktop-lists-seal-v1"

// MARK: - Canonical encoding & HMAC-SHA-256

/// Canonical byte representation of `desktopAlwaysAllow` and `desktopPermaban`
/// covered by `desktopListsSeal` (RFC 0025 section 2.3).
///
/// SECURITY: Preserves exact entry order, exact id case, `added`, `via`, and
/// absent-vs-empty distinction so editing any field, promoting `via: migrated`
/// to `via: prompt`, deleting a ban, or reordering entries invalidates the HMAC.
func canonicalDesktopListsPayload(
    allow: [DesktopAlwaysAllowEntry]?,
    ban: [DesktopPermabanEntry]?
) -> Data {
    var lines: [String] = [desktopSealDomainSeparator]
    if let allow = allow {
        lines.append("allow:\(allow.count)")
        for entry in allow {
            lines.append("\(entry.id)\t\(entry.added)\t\(entry.via.rawValue)")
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

/// Constant-time comparison for fixed-length authentication tags.
func constantTimeEqual(_ a: Data, _ b: Data) -> Bool {
    guard a.count == b.count else { return false }
    var diff: UInt8 = 0
    for (x, y) in zip(a, b) {
        diff |= x ^ y
    }
    return diff == 0
}

/// Compute the Base64-encoded HMAC-SHA-256 seal over both lists, or nil when
/// `key` is not exactly `desktopSealKeyBytes` (32 bytes).
func computeDesktopListsSeal(
    allow: [DesktopAlwaysAllowEntry]?,
    ban: [DesktopPermabanEntry]?,
    key: Data
) -> String? {
    guard key.count == desktopSealKeyBytes else { return nil }
    let payload = canonicalDesktopListsPayload(allow: allow, ban: ban)
    let mac = HMAC<SHA256>.authenticationCode(for: payload, using: SymmetricKey(data: key))
    return Data(mac).base64EncodedString()
}

// MARK: - Keychain record (key + mirrored last-good bans)

/// Payload stored inside the login-keychain item bound to Browxai's designated
/// requirement (RFC 0025 sections 2.3 and 3.4). Mirrors the last-good person
/// Permaban list alongside the 256-bit seal key so tampering with or deleting
/// daemon-settings.json cannot erase a person's bans.
struct DesktopSealKeychainRecord: Equatable {
    let key: Data
    let lastGoodPermaban: [String]
}

private let desktopSealKeychainRecordKeys: Set<String> = [
    "version", "key", "lastGoodPermaban",
]

/// Encode a keychain seal record as strict JSON, or nil when the key length or
/// any mirrored ban entry is invalid.
func encodeDesktopSealKeychainRecord(_ record: DesktopSealKeychainRecord) -> Data? {
    guard record.key.count == desktopSealKeyBytes,
        record.lastGoodPermaban.count <= maxDesktopListEntries,
        validateDesktopEntries(record.lastGoodPermaban).allSatisfy({ $0 == .valid })
    else { return nil }
    let keyLiteral = jsonStringLiteral(record.key.base64EncodedString())
    let bansLiteral = jsonStringArray(record.lastGoodPermaban)
    let text = "{\"version\":\(desktopSealKeychainRecordVersion),\"key\":\(keyLiteral),\"lastGoodPermaban\":\(bansLiteral)}"
    return Data(text.utf8)
}

/// Parse a keychain seal record strictly. Returns nil on any syntax, version,
/// key length, unknown key, duplicate key, or invalid ban entry (fail closed).
func parseDesktopSealKeychainRecord(_ data: Data) -> DesktopSealKeychainRecord? {
    guard let value = parseJSONValue(data), !hasDuplicateJSONObjectKeys(data),
        let root = value as? [String: Any],
        Set(root.keys) == desktopSealKeychainRecordKeys,
        let versionNum = root["version"] as? NSNumber, !isJSONBool(versionNum),
        versionNum.doubleValue == Double(desktopSealKeychainRecordVersion),
        let keyRaw = root["key"].flatMap(jsonString),
        let key = decodeStrictBase64Bytes(keyRaw, expectedLength: desktopSealKeyBytes),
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
    return DesktopSealKeychainRecord(key: key, lastGoodPermaban: bans)
}

// MARK: - Keychain read state & seal verification

enum DesktopSealKeychainRead: Equatable {
    /// Keychain item exists and parsed cleanly.
    case present(DesktopSealKeychainRecord)
    /// No keychain item exists yet (`errSecItemNotFound`).
    case missing
    /// Login keychain is locked (`errSecInteractionNotAllowed` / `errSecAuthFailed`).
    case locked
    /// Keychain returned another error or stored bytes failed validation.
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
    case keyMissing = "key-missing"
    case keychainLocked = "keychain-locked"
    case keychainUnreadable = "keychain-unreadable"
    case unsealedLegacyDowngrade = "unsealed-legacy-downgrade"
}

enum DesktopSealVerification: Equatable {
    /// Valid HMAC-SHA-256 seal on a version 2 settings file.
    case verified
    /// Settings file carries no desktop allow or ban lists that require a seal.
    case noAllowsToSeal
    /// Legacy version 1 file with `desktopApps` on a Mac with no seal key yet.
    case legacyUnmigratedV1
    /// Seal check failed: file allows MUST be dropped; bans still apply.
    case failed(DesktopSealFailureReason)

    /// True only when file-sourced allows may be handed off to the daemon.
    var allowsFileDesktopAllows: Bool {
        switch self {
        case .verified, .noAllowsToSeal, .legacyUnmigratedV1: return true
        case .failed: return false
        }
    }
}

/// Verify `desktopListsSeal` against `settings` and `keychain` (RFC 0025
/// sections 2.3 and 3.4). Pure and fail-closed.
func verifyDesktopListsSeal(
    settings: DaemonSettings,
    keychain: DesktopSealKeychainRead
) -> DesktopSealVerification {
    if settings.version == daemonSettingsVersion {
        guard let legacyApps = settings.desktopApps, !legacyApps.isEmpty else {
            return .noAllowsToSeal
        }
        // SECURITY: Once a keychain seal key exists (or if the keychain is locked/
        // unreadable so we cannot rule one out), an unsealed v1 `desktopApps` file
        // is treated as a downgrade attempt and fails closed on allows.
        switch keychain {
        case .missing: return .legacyUnmigratedV1
        case .present: return .failed(.unsealedLegacyDowngrade)
        case .locked: return .failed(.keychainLocked)
        case .unreadable: return .failed(.keychainUnreadable)
        }
    }

    // Version 2 settings file.
    let hasListOrSeal =
        settings.desktopAlwaysAllow != nil || settings.desktopPermaban != nil || settings.desktopListsSeal != nil
    guard hasListOrSeal else { return .noAllowsToSeal }

    switch keychain {
    case .locked:
        return .failed(.keychainLocked)
    case .unreadable:
        return .failed(.keychainUnreadable)
    case .missing:
        return .failed(.keyMissing)
    case .present(let record):
        guard let seal = settings.desktopListsSeal else {
            return .failed(.sealMissing)
        }
        guard let sealBytes = decodeStrictBase64Bytes(seal, expectedLength: desktopSealHMACBytes) else {
            return .failed(.sealMalformed)
        }
        let payload = canonicalDesktopListsPayload(
            allow: settings.desktopAlwaysAllow, ban: settings.desktopPermaban)
        let expected = Data(
            HMAC<SHA256>.authenticationCode(for: payload, using: SymmetricKey(data: record.key)))
        return constantTimeEqual(sealBytes, expected) ? .verified : .failed(.sealMismatch)
    }
}

// MARK: - Sealing settings for write

enum DesktopSealError: Error, Equatable {
    case invalidKeyLength
    case invalidSettings(DaemonSettingsError)
}

/// Attach a fresh HMAC-SHA-256 `desktopListsSeal` to a version 2 `DaemonSettings`
/// and validate that the resulting document round-trips through `encodeDaemonSettings`.
func sealDaemonSettings(
    _ settings: DaemonSettings,
    key: Data
) -> Result<DaemonSettings, DesktopSealError> {
    guard key.count == desktopSealKeyBytes else { return .failure(.invalidKeyLength) }
    guard settings.version == daemonSettingsVersionV2, settings.desktopApps == nil else {
        return .failure(.invalidSettings(.invalidFile))
    }
    var sealed = settings
    let hasLists = sealed.desktopAlwaysAllow != nil || sealed.desktopPermaban != nil
    if hasLists {
        guard let tag = computeDesktopListsSeal(
            allow: sealed.desktopAlwaysAllow, ban: sealed.desktopPermaban, key: key)
        else { return .failure(.invalidKeyLength) }
        sealed.desktopListsSeal = tag
    } else {
        sealed.desktopListsSeal = nil
    }
    switch encodeDaemonSettings(sealed) {
    case .failure(let err): return .failure(.invalidSettings(err))
    case .success: return .success(sealed)
    }
}
