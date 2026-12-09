// Pure model for installed macOS desktop app facts (localized display name,
// code-signing identity) and prompt-driven Permanent Allow settings updates
// (RFC 0025 sections 3.6, 4 and 7 row P10). No AppKit, no Security.framework
// IO and no disk IO: status-desktop-app-facts-io.swift provides the thin
// macOS adapter and status-desktop-app-facts-check.swift tests every rule.
//
// SECURITY:
// - Display names are untrusted bundle metadata and can spoof another app.
//   The prompt pairs the cleaned display name with cryptographically verified
//   code-signing facts (`DesktopAppSigner`).
// - Unsigned, ad-hoc signed, self-signed, tampered, invalid, unreadable, or
//   uninstalled apps all classify as `.unsigned` (fail closed) and MUST NEVER
//   be rememberable (`signer.isRememberable == false`).
// - Bundle identifiers are never returned as a display name fallback.

import Foundation

/// Maximum cleaned character length for a developer organization name in the
/// prompt's signer line (`prompt.desktop.signer.identifiedDeveloper`, pinned
/// by `i18n-catalog-lint.test.ts`).
let approvalDeveloperNameMaxChars = 40

/// Cryptographically verified code-signing classification of an installed app.
enum DesktopAppSigner: Equatable {
    /// Valid signature anchored to Apple (`anchor apple`).
    case apple
    /// Valid Developer ID Application or Mac App Store signature with a
    /// verified 10-character Apple Team ID and cleaned developer name.
    case identifiedDeveloper(name: String, teamID: String)
    /// Unsigned, ad-hoc signed, self-signed, invalid/tampered signature,
    /// unreadable bundle, or app not installed.
    case unsigned

    /// HARD INVARIANT (RFC 0025 section 4 & Q9): only apps with a verified
    /// Apple or Identified Developer signature may ever be remembered in
    /// Permanent Allow. Unsigned / ad-hoc / invalid apps MUST NEVER be
    /// rememberable.
    var isRememberable: Bool {
        switch self {
        case .apple, .identifiedDeveloper: return true
        case .unsigned: return false
        }
    }

    /// Canonical signer binding stored on `desktopAlwaysAllow` entries (RFC 0025 P7):
    /// `"apple"` for Apple platform-signed apps, the exact 10-character uppercase Apple
    /// Team ID for Identified Developer / Mac App Store apps, or nil for unsigned apps.
    var boundTeamId: String? {
        switch self {
        case .apple:
            return desktopSignerApple
        case .identifiedDeveloper(_, let teamID):
            return isAppleTeamID(teamID) ? teamID : nil
        case .unsigned:
            return nil
        }
    }
}

/// Verified metadata for an installed macOS app, resolved from its bundle ID.
struct DesktopAppFacts: Equatable {
    /// Localized bundle display name (`CFBundleDisplayName` else `CFBundleName`),
    /// cleaned by `approvalOneLine` and cut to `approvalAppNameMaxChars`, or nil.
    /// Never a bundle identifier.
    let displayName: String?
    /// Code-signing facts for the installed bundle. Defaults to `.unsigned`.
    let signer: DesktopAppSigner
    /// Optional resolved bundle path used only to load the app icon in AppKit.
    /// Never displayed in prompt text.
    let bundlePath: String?
    /// Optional `LSApplicationCategoryType` UTI from the bundle's Info.plist
    /// (used for structural high-reach classification, e.g. developer tools).
    let appCategoryType: String?

    init(
        displayName: String? = nil,
        signer: DesktopAppSigner = .unsigned,
        bundlePath: String? = nil,
        appCategoryType: String? = nil
    ) {
        self.displayName = displayName
        self.signer = signer
        self.bundlePath = bundlePath
        self.appCategoryType = appCategoryType
    }
}

/// Maximum time allowed for background bundle + code-signature inspection
/// before failing closed to `.unsigned` so the menu bar never stalls.
let desktopAppFactsTimeoutSeconds: TimeInterval = 1.5

/// Injectable seam for resolving installed app display name, icon path, and
/// code-signing facts from a validated macOS bundle identifier.
protocol DesktopAppFactsProvider: AnyObject {
    func appFacts(bundleID: String) -> DesktopAppFacts
    /// Resolve facts off the main queue with a bounded timeout, delivering the
    /// result on the caller's UI queue. Falls back to `.unsigned` on timeout.
    func resolveAppFacts(
        bundleID: String,
        timeout: TimeInterval,
        completion: @escaping (DesktopAppFacts) -> Void
    )
}

extension DesktopAppFactsProvider {
    func resolveAppFacts(
        bundleID: String,
        timeout: TimeInterval = desktopAppFactsTimeoutSeconds,
        completion: @escaping (DesktopAppFacts) -> Void
    ) {
        completion(appFacts(bundleID: bundleID))
    }
}

/// Raw code-signing observations extracted by the thin Security.framework IO
/// layer and fed into pure `classifyDesktopAppSigner`.
struct DesktopAppSignatureInputs: Equatable {
    let signatureValid: Bool
    let isAdHoc: Bool
    let isAppleSigned: Bool
    let isIdentifiedDeveloper: Bool
    let teamID: String?
    let organization: String?
    let subjectSummary: String?
    /// Signed code identifier (`kSecCodeInfoIdentifier`) from the code directory.
    let signedIdentifier: String?
    /// Expected bundle identifier being authorized; when present, `signedIdentifier`
    /// must exist and match case-insensitively or classification fails closed to `.unsigned`.
    let expectedBundleID: String?

    init(
        signatureValid: Bool,
        isAdHoc: Bool,
        isAppleSigned: Bool,
        isIdentifiedDeveloper: Bool,
        teamID: String? = nil,
        organization: String? = nil,
        subjectSummary: String? = nil,
        signedIdentifier: String? = nil,
        expectedBundleID: String? = nil
    ) {
        self.signatureValid = signatureValid
        self.isAdHoc = isAdHoc
        self.isAppleSigned = isAppleSigned
        self.isIdentifiedDeveloper = isIdentifiedDeveloper
        self.teamID = teamID
        self.organization = organization
        self.subjectSummary = subjectSummary
        self.signedIdentifier = signedIdentifier
        self.expectedBundleID = expectedBundleID
    }
}

/// Read the app's display name from localized then unlocalized bundle Info
/// dictionaries: `CFBundleDisplayName` first, then `CFBundleName`, cleaned by
/// `approvalOneLine` and cut to `approvalAppNameMaxChars`. Returns nil when
/// neither yields non-empty text (never falls back to a bundle ID or file name).
func desktopAppDisplayName(localizedInfo: [String: Any]?, info: [String: Any]?) -> String? {
    let candidates: [Any?] = [
        localizedInfo?["CFBundleDisplayName"],
        localizedInfo?["CFBundleName"],
        info?["CFBundleDisplayName"],
        info?["CFBundleName"],
    ]
    for raw in candidates {
        guard let text = raw as? String else { continue }
        let cleaned = approvalOneLine(text, max: approvalAppNameMaxChars)
        if !cleaned.isEmpty { return cleaned }
    }
    return nil
}

private let developerSummaryPrefixes = [
    "Developer ID Application: ",
    "Apple Distribution: ",
    "3rd Party Mac Developer Application: ",
]

/// Extract and sanitize the developer's human-readable name from the leaf
/// certificate's Organization (`O`) field, falling back to the cleaned leaf
/// subject summary (`CN` with Apple's prefix and trailing `(TEAMID)` stripped).
/// Returns nil if nothing usable remains.
func extractDeveloperDisplayName(organization: String?, subjectSummary: String?, teamID: String) -> String? {
    if let org = organization {
        let cleaned = approvalOneLine(org, max: approvalDeveloperNameMaxChars)
        if !cleaned.isEmpty { return cleaned }
    }
    guard var summary = subjectSummary else { return nil }
    summary = summary.trimmingCharacters(in: .whitespacesAndNewlines)
    for prefix in developerSummaryPrefixes where summary.hasPrefix(prefix) {
        summary = String(summary.dropFirst(prefix.count))
        break
    }
    let suffix = " (\(teamID))"
    if summary.hasSuffix(suffix) {
        summary = String(summary.dropLast(suffix.count))
    }
    let cleaned = approvalOneLine(summary, max: approvalDeveloperNameMaxChars)
    return cleaned.isEmpty ? nil : cleaned
}

/// Classify an app bundle's signature into `.apple`, `.identifiedDeveloper`,
/// or `.unsigned`. Fails closed to `.unsigned` on any invalid, ad-hoc,
/// self-signed, incomplete, identifier-mismatched, or unverifiable signature.
func classifyDesktopAppSigner(_ inputs: DesktopAppSignatureInputs) -> DesktopAppSigner {
    guard inputs.signatureValid, !inputs.isAdHoc else { return .unsigned }
    if let expected = inputs.expectedBundleID {
        guard let signed = inputs.signedIdentifier, !signed.isEmpty, sameBundleId(signed, expected) else {
            return .unsigned
        }
    }
    if inputs.isAppleSigned { return .apple }
    guard inputs.isIdentifiedDeveloper,
        let team = inputs.teamID,
        isAppleTeamID(team),
        let developerName = extractDeveloperDisplayName(
            organization: inputs.organization,
            subjectSummary: inputs.subjectSummary,
            teamID: team)
    else { return .unsigned }
    return .identifiedDeveloper(name: developerName, teamID: team)
}

// MARK: - Write-then-answer Permanent Allow seam (RFC 0025 section 3.6)

/// Result of attempting to persist a prompt's "Always allow" entry through P4's
/// sealed settings writer and verifying the re-read file and seal on disk.
enum DesktopAlwaysAllowPersistResult: Equatable {
    case saved
    case failed
    /// Cancelled before starting the sealed write (nothing written to disk).
    case cancelled
}

/// Thread-safe cancellation token shared between `PromptCoordinator` and
/// `SealedDesktopAlwaysAllowWriter` so abandoning a prompt during `.persisting`
/// prevents starting a disk/keychain write when not yet committed.
final class PersistCancellationToken {
    private let lock = NSLock()
    private var cancelled = false

    var isCancelled: Bool {
        lock.lock()
        defer { lock.unlock() }
        return cancelled
    }

    func cancel() {
        lock.lock()
        cancelled = true
        lock.unlock()
    }
}

/// Injectable seam for persisting a single owner-authenticated bundle ID into
/// `daemon-settings.json` (`desktopAlwaysAllow`) with an HMAC seal before
/// answering the daemon's prompt (RFC 0025 section 3.6 step 3).
protocol DesktopAlwaysAllowWriter: AnyObject {
    func persistAlwaysAllow(
        bundleID: String,
        cancel: PersistCancellationToken,
        completion: @escaping (DesktopAlwaysAllowPersistResult) -> Void
    )
}

extension DesktopAlwaysAllowWriter {
    func persistAlwaysAllow(
        bundleID: String,
        completion: @escaping (DesktopAlwaysAllowPersistResult) -> Void
    ) {
        persistAlwaysAllow(bundleID: bundleID, cancel: PersistCancellationToken(), completion: completion)
    }
}

enum DesktopAlwaysAllowPrepareError: Error, Equatable {
    case invalidBundleId
    case builtInBan
    case permabanned
    case highReachNotRememberable
    case unverifiedSigner
    case tooManyEntries
}

/// Pure transformation that builds the next version 2 `DaemonSettings` holding
/// `bundleID` in `desktopAlwaysAllow` (`via: .prompt` or `.settings`), bound to
/// the verified signer `teamId`, preserving existing capabilities, permabans,
/// default app, `axTreeApps`, and prior allows.
///
/// SECURITY:
/// - Refuses invalid bundle IDs and built-in Permaban entries (Browxai family,
///   System Settings, SecurityAgent, etc.).
/// - Refuses any bundle ID already on the person's `desktopPermaban` list when
///   `allowConflictingBan` is false (prompt path refuses; Settings picker shows
///   explicit conflict note while keeping the ban in force).
/// - Allows signed high-reach apps by default in Slice P8 (`allowHighReach: true`,
///   no expiry per owner ruling 2026-12-07); refuses high-reach apps when
///   `allowHighReach` is explicitly false.
/// - Refuses unsigned or malformed signer `teamId` values (`unverifiedSigner`).
/// - Never removes or weakens any existing `desktopPermaban` entry.
/// - Enforces the 256-entry cap (`maxDesktopListEntries`).
func prepareAlwaysAllowSettingsWrite(
    current: DaemonSettings?,
    bundleID: String,
    teamId: String?,
    via: DesktopAllowVia = .prompt,
    now: Date = Date(),
    allowHighReach: Bool = true,
    allowConflictingBan: Bool = false
) -> Result<DaemonSettings, DesktopAlwaysAllowPrepareError> {
    guard isValidBundleId(bundleID) else { return .failure(.invalidBundleId) }
    guard !isBuiltInPermabanned(bundleID) else { return .failure(.builtInBan) }
    guard let validTeam = teamId, isValidDesktopSignerTeamId(validTeam) else {
        return .failure(.unverifiedSigner)
    }
    if !allowConflictingBan, let existing = current,
        existing.permabannedDesktopIds.contains(where: { sameBundleId($0, bundleID) })
    {
        return .failure(.permabanned)
    }
    if !allowHighReach, desktopHighReachCategory(bundleID) != nil {
        return .failure(.highReachNotRememberable)
    }

    let timestamp = formatDesktopTimestamp(now)
    var next: DaemonSettings
    if let existing = current {
        next = migrateDaemonSettingsToV2(existing, addedTimestamp: timestamp)
    } else {
        next = DaemonSettings(version: daemonSettingsVersionV2)
    }
    var entries = next.desktopAlwaysAllow ?? []
    if let idx = entries.firstIndex(where: { sameBundleId($0.id, bundleID) }) {
        // Promote a migrated entry or refresh signer binding on explicit authorization.
        if entries[idx].via == .migrated || entries[idx].teamId != validTeam {
            entries[idx] = DesktopAlwaysAllowEntry(
                id: entries[idx].id, added: timestamp, via: via, teamId: validTeam)
        }
    } else {
        guard entries.count < maxDesktopListEntries else {
            return .failure(.tooManyEntries)
        }
        entries.append(
            DesktopAlwaysAllowEntry(id: bundleID, added: timestamp, via: via, teamId: validTeam))
    }
    next.desktopAlwaysAllow = entries
    return .success(next)
}
