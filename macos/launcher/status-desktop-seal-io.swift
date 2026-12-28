// Thin macOS login-keychain IO and atomic sealed settings writer for RFC 0025
// sections 2.3, 3.1, 3.4 and 3.6.
//
// SECURITY:
// - Developer ID builds of Browxai.app carry no entitlements on the launcher
//   (RFC 0012 D6, verified by scripts/macos/verify-app.sh) and no embedded
//   provisioning profile, so the Data Protection keychain is unavailable. The
//   256-bit HMAC key lives in the login file-keychain bound to Browxai's
//   designated requirement (`SecTrustedApplicationCreateFromPath(nil, ...)` +
//   `SecAccessCreate`).
// - Login-keychain pinning: all `SecItemCopyMatching`, `SecItemUpdate`,
//   `SecItemDelete` and `SecItemAdd` calls resolve `~/Library/Keychains/login.keychain-db`
//   (with fallback to `login.keychain`) as a regular user-owned file inside `home`,
//   open it with `SecKeychainOpen`, and pin `kSecMatchSearchList` / `kSecUseKeychain`
//   so a modified default keychain or search list cannot redirect reads or writes.
// - Pre-seeding defense: on EVERY `read()` and BEFORE every `SecItemUpdate`,
//   the item's `SecAccess` ACL list is inspected via `SecKeychainItemCopyAccess`
//   + `SecAccessCopyACLList` + `SecACLCopyContents` and checked by
//   `isKeychainACLListTrusted`. Any open/wildcard ACL, foreign trusted app, or
//   bypass prompt flag fails closed (`untrusted-keychain-acl`) on read, and on
//   write refuses in-place update and recreates only via `SecItemDelete` +
//   `SecItemAdd` with a freshly generated 256-bit key. In addition, at first
//   seal (when no sealed v2 file exists on disk yet), any pre-existing keychain
//   item with `generation > 0` is treated as untrusted and replaced with a
//   fresh 256-bit key via `replaceUntrusted`.
// - Never-bless-unverified-allows guard: `writeSealedDaemonSettings` verifies
//   the current on-disk file against the keychain BEFORE sealing and strips
//   any allow, `desktopApp`, or `axTreeApps` entry not backed by either a
//   verified prior file (or unmigrated v1 with missing keychain) or explicit
//   caller authorization (`authorizedAllowIds`, `authorizedDesktopApp`,
//   `authorizedAxTreeApps`).
// - Non-interactive launch: `read()` sets BOTH `kSecUseAuthenticationUI:
//   kSecUseAuthenticationUIFail` and `LAContext.interactionNotAllowed = true`
//   so a locked login keychain or changed ad-hoc cdhash never hangs the login
//   agent on an interactive dialog and instead returns `.locked` (fail closed).
// - Monotonic replay defense & failed-write recovery: `writeSealedDaemonSettings`
//   increments `generation = max(record.generation, file.generation) + 1`,
//   persists the new generation and `oldBans U newBans` to the keychain BEFORE
//   writing `daemon-settings.json`, writes atomically via W1-W8
//   `replaceSettingsFile`, and re-reads + re-parses + verifies seal and
//   generation on disk. If the file write is refused after the keychain
//   advanced, and the file is still exactly what it was, the keychain record is
//   returned to the earlier key and generation (the mirror keeps the refused
//   change's bans), or removed when this call created it and it holds no new
//   ban. A replaced record stays. Where the record stays ahead, the older file
//   fails closed (zero allows, mirrored bans kept) and the refusal says the
//   saved allows and settings need to be confirmed again.

import Darwin
import Foundation
import LocalAuthentication
import Security

enum DesktopSealKeychainWriteError: Error, Equatable {
    case invalidRecord
    case keychainLocked
    case untrustedExistingACL
    case keychainWriteFailed(Int32)
}

/// Injectable seam for the desktop lists seal keychain item so self-checks test
/// every failure mode without touching the developer's login keychain.
protocol DesktopSealKeychainStore {
    func read() -> DesktopSealKeychainRead
    func write(_ record: DesktopSealKeychainRecord) -> Result<Void, DesktopSealKeychainWriteError>
    /// Delete any untrusted pre-seeded item and recreate it with a strict
    /// self-only ACL holding `record` (which MUST carry a freshly generated key).
    func replaceUntrusted(_ record: DesktopSealKeychainRecord) -> Result<Void, DesktopSealKeychainWriteError>
    /// Delete the item. Only for an item the caller has just created and has
    /// just read back unchanged.
    func delete() -> Result<Void, DesktopSealKeychainWriteError>
}

extension DesktopSealKeychainStore {
    /// A store that cannot delete keeps its record, which is the safe side.
    func delete() -> Result<Void, DesktopSealKeychainWriteError> {
        .failure(.keychainWriteFailed(Int32(errSecUnimplemented)))
    }
}

/// Generate a fresh 256-bit random HMAC key using `SecRandomCopyBytes`.
func generateDesktopSealKey() -> Data? {
    var bytes = [UInt8](repeating: 0, count: desktopSealKeyBytes)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
        return nil
    }
    return Data(bytes)
}

// MARK: - File-keychain ACL bridge (macOS 12+, zero compiler warnings)

private protocol FileKeychainACLBridge {
    static func openKeychain(path: String) -> (OSStatus, SecKeychain?)
    static func copySelfApp() -> (OSStatus, SecTrustedApplication?)
    static func copyAppData(_ app: SecTrustedApplication) -> (OSStatus, Data?)
    static func createAccess(label: String, apps: [SecTrustedApplication]) -> (OSStatus, SecAccess?)
    static func copyItemAccess(_ item: SecKeychainItem) -> (OSStatus, SecAccess?)
    static func copyACLList(_ access: SecAccess) -> (OSStatus, [SecACL]?)
    static func copyACLContents(_ acl: SecACL) -> (OSStatus, [String], [SecTrustedApplication]?, UInt32)
    static var authUIFailValue: CFString { get }
    static var keychainItemTypeID: CFTypeID { get }
}

private enum FileKeychainACLImpl: FileKeychainACLBridge {
    @available(*, deprecated)
    static func openKeychain(path: String) -> (OSStatus, SecKeychain?) {
        var kc: SecKeychain?
        let status = path.withCString { SecKeychainOpen($0, &kc) }
        return (status, kc)
    }

    @available(*, deprecated)
    static func copySelfApp() -> (OSStatus, SecTrustedApplication?) {
        var app: SecTrustedApplication?
        return (SecTrustedApplicationCreateFromPath(nil, &app), app)
    }

    @available(*, deprecated)
    static func copyAppData(_ app: SecTrustedApplication) -> (OSStatus, Data?) {
        var data: CFData?
        return (SecTrustedApplicationCopyData(app, &data), data as Data?)
    }

    @available(*, deprecated)
    static func createAccess(label: String, apps: [SecTrustedApplication]) -> (OSStatus, SecAccess?) {
        var access: SecAccess?
        return (SecAccessCreate(label as CFString, apps as CFArray, &access), access)
    }

    @available(*, deprecated)
    static func copyItemAccess(_ item: SecKeychainItem) -> (OSStatus, SecAccess?) {
        var access: SecAccess?
        return (SecKeychainItemCopyAccess(item, &access), access)
    }

    @available(*, deprecated)
    static func copyACLList(_ access: SecAccess) -> (OSStatus, [SecACL]?) {
        var list: CFArray?
        return (SecAccessCopyACLList(access, &list), list as? [SecACL])
    }

    @available(*, deprecated)
    static func copyACLContents(_ acl: SecACL) -> (OSStatus, [String], [SecTrustedApplication]?, UInt32) {
        let auths = (SecACLCopyAuthorizations(acl) as? [String]) ?? []
        var apps: CFArray?
        var desc: CFString?
        var selector = SecKeychainPromptSelector()
        let status = SecACLCopyContents(acl, &apps, &desc, &selector)
        return (status, auths, apps as? [SecTrustedApplication], UInt32(selector.rawValue))
    }

    @available(*, deprecated)
    static var authUIFailValue: CFString {
        kSecUseAuthenticationUIFail
    }

    @available(*, deprecated)
    static var keychainItemTypeID: CFTypeID {
        SecKeychainItemGetTypeID()
    }
}

private let fileKeychainACL: FileKeychainACLBridge.Type = FileKeychainACLImpl.self

/// Inspect a `SecKeychainItem`'s ACL list against this executable's own
/// `SecTrustedApplication` blob. Returns true only when `isKeychainACLListTrusted`
/// accepts the entire ACL list.
private func inspectKeychainItemACLTrusted(_ item: SecKeychainItem) -> Bool {
    let (selfStatus, selfAppOpt) = fileKeychainACL.copySelfApp()
    guard selfStatus == errSecSuccess, let selfApp = selfAppOpt else { return false }
    let (selfDataStatus, selfDataOpt) = fileKeychainACL.copyAppData(selfApp)
    guard selfDataStatus == errSecSuccess, let selfData = selfDataOpt, !selfData.isEmpty else {
        return false
    }
    let (accessStatus, accessOpt) = fileKeychainACL.copyItemAccess(item)
    guard accessStatus == errSecSuccess, let access = accessOpt else { return false }
    let (listStatus, aclListOpt) = fileKeychainACL.copyACLList(access)
    guard listStatus == errSecSuccess, let aclList = aclListOpt else { return false }

    var entries: [KeychainACLEntry] = []
    for acl in aclList {
        let (cStatus, auths, appsOpt, selectorRaw) = fileKeychainACL.copyACLContents(acl)
        guard cStatus == errSecSuccess else { return false }
        let serializedApps: [Data]?
        if let apps = appsOpt {
            var blobs: [Data] = []
            for app in apps {
                let (dStatus, dOpt) = fileKeychainACL.copyAppData(app)
                guard dStatus == errSecSuccess, let d = dOpt else { return false }
                blobs.append(d)
            }
            serializedApps = blobs
        } else {
            serializedApps = nil
        }
        entries.append(KeychainACLEntry(
            authorizations: auths, trustedApplications: serializedApps, promptSelectorRaw: selectorRaw))
    }
    return isKeychainACLListTrusted(entries, expectedSelfAppData: selfData)
}

/// Production login-keychain store pinned to the user's login keychain and
/// bound to Browxai's designated requirement.
struct LoginKeychainDesktopSealStore: DesktopSealKeychainStore {
    let service: String
    let account: String
    let home: String

    init(
        service: String = desktopSealKeychainService,
        account: String = desktopSealKeychainAccount,
        home: String = NSHomeDirectory()
    ) {
        self.service = service
        self.account = account
        self.home = home
    }

    private func nonInteractiveAuthContext() -> LAContext {
        let ctx = LAContext()
        ctx.interactionNotAllowed = true
        return ctx
    }

    /// Resolve and open `~/Library/Keychains/login.keychain-db` (falling back
    /// to `login.keychain`) as a regular, user-owned file contained inside
    /// `home`. Never relies on the mutable default keychain or search list.
    private func openLoginKeychain() -> (OSStatus, SecKeychain?) {
        guard let realHome = resolveRealPath(home) else {
            return (errSecNoSuchKeychain, nil)
        }
        for candidate in loginKeychainCandidatePaths(home: home) {
            var st = stat()
            guard lstat(candidate, &st) == 0 else { continue }
            guard (st.st_mode & S_IFMT) == S_IFREG,
                st.st_uid == getuid(),
                let realPath = resolveRealPath(candidate),
                isResolvedPathContained(childPath: realPath, insideBasePath: realHome)
            else {
                return (errSecNoSuchKeychain, nil)
            }
            return fileKeychainACL.openKeychain(path: realPath)
        }
        return (errSecNoSuchKeychain, nil)
    }

    private func lookupExistingItemRef(in loginKeychain: SecKeychain) -> (OSStatus, SecKeychainItem?) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecMatchSearchList as String: [loginKeychain] as CFArray,
            kSecReturnRef as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
            kSecUseAuthenticationUI as String: fileKeychainACL.authUIFailValue,
            kSecUseAuthenticationContext as String: nonInteractiveAuthContext(),
        ]
        var ref: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &ref)
        guard status == errSecSuccess, let rawRef = ref,
            CFGetTypeID(rawRef) == fileKeychainACL.keychainItemTypeID
        else {
            return (status, nil)
        }
        // CoreFoundation type checked via SecKeychainItemGetTypeID() above.
        return (status, (rawRef as! SecKeychainItem))
    }

    private func addWithStrictSelfACL(
        payload: Data,
        in loginKeychain: SecKeychain
    ) -> Result<Void, DesktopSealKeychainWriteError> {
        let (appStatus, selfAppOpt) = fileKeychainACL.copySelfApp()
        guard appStatus == errSecSuccess, let selfApp = selfAppOpt else {
            return .failure(.keychainWriteFailed(Int32(appStatus)))
        }
        let (accessStatus, accessOpt) = fileKeychainACL.createAccess(
            label: "Browxai desktop permissions seal", apps: [selfApp])
        guard accessStatus == errSecSuccess, let itemAccess = accessOpt else {
            return .failure(.keychainWriteFailed(Int32(accessStatus)))
        }
        let addQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrLabel as String: "Browxai Desktop Permissions Seal",
            kSecUseKeychain as String: loginKeychain,
            kSecValueData as String: payload,
            kSecAttrAccess as String: itemAccess,
        ]
        let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
        if addStatus == errSecSuccess { return .success(()) }
        if addStatus == errSecInteractionNotAllowed || addStatus == errSecAuthFailed {
            return .failure(.keychainLocked)
        }
        return .failure(.keychainWriteFailed(Int32(addStatus)))
    }

    func read() -> DesktopSealKeychainRead {
        // Step 0: Pin explicitly to the user's login keychain.
        let (kcStatus, kcOpt) = openLoginKeychain()
        guard kcStatus == errSecSuccess, let loginKeychain = kcOpt else {
            return .unreadable("login-keychain-unavailable-\(kcStatus)")
        }
        // Step 1: Resolve item ref without triggering any UI dialog.
        let (refStatus, itemOpt) = lookupExistingItemRef(in: loginKeychain)
        switch refStatus {
        case errSecSuccess:
            guard let item = itemOpt else { return .unreadable("missing-item-ref") }
            // Step 2: SECURITY - inspect SecAccess ACL before trusting the item.
            guard inspectKeychainItemACLTrusted(item) else {
                return .unreadable(desktopSealUntrustedACLCode)
            }
            // Step 3: Read data from the exact inspected SecKeychainItem ref.
            let dataQuery: [String: Any] = [
                kSecValueRef as String: item,
                kSecMatchSearchList as String: [loginKeychain] as CFArray,
                kSecReturnData as String: true,
                kSecUseAuthenticationUI as String: fileKeychainACL.authUIFailValue,
                kSecUseAuthenticationContext as String: nonInteractiveAuthContext(),
            ]
            var dataRef: CFTypeRef?
            let dataStatus = SecItemCopyMatching(dataQuery as CFDictionary, &dataRef)
            switch dataStatus {
            case errSecSuccess:
                guard let data = dataRef as? Data, let record = parseDesktopSealKeychainRecord(data) else {
                    return .unreadable("invalid-keychain-record")
                }
                return .present(record)
            case errSecInteractionNotAllowed, errSecAuthFailed:
                return .locked
            default:
                return .unreadable("osstatus-\(dataStatus)")
            }
        case errSecItemNotFound:
            return .missing
        case errSecInteractionNotAllowed, errSecAuthFailed:
            return .locked
        default:
            return .unreadable("osstatus-\(refStatus)")
        }
    }

    func write(_ record: DesktopSealKeychainRecord) -> Result<Void, DesktopSealKeychainWriteError> {
        guard let payload = encodeDesktopSealKeychainRecord(record) else {
            return .failure(.invalidRecord)
        }
        let (kcStatus, kcOpt) = openLoginKeychain()
        guard kcStatus == errSecSuccess, let loginKeychain = kcOpt else {
            return .failure(.keychainWriteFailed(Int32(kcStatus)))
        }
        let (refStatus, itemOpt) = lookupExistingItemRef(in: loginKeychain)
        switch refStatus {
        case errSecItemNotFound:
            return addWithStrictSelfACL(payload: payload, in: loginKeychain)
        case errSecInteractionNotAllowed, errSecAuthFailed:
            return .failure(.keychainLocked)
        case errSecSuccess:
            guard let item = itemOpt else { return .failure(.keychainWriteFailed(Int32(errSecParam))) }
            // SECURITY: Refuse in-place SecItemUpdate when existing ACL is untrusted.
            guard inspectKeychainItemACLTrusted(item) else {
                return .failure(.untrustedExistingACL)
            }
            let matchQuery: [String: Any] = [
                kSecValueRef as String: item,
                kSecMatchSearchList as String: [loginKeychain] as CFArray,
            ]
            let updateAttributes: [String: Any] = [kSecValueData as String: payload]
            let updateStatus = SecItemUpdate(matchQuery as CFDictionary, updateAttributes as CFDictionary)
            if updateStatus == errSecSuccess { return .success(()) }
            if updateStatus == errSecInteractionNotAllowed || updateStatus == errSecAuthFailed {
                return .failure(.keychainLocked)
            }
            return .failure(.keychainWriteFailed(Int32(updateStatus)))
        default:
            return .failure(.keychainWriteFailed(Int32(refStatus)))
        }
    }

    private func deleteItem(in loginKeychain: SecKeychain) -> Result<Void, DesktopSealKeychainWriteError> {
        let deleteQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecMatchSearchList as String: [loginKeychain] as CFArray,
        ]
        let delStatus = SecItemDelete(deleteQuery as CFDictionary)
        if delStatus == errSecSuccess || delStatus == errSecItemNotFound { return .success(()) }
        if delStatus == errSecInteractionNotAllowed || delStatus == errSecAuthFailed {
            return .failure(.keychainLocked)
        }
        return .failure(.keychainWriteFailed(Int32(delStatus)))
    }

    func delete() -> Result<Void, DesktopSealKeychainWriteError> {
        let (kcStatus, kcOpt) = openLoginKeychain()
        guard kcStatus == errSecSuccess, let loginKeychain = kcOpt else {
            return .failure(.keychainWriteFailed(Int32(kcStatus)))
        }
        return deleteItem(in: loginKeychain)
    }

    func replaceUntrusted(_ record: DesktopSealKeychainRecord) -> Result<Void, DesktopSealKeychainWriteError> {
        guard let payload = encodeDesktopSealKeychainRecord(record) else {
            return .failure(.invalidRecord)
        }
        let (kcStatus, kcOpt) = openLoginKeychain()
        guard kcStatus == errSecSuccess, let loginKeychain = kcOpt else {
            return .failure(.keychainWriteFailed(Int32(kcStatus)))
        }
        if case .failure(let error) = deleteItem(in: loginKeychain) { return .failure(error) }
        return addWithStrictSelfACL(payload: payload, in: loginKeychain)
    }
}

/// Write `settings` atomically as a version 2 sealed settings file (RFC 0025
/// sections 2.3, 3.1, 3.3, 3.4 and 3.6):
/// 1. Pre-checks the on-disk file against `expected` (W1/W2/W5) before touching
///    the keychain so a stale view or symlink never bumps the generation counter.
/// 2. Reads or initializes the 256-bit HMAC key in `keychain`. If the existing
///    keychain item failed ACL inspection (`untrusted-keychain-acl`), OR if no
///    sealed v2 file exists on disk yet while a keychain item already exists
///    with `generation > 0`, generates a fresh 256-bit key and recreates the
///    item via `replaceUntrusted` (never trusting a pre-seeded key or updating
///    an untrusted item in place).
/// 3. Verifies the current on-disk file against the keychain record and strips
///    any allow, `desktopApp`, or `axTreeApps` entry not backed by either a
///    verified prior file (or unmigrated v1 with missing keychain) or explicit
///    caller authorization (`authorizedAllowIds`, `authorizedDesktopApp`,
///    `authorizedAxTreeApps`). Unrelated saves never bless tampered allows.
/// 4. Increments `nextGeneration = max(record.generation, file.generation) + 1`,
///    computes `desktopListsSeal` over generation, lists, `desktopApp` and
///    `axTreeApps`, and persists `(nextGeneration, oldBans U newBans)` to the
///    keychain BEFORE renaming the file onto disk. If the file write is
///    refused after this point, `settleRefusedSealedWrite` returns the keychain
///    to its earlier state where that is safe and words the refusal to match.
/// 5. Writes `daemon-settings.json` via W1-W8 `replaceSettingsFile` (`O_NOFOLLOW`,
///    0600, backup, fsync, atomic rename, stale-view `expected` check).
/// 6. Re-reads, re-parses, and verifies both seal and generation on disk before
///    reporting `.written` and syncing any ban removal to the keychain mirror.
func writeSealedDaemonSettings(
    _ settings: DaemonSettings,
    expected: Data?,
    authorizedAllowIds: Set<String> = [],
    authorizedDesktopApp: String? = nil,
    authorizedAxTreeApps: Set<String> = [],
    authorizedSettings: [String: SettingValue] = [:],
    authorizedSettingListEntries: [String: Set<String>] = [:],
    keychain: DesktopSealKeychainStore = LoginKeychainDesktopSealStore(),
    home: String = NSHomeDirectory(),
    now: Date = Date(),
    generateKey: () -> Data? = generateDesktopSealKey
) -> SettingsWriteResult {
    // Pre-check disk state against `expected` before advancing keychain generation.
    let settingsPath = daemonSettingsPath(home: home)
    let changedMessage = "\(daemonSettingsTitle) changed while it was being edited. Nothing was changed. Reload and try again."
    var currentFileGeneration: UInt64 = settings.desktopListsGeneration ?? 0
    var parsedCurrent: DaemonSettings?
    switch readCapabilityFile(path: settingsPath, home: home) {
    case .unreadable(let why):
        return .refused(why + " Nothing was changed.")
    case .absent:
        if expected != nil { return .refused(changedMessage) }
    case .bytes(let currentBytes):
        if expected != currentBytes { return .refused(changedMessage) }
        if case .success(let parsed) = parseDaemonSettings(currentBytes) {
            parsedCurrent = parsed
            if let gen = parsed.desktopListsGeneration {
                currentFileGeneration = max(currentFileGeneration, gen)
            }
        }
    }

    let hasSealedV2OnDisk =
        parsedCurrent.map { $0.version == daemonSettingsVersionV2 && $0.desktopListsSeal != nil } ?? false
    let addedTimestamp = formatDesktopTimestamp(now)
    let migrated = migrateDaemonSettingsToV2(settings, addedTimestamp: addedTimestamp)

    let priorKeychainRead = keychain.read()
    let key: Data
    let oldBans: [String]
    let oldGeneration: UInt64
    let mustReplaceUntrusted: Bool
    switch priorKeychainRead {
    case .present(let record):
        if !hasSealedV2OnDisk && record.generation > 0 {
            // SECURITY: No sealed v2 file exists on disk yet (missing file,
            // unsealed v1, or unsealed v2), yet a keychain item already exists
            // with generation > 0. Treat it as untrusted (possible pre-seed),
            // rotate to a fresh 256-bit key via `replaceUntrusted`, and keep
            // `record.lastGoodPermaban` in `oldBans` so deleting the file can
            // never drop mirrored bans before the verified write finishes.
            guard let fresh = generateKey(), fresh.count == desktopSealKeyBytes else {
                return .refused("Browxai could not generate a seal key. Nothing was changed.")
            }
            key = fresh
            oldBans = record.lastGoodPermaban
            oldGeneration = record.generation
            mustReplaceUntrusted = true
        } else {
            key = record.key
            oldBans = record.lastGoodPermaban
            oldGeneration = record.generation
            mustReplaceUntrusted = false
        }
    case .missing:
        guard let fresh = generateKey(), fresh.count == desktopSealKeyBytes else {
            return .refused("Browxai could not generate a seal key. Nothing was changed.")
        }
        key = fresh
        oldBans = []
        oldGeneration = 0
        mustReplaceUntrusted = false
    case .unreadable(let code) where code == desktopSealUntrustedACLCode:
        // SECURITY: Existing keychain item had an untrusted ACL. Never trust its
        // key; generate a fresh 256-bit key and recreate via SecItemDelete + SecItemAdd.
        guard let fresh = generateKey(), fresh.count == desktopSealKeyBytes else {
            return .refused("Browxai could not generate a seal key. Nothing was changed.")
        }
        key = fresh
        oldBans = []
        oldGeneration = 0
        mustReplaceUntrusted = true
    case .locked:
        return .refused("Your login keychain is locked, so Browxai cannot seal its desktop app lists. Nothing was changed.")
    case .unreadable:
        return .refused("Browxai could not read its seal key from the login keychain. Nothing was changed.")
    }

    // SECURITY: Only preserve prior on-disk allows when the prior on-disk file
    // verified cleanly (or was an unmigrated v1 file with missing keychain) and
    // the keychain item was not untrusted/replaced. Otherwise only explicitly
    // authorized allows on this call may be sealed.
    var verifiedPriorAllows: [String: DesktopAlwaysAllowEntry] = [:]
    var verifiedPriorDesktopApp: String?
    var verifiedPriorAxTree: Set<String> = []
    var verifiedPriorSettings: [String: SettingValue] = [:]
    if !mustReplaceUntrusted, let prior = parsedCurrent {
        switch verifyDesktopListsSeal(settings: prior, keychain: priorKeychainRead) {
        case .verified:
            for entry in prior.desktopAlwaysAllow ?? [] {
                verifiedPriorAllows[entry.id.lowercased()] = entry
            }
            verifiedPriorDesktopApp = prior.desktopApp
            verifiedPriorAxTree = Set(prior.axTreeApps ?? [])
            verifiedPriorSettings = prior.settings
        case .legacyUnmigratedV1:
            let priorMigrated = migrateDaemonSettingsToV2(prior, addedTimestamp: addedTimestamp)
            for entry in priorMigrated.desktopAlwaysAllow ?? [] {
                verifiedPriorAllows[entry.id.lowercased()] = entry
            }
            verifiedPriorDesktopApp = prior.desktopApp
            verifiedPriorAxTree = Set(prior.axTreeApps ?? [])
        case .noAllowsToSeal, .failed:
            break
        }
    }

    let sanitized = sanitizeDesktopAllowsForSealedWrite(
        migrated,
        verifiedPriorAllows: verifiedPriorAllows,
        verifiedPriorDesktopApp: verifiedPriorDesktopApp,
        verifiedPriorAxTree: verifiedPriorAxTree,
        verifiedPriorSettings: verifiedPriorSettings,
        authorizedAllowIds: authorizedAllowIds,
        authorizedDesktopApp: authorizedDesktopApp,
        authorizedAxTreeApps: authorizedAxTreeApps,
        authorizedSettings: authorizedSettings,
        authorizedSettingListEntries: authorizedSettingListEntries)

    let baseGeneration = max(oldGeneration, currentFileGeneration)
    guard baseGeneration < maxDesktopListsGeneration else {
        return .refused("Browxai could not advance the settings generation counter. Nothing was changed.")
    }
    let nextGeneration = baseGeneration + 1

    let sealed: DaemonSettings
    switch sealDaemonSettings(sanitized, key: key, generation: nextGeneration) {
    case .failure(.invalidKeyLength), .failure(.invalidGeneration):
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

    // SECURITY: Persist `nextGeneration` and `oldBans U newBans` to the keychain
    // BEFORE renaming the file so replaying any older sealed file or W3/W6 backup
    // is immediately rejected as `stale-generation` and a crash never drops a ban.
    let newBans = sealed.permabannedDesktopIds
    let preWriteBans = unionDesktopLists(oldBans, newBans)
    let preRecord = DesktopSealKeychainRecord(
        key: key, generation: nextGeneration, lastGoodPermaban: preWriteBans)
    let kcWriteResult = mustReplaceUntrusted
        ? keychain.replaceUntrusted(preRecord)
        : keychain.write(preRecord)
    switch kcWriteResult {
    case .success:
        break
    case .failure(.keychainLocked):
        return .refused("Your login keychain is locked, so Browxai cannot save its seal key. Nothing was changed.")
    case .failure(.untrustedExistingACL):
        return .refused("The login keychain item for Browxai had an untrusted access list. Nothing was changed.")
    case .failure:
        return .refused("Browxai could not save its seal key to the login keychain. Nothing was changed.")
    }

    let target = SettingsFileTarget(
        path: settingsPath, title: daemonSettingsTitle,
        mayCreateFile: true, mayCreateDirectory: true)
    let writeResult = replaceSettingsFile(target, expected: expected, home: home, now: now) { _ in
        .success(data)
    }
    guard case .written(let hadBackup) = writeResult else {
        guard case .refused(let why) = writeResult else { return writeResult }
        return .refused(
            settleRefusedSealedWrite(
                why: why, path: settingsPath, home: home, expected: expected,
                priorRead: priorKeychainRead, written: preRecord, replaced: mustReplaceUntrusted,
                priorFile: parsedCurrent, oldBans: oldBans, newBans: newBans, keychain: keychain))
    }

    // SECURITY (RFC 0025 section 3.6 step 3): re-read, re-parse and verify both
    // seal and generation on disk before reporting `written`.
    guard case .valid(let reread) = readDaemonSettings(home: home), reread == sealed else {
        return .refused("The Browxai settings file could not be verified after saving.")
    }
    let checkSeal = verifyDesktopListsSeal(settings: reread, keychain: .present(preRecord))
    let expectedSeal: DesktopSealVerification = hasV2SealedDesktopFields(sealed) ? .verified : .noAllowsToSeal
    guard checkSeal == expectedSeal else {
        return .refused("The seal on the Browxai settings file could not be verified after saving.")
    }

    // Sync any legitimate ban removal to the keychain mirror only after the
    // newly sealed file at `nextGeneration` is verified on disk.
    if preRecord.lastGoodPermaban != newBans {
        _ = keychain.write(
            DesktopSealKeychainRecord(key: key, generation: nextGeneration, lastGoodPermaban: newBans))
    }
    return .written(hadBackup: hadBackup)
}

/// The settings file write was refused after `written` reached the keychain.
/// Returns the keychain to `priorRead` where that is safe, and returns the
/// refusal worded for what is left behind.
///
/// SECURITY: The record goes back only while the file is exactly what it was
/// before the call and the keychain still holds `written`, so a newer record
/// from another writer stays. A replaced record never goes back. No ban added
/// by the refused change leaves the keychain mirror.
private func settleRefusedSealedWrite(
    why: String,
    path: String,
    home: String,
    expected: Data?,
    priorRead: DesktopSealKeychainRead,
    written: DesktopSealKeychainRecord,
    replaced: Bool,
    priorFile: DaemonSettings?,
    oldBans: [String],
    newBans: [String],
    keychain: DesktopSealKeychainStore
) -> String {
    let knownBans = Set(
        unionDesktopLists(oldBans, priorFile?.permabannedDesktopIds ?? []).map { $0.lowercased() })
    let addsBan = newBans.contains { !knownBans.contains($0.lowercased()) }

    let onDisk = readCapabilityFile(path: path, home: home)
    let fileIsAsBefore: Bool
    switch onDisk {
    case .absent: fileIsAsBefore = expected == nil
    case .bytes(let data): fileIsAsBefore = data == expected
    case .unreadable: fileIsAsBefore = false
    }

    var restored = false
    if !replaced && fileIsAsBefore && keychain.read() == .present(written) {
        switch priorRead {
        case .present(let prior):
            // The mirror keeps `written`'s bans: the earlier ones plus this change's.
            let back = DesktopSealKeychainRecord(
                key: prior.key, generation: prior.generation, lastGoodPermaban: written.lastGoodPermaban)
            if case .success = keychain.write(back) { restored = true }
        case .missing:
            // A new ban that is not in the file lives only in this record, so the
            // record stays even though an unsealed version 1 file then fails closed.
            if !addsBan, case .success = keychain.delete() { restored = true }
        case .locked, .unreadable:
            break
        }
    }
    if restored && !addsBan { return why }

    var sentences = [why.replacingOccurrences(of: " Nothing was changed.", with: "")]
    if addsBan {
        sentences.append("The apps this change blocked are on the blocked list for now. Block them again once saving works.")
    }
    if !restored {
        let allowsNeedConfirming: Bool
        switch onDisk {
        case .absent:
            allowsNeedConfirming = false
        case .unreadable:
            allowsNeedConfirming = true
        case .bytes(let data):
            if case .success(let file) = parseDaemonSettings(data) {
                let hasSealedSetting = file.settings.contains { id, value in
                    settingSpec(id: id).map { settingRequiresVerifiedSeal(spec: $0, value: value) } ?? false
                }
                let hasSealedContent =
                    !(file.desktopAlwaysAllow ?? []).isEmpty || !(file.desktopApps ?? []).isEmpty
                    || file.desktopApp != nil || !(file.axTreeApps ?? []).isEmpty || hasSealedSetting
                allowsNeedConfirming =
                    hasSealedContent
                    && !verifyDesktopListsSeal(settings: file, keychain: keychain.read()).allowsFileDesktopAllows
            } else {
                allowsNeedConfirming = true
            }
        }
        if allowsNeedConfirming {
            sentences.append(
                "Your saved desktop app allows and settings need to be confirmed again. Set them again in Settings once saving works.")
        }
    }
    return sentences.joined(separator: " ")
}
