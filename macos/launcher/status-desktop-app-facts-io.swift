// Thin macOS IO adapters for RFC 0025 Slice P5:
// 1. `LaunchServicesDesktopAppFacts`: resolves an app bundle from its validated
//    macOS bundle ID via LaunchServices (`NSWorkspace`), reads its localized
//    display name (`CFBundleDisplayName` else `CFBundleName`), and inspects its
//    static code signature with Security.framework, delegating classification
//    to pure `classifyDesktopAppSigner` (status-desktop-app-facts-model.swift).
// 2. `SealedDesktopAlwaysAllowWriter`: persists an owner-authenticated "Always
//    allow" bundle ID through P4's `writeSealedDaemonSettings` (passing
//    `authorizedAllowIds: [bundleID]`) and verifies the re-read file, HMAC seal,
//    and entry presence on disk before returning `.saved` (RFC 0025 section 3.6).
//
// SECURITY:
// - Any missing bundle, bundle ID mismatch, invalid/tampered signature, ad-hoc
//   signature, self-signed certificate, or Security.framework error fails closed
//   to `.unsigned` so the app is never rememberable.
// - `SealedDesktopAlwaysAllowWriter` never overwrites an unreadable or invalid
//   settings file, never removes existing permabans, and never reports `.saved`
//   unless post-write re-read + seal verification + entry presence all pass.

import AppKit
import Darwin
import Foundation
import Security

private let appleCodeRequirementString = "anchor apple"
private let identifiedDeveloperRequirementString =
    "anchor apple generic and (certificate leaf[field.1.2.840.113635.100.6.1.9] or "
    + "(certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13]))"

/// Extract the Organization (`O`, OID 2.5.4.10) value from a leaf certificate's
/// X.509 Subject Name, or nil if absent or unreadable.
private func certificateOrganizationName(_ cert: SecCertificate) -> String? {
    let keys = [kSecOIDX509V1SubjectName] as CFArray
    guard let values = SecCertificateCopyValues(cert, keys, nil) as? [String: Any],
        let subject = values[kSecOIDX509V1SubjectName as String] as? [String: Any],
        let fields = subject[kSecPropertyKeyValue as String] as? [[String: Any]]
    else { return nil }
    let orgOID = kSecOIDOrganizationName as String
    for field in fields {
        if let label = field[kSecPropertyKeyLabel as String] as? String,
            label == orgOID,
            let org = field[kSecPropertyKeyValue as String] as? String,
            !org.isEmpty
        {
            return org
        }
    }
    return nil
}

/// Inspect a macOS app bundle URL with Security.framework (`kSecCSStrictValidate`)
/// and classify its signer via `classifyDesktopAppSigner`. When `expectedBundleID`
/// is supplied, requires the signed code directory identifier
/// (`kSecCodeInfoIdentifier`) to match `expectedBundleID`. Fails closed to `.unsigned`.
func inspectAppBundleSigner(at url: URL, expectedBundleID: String? = nil) -> DesktopAppSigner {
    var staticCodeOpt: SecStaticCode?
    guard SecStaticCodeCreateWithPath(url as CFURL, [], &staticCodeOpt) == errSecSuccess,
        let staticCode = staticCodeOpt
    else { return .unsigned }

    // Strict cryptographic signature verification (`codesign --verify --strict`).
    let strictFlags = SecCSFlags(rawValue: kSecCSStrictValidate)
    let validStatus = SecStaticCodeCheckValidity(staticCode, strictFlags, nil)
    guard validStatus == errSecSuccess else { return .unsigned }

    var infoCF: CFDictionary?
    let infoFlags = SecCSFlags(rawValue: kSecCSSigningInformation)
    guard SecCodeCopySigningInformation(staticCode, infoFlags, &infoCF) == errSecSuccess,
        let info = infoCF as? [String: Any]
    else { return .unsigned }

    let rawFlags = (info[kSecCodeInfoFlags as String] as? NSNumber)?.uint32Value ?? 0
    let isAdHoc = (rawFlags & SecCodeSignatureFlags.adhoc.rawValue) != 0
    if isAdHoc { return .unsigned }

    let signedIdentifier = info[kSecCodeInfoIdentifier as String] as? String
    if let expected = expectedBundleID {
        guard let signed = signedIdentifier, !signed.isEmpty, sameBundleId(signed, expected) else {
            return .unsigned
        }
    }

    func satisfies(_ requirementText: String) -> Bool {
        var reqOpt: SecRequirement?
        guard SecRequirementCreateWithString(requirementText as CFString, [], &reqOpt) == errSecSuccess,
            let req = reqOpt
        else { return false }
        return SecStaticCodeCheckValidity(staticCode, strictFlags, req) == errSecSuccess
    }

    let isApple = satisfies(appleCodeRequirementString)
    let isDeveloper = !isApple && satisfies(identifiedDeveloperRequirementString)
    let teamID = info[kSecCodeInfoTeamIdentifier as String] as? String

    var organization: String?
    var subjectSummary: String?
    if let certs = info[kSecCodeInfoCertificates as String] as? [SecCertificate],
        let leaf = certs.first
    {
        organization = certificateOrganizationName(leaf)
        subjectSummary = SecCertificateCopySubjectSummary(leaf) as String?
    }

    return classifyDesktopAppSigner(
        DesktopAppSignatureInputs(
            signatureValid: true,
            isAdHoc: isAdHoc,
            isAppleSigned: isApple,
            isIdentifiedDeveloper: isDeveloper,
            teamID: teamID,
            organization: organization,
            subjectSummary: subjectSummary,
            signedIdentifier: signedIdentifier,
            expectedBundleID: expectedBundleID))
}

private let maxUncachedInfoPlistBytes = 1 << 20

/// Read `<bundleURL>/Contents/Info.plist` directly from disk via
/// `O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC` + `fstat` regular-file
/// check + `PropertyListSerialization`, bypassing Foundation's process-lifetime
/// `Bundle.infoDictionary` cache so write-time re-inspection always observes
/// current on-disk `CFBundleIdentifier` and `LSApplicationCategoryType` and a
/// planted FIFO never blocks the UI thread.
func readUncachedInfoPlist(bundleURL: URL) -> [String: Any]? {
    let plistPath = bundleURL.appendingPathComponent("Contents/Info.plist").path
    let fd = open(plistPath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
    guard fd >= 0 else { return nil }
    defer { close(fd) }
    var st = stat()
    guard fstat(fd, &st) == 0,
        (st.st_mode & S_IFMT) == S_IFREG,
        st.st_size > 0,
        st.st_size <= maxUncachedInfoPlistBytes
    else { return nil }
    let size = Int(st.st_size)
    var buffer = Data(count: size)
    var totalRead = 0
    let ok = buffer.withUnsafeMutableBytes { raw -> Bool in
        guard let base = raw.baseAddress else { return false }
        while totalRead < size {
            let n = read(fd, base.advanced(by: totalRead), size - totalRead)
            if n < 0 {
                if errno == EINTR { continue }
                return false
            }
            if n == 0 { break }
            totalRead += n
        }
        return totalRead == size
    }
    guard ok,
        let plist = try? PropertyListSerialization.propertyList(from: buffer, options: [], format: nil) as? [String: Any]
    else { return nil }
    return plist
}

/// Inspect an app bundle URL for display name, code signer, structural
/// `LSApplicationCategoryType`, and icon path. Reads `Contents/Info.plist`
/// uncached from disk so updates or bundle swaps are always observed.
/// Verifies both the bundle's `CFBundleIdentifier` and its signed code directory
/// identifier (`kSecCodeInfoIdentifier`) match `expectedBundleID` when supplied.
func inspectAppBundleFacts(at url: URL, expectedBundleID: String? = nil) -> DesktopAppFacts {
    guard let info = readUncachedInfoPlist(bundleURL: url) else {
        return DesktopAppFacts(displayName: nil, signer: .unsigned, bundlePath: nil)
    }
    let actualBundleId = info["CFBundleIdentifier"] as? String
    if let expected = expectedBundleID {
        guard let actual = actualBundleId, sameBundleId(actual, expected) else {
            return DesktopAppFacts(displayName: nil, signer: .unsigned, bundlePath: nil)
        }
    }
    // Preserve localized display names for the sheet (`localizedInfo` ONLY),
    // while reading CFBundleIdentifier and LSApplicationCategoryType strictly
    // from the uncached on-disk Info.plist above.
    let localizedInfo = Bundle(url: url)?.localizedInfoDictionary
    let name = desktopAppDisplayName(localizedInfo: localizedInfo, info: info)
    let appCategoryType = (info["LSApplicationCategoryType"] as? String)?
        .trimmingCharacters(in: .whitespacesAndNewlines)
    let signer = inspectAppBundleSigner(at: url, expectedBundleID: expectedBundleID)
    return DesktopAppFacts(
        displayName: name,
        signer: signer,
        bundlePath: url.path,
        appCategoryType: (appCategoryType?.isEmpty == false) ? appCategoryType : nil)
}

/// Production `DesktopAppFactsProvider` backed by LaunchServices and Security.framework.
/// `resolveAppFacts` runs `SecStaticCodeCheckValidity` off the main queue with a
/// bounded timeout, failing closed to `.unsigned` on timeout so the menu-bar app
/// never stalls while still prompting safely.
final class LaunchServicesDesktopAppFacts: DesktopAppFactsProvider {
    private let ioQueue = DispatchQueue(
        label: "com.kalebtec.browxai.desktop-app-facts",
        qos: .userInitiated,
        attributes: .concurrent)
    private let deliver: (@escaping () -> Void) -> Void
    private let inspect: (String) -> DesktopAppFacts

    init(
        deliver: @escaping (@escaping () -> Void) -> Void = { DispatchQueue.main.async(execute: $0) },
        inspect: ((String) -> DesktopAppFacts)? = nil
    ) {
        self.deliver = deliver
        self.inspect = inspect ?? Self.defaultInspect
    }

    private static func defaultInspect(bundleID: String) -> DesktopAppFacts {
        guard isValidBundleId(bundleID),
            let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID)
        else {
            return DesktopAppFacts(displayName: nil, signer: .unsigned, bundlePath: nil)
        }
        return inspectAppBundleFacts(at: url, expectedBundleID: bundleID)
    }

    func appFacts(bundleID: String) -> DesktopAppFacts {
        inspect(bundleID)
    }

    func resolveAppFacts(
        bundleID: String,
        timeout: TimeInterval = desktopAppFactsTimeoutSeconds,
        completion: @escaping (DesktopAppFacts) -> Void
    ) {
        let lock = NSLock()
        var settled = false
        func finish(_ result: DesktopAppFacts) {
            lock.lock()
            let shouldDeliver = !settled
            settled = true
            lock.unlock()
            guard shouldDeliver else { return }
            deliver { completion(result) }
        }

        let timeoutWork = DispatchWorkItem {
            finish(DesktopAppFacts(displayName: nil, signer: .unsigned, bundlePath: nil))
        }
        let clampedTimeout = max(0.01, timeout)
        ioQueue.asyncAfter(deadline: .now() + clampedTimeout, execute: timeoutWork)

        let inspector = self.inspect
        ioQueue.async {
            let result = inspector(bundleID)
            timeoutWork.cancel()
            finish(result)
        }
    }
}

/// Production `DesktopAlwaysAllowWriter` backed by P4's `writeSealedDaemonSettings`.
/// Runs disk and keychain IO on a private serial queue and delivers the result
/// on `deliver` (the main queue in the app).
final class SealedDesktopAlwaysAllowWriter: DesktopAlwaysAllowWriter {
    private let keychain: DesktopSealKeychainStore
    private let facts: DesktopAppFactsProvider
    private let home: String
    private let now: () -> Date
    private let generateKey: () -> Data?
    private let allowHighReach: Bool
    private let onListsWritten: ((OperatorDesktopLists) -> Void)?
    private let ioQueue = DispatchQueue(label: "com.kalebtec.browxai.desktop-always-allow", qos: .userInitiated)
    private let deliver: (@escaping () -> Void) -> Void

    init(
        keychain: DesktopSealKeychainStore = LoginKeychainDesktopSealStore(),
        facts: DesktopAppFactsProvider = LaunchServicesDesktopAppFacts(),
        home: String = NSHomeDirectory(),
        now: @escaping () -> Date = Date.init,
        generateKey: @escaping () -> Data? = generateDesktopSealKey,
        allowHighReach: Bool = true,
        onListsWritten: ((OperatorDesktopLists) -> Void)? = nil,
        deliver: @escaping (@escaping () -> Void) -> Void = { DispatchQueue.main.async(execute: $0) }
    ) {
        self.keychain = keychain
        self.facts = facts
        self.home = home
        self.now = now
        self.generateKey = generateKey
        self.allowHighReach = allowHighReach
        self.onListsWritten = onListsWritten
        self.deliver = deliver
    }

    func persistAlwaysAllow(
        bundleID: String,
        cancel: PersistCancellationToken,
        completion: @escaping (DesktopAlwaysAllowPersistResult) -> Void
    ) {
        ioQueue.async { [weak self] in
            guard let self = self else { return }
            let result = self.persistAlwaysAllowSync(bundleID: bundleID, cancel: cancel)
            self.deliver { completion(result) }
        }
    }

    /// Synchronous sealed write + post-write re-read + seal and presence check
    /// (RFC 0025 section 3.6 step 3).
    ///
    /// SECURITY:
    /// - Re-verifies `facts.appFacts(bundleID:).signer.isRememberable` right
    ///   before writing to close TOCTOU bundle swaps while Touch ID is up.
    /// - Refuses any bundle ID present in the keychain's `mirroredPermaban` or
    ///   in the on-disk file's `desktopPermaban` list.
    /// - Checks `cancel.isCancelled` immediately before calling
    ///   `writeSealedDaemonSettings` so a cancelled/timed-out prompt never
    ///   starts a new disk or keychain write.
    func persistAlwaysAllowSync(
        bundleID: String,
        cancel: PersistCancellationToken = PersistCancellationToken()
    ) -> DesktopAlwaysAllowPersistResult {
        if cancel.isCancelled { return .cancelled }
        guard isValidBundleId(bundleID), !isBuiltInPermabanned(bundleID) else { return .failed }
        if !allowHighReach, desktopHighReachCategory(bundleID) != nil { return .failed }
        // TOCTOU defense: re-verify the installed bundle's signature and structural
        // Info.plist category right before persisting, binding its verified signer
        // teamId onto the sealed entry (RFC 0025 P7).
        let verifiedFacts = facts.appFacts(bundleID: bundleID)
        // P7/P8 invariant: structural-only developer-tools apps (not on the built-in
        // high-reach table) stay non-rememberable even when `allowHighReach == true`.
        if isStructuralOnlyHighReachApp(bundleID, appCategoryType: verifiedFacts.appCategoryType) {
            return .failed
        }
        if !allowHighReach,
            desktopHighReachCategory(bundleID, appCategoryType: verifiedFacts.appCategoryType) != nil
        {
            return .failed
        }
        guard verifiedFacts.signer.isRememberable,
            let teamId = verifiedFacts.signer.boundTeamId
        else { return .failed }
        // Defense against ban bypass: refuse any app mirrored as permabanned in the keychain.
        if keychain.read().mirroredPermaban.contains(where: { sameBundleId($0, bundleID) }) {
            return .failed
        }

        let settingsPath = daemonSettingsPath(home: home)
        let expected: Data?
        let current: DaemonSettings?
        switch readCapabilityFile(path: settingsPath, home: home) {
        case .unreadable:
            return .failed
        case .absent:
            expected = nil
            current = nil
        case .bytes(let data):
            expected = data
            guard case .success(let parsed) = parseDaemonSettings(data) else {
                return .failed
            }
            current = parsed
        }

        let stamp = now()
        guard case .success(let next) = prepareAlwaysAllowSettingsWrite(
            current: current, bundleID: bundleID, teamId: teamId, via: .prompt,
            now: stamp, allowHighReach: allowHighReach)
        else { return .failed }

        // Final cancellation check immediately before mutating keychain or disk.
        if cancel.isCancelled { return .cancelled }

        let writeResult = writeSealedDaemonSettings(
            next,
            expected: expected,
            authorizedAllowIds: [bundleID],
            keychain: keychain,
            home: home,
            now: stamp,
            generateKey: generateKey)
        guard case .written = writeResult else { return .failed }

        // RFC 0025 section 3.6 step 3: re-read, re-parse, verify seal against
        // keychain, and verify the newly authorized entry and its teamId are present on disk.
        guard case .valid(let reread) = readDaemonSettings(home: home) else { return .failed }
        let rereadKeychain = keychain.read()
        guard verifyDesktopListsSeal(settings: reread, keychain: rereadKeychain) == .verified else {
            return .failed
        }
        guard reread.desktopAlwaysAllow?.contains(where: {
            sameBundleId($0.id, bundleID) && $0.teamId == teamId
        }) == true else {
            return .failed
        }
        onListsWritten?(
            OperatorDesktopLists(
                alwaysAllow: liveDesktopAlwaysAllowIds(for: reread),
                permaban: unionDesktopLists(reread.permabannedDesktopIds, rereadKeychain.mirroredPermaban),
                alwaysAllowTeams: liveDesktopAlwaysAllowTeams(for: reread)))
        return .saved
    }
}
