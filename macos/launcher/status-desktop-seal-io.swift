// Thin macOS login-keychain IO and atomic sealed settings writer for RFC 0025
// sections 2.3, 3.1, 3.4 and 3.6.
//
// SECURITY:
// - The 256-bit HMAC key lives in a login-keychain generic password item whose
//   SecAccess list names ONLY this signed executable (`SecTrustedApplicationCreateFromPath(nil, ...)`).
// - `read()` sets `kSecUseAuthenticationUI: kSecUseAuthenticationUIFail` so the
//   login agent never hangs on a keychain unlock prompt and instead fails closed
//   with `.locked` (no file allows, bans still enforced).
// - `writeSealedDaemonSettings` migrates v1 `desktopApps` to v2 `desktopAlwaysAllow`
//   (`via: migrated`), writes through the W1-W8 atomic safe writer (`replaceSettingsFile`),
//   and re-reads + re-parses + verifies the seal after writing (RFC 0025 section 3.6).

import Darwin
import Foundation
import LocalAuthentication
import Security

enum DesktopSealKeychainWriteError: Error, Equatable {
    case invalidRecord
    case keychainLocked
    case keychainWriteFailed(Int32)
}

/// Injectable seam for the desktop lists seal keychain item so self-checks test
/// every failure mode without touching the developer's login keychain.
protocol DesktopSealKeychainStore {
    func read() -> DesktopSealKeychainRead
    func write(_ record: DesktopSealKeychainRecord) -> Result<Void, DesktopSealKeychainWriteError>
}

/// Generate a fresh 256-bit random HMAC key using `SecRandomCopyBytes`.
func generateDesktopSealKey() -> Data? {
    var bytes = [UInt8](repeating: 0, count: desktopSealKeyBytes)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
        return nil
    }
    return Data(bytes)
}

/// Production login-keychain store bound to Browxai's designated requirement.
struct LoginKeychainDesktopSealStore: DesktopSealKeychainStore {
    let service: String
    let account: String

    init(
        service: String = desktopSealKeychainService,
        account: String = desktopSealKeychainAccount
    ) {
        self.service = service
        self.account = account
    }

    func read() -> DesktopSealKeychainRead {
        // SECURITY: Never prompt interactively at daemon launch; fail closed
        // when the login keychain is locked.
        let authContext = LAContext()
        authContext.interactionNotAllowed = true
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
            kSecUseAuthenticationContext as String: authContext,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        switch status {
        case errSecSuccess:
            guard let data = item as? Data, let record = parseDesktopSealKeychainRecord(data) else {
                return .unreadable("invalid-keychain-record")
            }
            return .present(record)
        case errSecItemNotFound:
            return .missing
        case errSecInteractionNotAllowed, errSecAuthFailed:
            return .locked
        default:
            return .unreadable("osstatus-\(status)")
        }
    }

    func write(_ record: DesktopSealKeychainRecord) -> Result<Void, DesktopSealKeychainWriteError> {
        guard let payload = encodeDesktopSealKeychainRecord(record) else {
            return .failure(.invalidRecord)
        }
        let matchQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let updateAttributes: [String: Any] = [
            kSecValueData as String: payload,
        ]
        // Update in place first so an existing item's ACL is preserved atomically.
        let updateStatus = SecItemUpdate(matchQuery as CFDictionary, updateAttributes as CFDictionary)
        if updateStatus == errSecSuccess {
            return .success(())
        }
        if updateStatus == errSecInteractionNotAllowed || updateStatus == errSecAuthFailed {
            return .failure(.keychainLocked)
        }
        if updateStatus != errSecItemNotFound {
            return .failure(.keychainWriteFailed(Int32(updateStatus)))
        }

        // First creation: bind the login-keychain ACL strictly to this signed
        // executable's designated requirement (RFC 0025 section 2.3).
        var trustedApp: SecTrustedApplication?
        let appStatus = SecTrustedApplicationCreateFromPath(nil, &trustedApp)
        guard appStatus == errSecSuccess, let selfApp = trustedApp else {
            return .failure(.keychainWriteFailed(Int32(appStatus)))
        }
        var access: SecAccess?
        let accessStatus = SecAccessCreate(
            "Browxai desktop permissions seal" as CFString,
            [selfApp] as CFArray,
            &access)
        guard accessStatus == errSecSuccess, let itemAccess = access else {
            return .failure(.keychainWriteFailed(Int32(accessStatus)))
        }
        let addQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrLabel as String: "Browxai Desktop Permissions Seal",
            kSecValueData as String: payload,
            kSecAttrAccess as String: itemAccess,
        ]
        let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
        if addStatus == errSecSuccess {
            return .success(())
        }
        if addStatus == errSecInteractionNotAllowed || addStatus == errSecAuthFailed {
            return .failure(.keychainLocked)
        }
        return .failure(.keychainWriteFailed(Int32(addStatus)))
    }
}

/// Write `settings` atomically as a version 2 sealed settings file (RFC 0025
/// sections 2.3, 3.1, 3.3, 3.4 and 3.6):
/// 1. Migrates legacy v1 `desktopApps` entries into `desktopAlwaysAllow` with
///    `via: .migrated` and timestamp `now`.
/// 2. Reads or initializes the 256-bit HMAC key in `keychain`, refusing if the
///    keychain is locked or unreadable.
/// 3. Computes `desktopListsSeal` and updates the keychain's mirrored last-good
///    ban list in crash-safe order (adds before write, removals after verified write).
/// 4. Writes `daemon-settings.json` via W1-W8 `replaceSettingsFile` (`O_NOFOLLOW`,
///    0600, backup, fsync, atomic rename, stale-view `expected` check).
/// 5. Re-reads, re-parses, and verifies the seal on disk before reporting `.written`.
func writeSealedDaemonSettings(
    _ settings: DaemonSettings,
    expected: Data?,
    keychain: DesktopSealKeychainStore = LoginKeychainDesktopSealStore(),
    home: String = NSHomeDirectory(),
    now: Date = Date(),
    generateKey: () -> Data? = generateDesktopSealKey
) -> SettingsWriteResult {
    let migrated = migrateDaemonSettingsToV2(settings, addedTimestamp: formatDesktopTimestamp(now))

    let key: Data
    let oldBans: [String]
    let hadKeychainRecord: Bool
    switch keychain.read() {
    case .present(let record):
        key = record.key
        oldBans = record.lastGoodPermaban
        hadKeychainRecord = true
    case .missing:
        guard let fresh = generateKey(), fresh.count == desktopSealKeyBytes else {
            return .refused("Browxai could not generate a seal key. Nothing was changed.")
        }
        key = fresh
        oldBans = []
        hadKeychainRecord = false
    case .locked:
        return .refused("Your login keychain is locked, so Browxai cannot seal its desktop app lists. Nothing was changed.")
    case .unreadable:
        return .refused("Browxai could not read its seal key from the login keychain. Nothing was changed.")
    }

    let sealed: DaemonSettings
    switch sealDaemonSettings(migrated, key: key) {
    case .failure(.invalidKeyLength):
        return .refused("Browxai could not seal its desktop app lists. Nothing was changed.")
    case .failure(.invalidSettings(let error)):
        return .refused(error.message + " Nothing was changed.")
    case .success(let s):
        sealed = s
    }

    let data: Data
    switch encodeDaemonSettings(sealed) {
    case .failure(let error):
        return .refused(error.message + " Nothing was changed.")
    case .success(let encoded):
        data = encoded
    }

    // SECURITY: Before writing the file, ensure the seal key is persisted and
    // any newly added bans are mirrored in the keychain (union of old and new)
    // so a crash between keychain write and file rename never drops a ban.
    let newBans = sealed.permabannedDesktopIds
    let preWriteBans = unionDesktopLists(oldBans, newBans)
    var activeRecord = DesktopSealKeychainRecord(key: key, lastGoodPermaban: oldBans)
    if !hadKeychainRecord || preWriteBans != oldBans {
        let preRecord = DesktopSealKeychainRecord(key: key, lastGoodPermaban: preWriteBans)
        switch keychain.write(preRecord) {
        case .success:
            activeRecord = preRecord
        case .failure(.keychainLocked):
            return .refused("Your login keychain is locked, so Browxai cannot save its seal key. Nothing was changed.")
        case .failure:
            return .refused("Browxai could not save its seal key to the login keychain. Nothing was changed.")
        }
    }

    let target = SettingsFileTarget(
        path: daemonSettingsPath(home: home), title: daemonSettingsTitle,
        mayCreateFile: true, mayCreateDirectory: true)
    let writeResult = replaceSettingsFile(target, expected: expected, home: home, now: now) { _ in
        .success(data)
    }
    guard case .written(let hadBackup) = writeResult else {
        return writeResult
    }

    // SECURITY (RFC 0025 section 3.6 step 3): re-read, re-parse and verify the
    // seal on disk so callers never report `saved` unless disk matches memory.
    guard case .valid(let reread) = readDaemonSettings(home: home), reread == sealed else {
        return .refused("The Browxai settings file could not be verified after saving.")
    }
    let checkSeal = verifyDesktopListsSeal(settings: reread, keychain: .present(activeRecord))
    let expectedSeal: DesktopSealVerification =
        (sealed.desktopAlwaysAllow != nil || sealed.desktopPermaban != nil) ? .verified : .noAllowsToSeal
    guard checkSeal == expectedSeal else {
        return .refused("The seal on the Browxai settings file could not be verified after saving.")
    }

    // Sync any legitimate ban removal to the keychain mirror only after the
    // newly sealed file is verified on disk.
    if activeRecord.lastGoodPermaban != newBans {
        _ = keychain.write(DesktopSealKeychainRecord(key: key, lastGoodPermaban: newBans))
    }
    return .written(hadBackup: hadBackup)
}
