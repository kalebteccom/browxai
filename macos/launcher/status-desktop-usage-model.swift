// Pure model for the unsealed, non-security desktop app usage file
// (`desktop-app-usage.json`, RFC 0025 sections 3.1, 3.5 and 8) and the passive
// notice rendered when a saved high-reach allow opens an app (row R5).
//
// SECURITY:
// - `desktop-app-usage.json` stores ONLY canonical lowercased macOS bundle IDs
//   mapped to ISO-8601 UTC last-used timestamps (never window titles, never
//   secrets, never policy state). Losing it loses a display column and nothing
//   else.
// - Strictly bounded to `desktopUsageMaxEntries` (256) entries and
//   `desktopUsageMaxBytes` (64 KiB). Recording a new entry past the cap evicts
//   the oldest timestamps deterministically.
// - Passive notices NEVER expose raw bundle IDs or control characters: they
//   render the sanitized localized bundle display name or `prompt.appNameFallback`
//   through `AppStrings` (`prompt.desktop.alwaysUsed`).

import Foundation

let desktopUsageFileName = "desktop-app-usage.json"
let desktopUsageRelativePath = "Library/Application Support/Browxai/" + desktopUsageFileName
let desktopUsageVersion = 1
/// Same 256-entry cap as the permission lists (RFC 0025 section 3.2).
let desktopUsageMaxEntries = 256
/// Tight upper bound on the usage file size (64 KiB).
let desktopUsageMaxBytes = 64 * 1024
/// Minimum interval between atomic disk flushes per canonical app ID, so a
/// looping agent cannot drive unbounded `fsync` writes.
let desktopUsageWriteIntervalSeconds: TimeInterval = 60

func desktopUsagePath(home: String) -> String {
    home + "/" + desktopUsageRelativePath
}

struct DesktopAppUsage: Equatable {
    let version: Int
    /// Canonical lowercased bundle ID -> ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`).
    let apps: [String: String]

    init(version: Int = desktopUsageVersion, apps: [String: String] = [:]) {
        self.version = version
        self.apps = apps
    }
}

enum DesktopUsageParseError: String, Error, Equatable {
    case invalidJson = "invalid-json"
    case unsupportedVersion = "unsupported-version"
    case unknownKeys = "unknown-keys"
    case invalidApps = "invalid-apps"
    case tooManyEntries = "too-many-entries"
    case invalidEntry = "invalid-entry"
}

private let desktopUsageAllowedKeys: Set<String> = ["version", "apps"]

/// Strictly parse `desktop-app-usage.json` bytes. Rejects unknown keys, wrong
/// versions, non-object `apps`, counts above 256, invalid bundle IDs, built-in
/// permabanned IDs, and malformed timestamps.
func parseDesktopAppUsage(_ data: Data) -> Result<DesktopAppUsage, DesktopUsageParseError> {
    guard data.count <= desktopUsageMaxBytes,
        let obj = try? JSONSerialization.jsonObject(with: data, options: []),
        let dict = obj as? [String: Any]
    else { return .failure(.invalidJson) }
    guard Set(dict.keys).isSubset(of: desktopUsageAllowedKeys) else {
        return .failure(.unknownKeys)
    }
    guard let version = operatorInteger(dict["version"]), version == desktopUsageVersion else {
        return .failure(.unsupportedVersion)
    }
    guard let rawApps = dict["apps"] as? [String: Any] else {
        return .failure(.invalidApps)
    }
    guard rawApps.count <= desktopUsageMaxEntries else {
        return .failure(.tooManyEntries)
    }
    var apps: [String: String] = [:]
    apps.reserveCapacity(rawApps.count)
    for (rawId, rawVal) in rawApps {
        guard let stamp = rawVal as? String,
            !rawId.isEmpty,
            operatorJSLength(rawId) <= operatorMaxDesktopIdChars,
            !operatorHasControlChar(rawId),
            rawId.trimmingCharacters(in: .whitespacesAndNewlines) == rawId,
            isValidBundleId(rawId),
            !isBuiltInPermabanned(rawId),
            isValidDesktopTimestamp(stamp)
        else { return .failure(.invalidEntry) }
        let key = rawId.lowercased()
        if let existing = apps[key], existing > stamp {
            continue
        }
        apps[key] = stamp
    }
    return .success(DesktopAppUsage(version: version, apps: apps))
}

/// Record a saved-allow open for `bundleID` at `date`, returning the updated
/// bounded usage map (or nil if `bundleID` is invalid or built-in banned).
/// When adding a new app exceeds `desktopUsageMaxEntries` (256), evicts the
/// oldest timestamps (tie-breaking by canonical ID) so the file stays bounded.
func recordDesktopAppUse(
    _ current: DesktopAppUsage?,
    bundleID: String,
    at date: Date
) -> DesktopAppUsage? {
    guard !bundleID.isEmpty,
        operatorJSLength(bundleID) <= operatorMaxDesktopIdChars,
        !operatorHasControlChar(bundleID),
        bundleID.trimmingCharacters(in: .whitespacesAndNewlines) == bundleID,
        isValidBundleId(bundleID),
        !isBuiltInPermabanned(bundleID)
    else { return nil }
    var apps = current?.apps ?? [:]
    let key = bundleID.lowercased()
    let stamp = formatDesktopTimestamp(date)
    guard isValidDesktopTimestamp(stamp) else { return nil }
    apps[key] = stamp
    if apps.count > desktopUsageMaxEntries {
        let sorted = apps.sorted { lhs, rhs in
            if lhs.value != rhs.value { return lhs.value < rhs.value }
            return lhs.key < rhs.key
        }
        let dropCount = apps.count - desktopUsageMaxEntries
        for pair in sorted.prefix(dropCount) {
            apps.removeValue(forKey: pair.key)
        }
    }
    return DesktopAppUsage(version: desktopUsageVersion, apps: apps)
}

/// Serialize `usage` deterministically with sorted keys and a trailing newline.
/// Returns nil if the serialized payload exceeds `desktopUsageMaxBytes` or fails
/// self-check re-parsing.
func encodeDesktopAppUsage(_ usage: DesktopAppUsage) -> Data? {
    guard usage.version == desktopUsageVersion, usage.apps.count <= desktopUsageMaxEntries else {
        return nil
    }
    let object: [String: Any] = ["version": usage.version, "apps": usage.apps]
    guard JSONSerialization.isValidJSONObject(object),
        var data = try? JSONSerialization.data(
            withJSONObject: object,
            options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
    else { return nil }
    data.append(0x0A)
    guard data.count <= desktopUsageMaxBytes else { return nil }
    guard case .success = parseDesktopAppUsage(data) else { return nil }
    return data
}

/// Structured passive notice for an R5 high-reach saved-allow open (RFC 0025
/// section 1.4 Option D, Slice P8): drives both the menu-bar status-item /
/// popover line and the passive macOS user notification (no click required).
/// Never carries raw bundle IDs, window titles, or user content.
struct DesktopOpenPassiveNotice: Equatable {
    /// Sanitized localized display name (or `prompt.appNameFallback`).
    let appName: String
    /// Localized one-line status message (`prompt.desktop.alwaysUsed`).
    let message: String
    /// Localized action button title (`prompt.desktop.alwaysUsed.action`).
    let actionTitle: String
    /// Passive notification title.
    let notificationTitle: String
    /// Passive notification body (same localized, value-free `message`).
    let notificationBody: String

    /// Status-item / popover feedback row with an "Open Settings" action button.
    var feedback: ActionFeedback {
        ActionFeedback(message: message, actionTitle: actionTitle, action: .openDesktopAppsSettings)
    }
}

/// Injectable seam for posting a passive macOS user notification on every R5
/// high-reach saved-allow open (RFC 0025 section 1.4 Option D). No click
/// required; implementations must no-op gracefully when notification permission
/// is denied or when running outside an app bundle.
protocol DesktopOpenUserNotifier: AnyObject {
    func postPassiveNotice(_ notice: DesktopOpenPassiveNotice)
}

/// No-op user notifier used by default in headless/test environments.
final class NoopDesktopOpenUserNotifier: DesktopOpenUserNotifier {
    func postPassiveNotice(_ notice: DesktopOpenPassiveNotice) {}
}

/// Whether `notice` requires showing the passive notice (row R5: high-reach
/// saved allow). Defense in depth: also triggers if the app is on macOS's
/// built-in high-reach table or carries a structural high-reach Info.plist
/// category even if `via` only reported `.alwaysAllow`.
func desktopOpenNeedsPassiveNotice(
    _ notice: OperatorDesktopOpenNotice,
    appCategoryType: String? = nil
) -> Bool {
    notice.via == .alwaysAllowHighReach
        || desktopHighReachCategory(notice.app, appCategoryType: appCategoryType) != nil
}

/// Build the localized passive notice payload for a saved high-reach open
/// (`prompt.desktop.alwaysUsed` + `prompt.desktop.alwaysUsed.action`), or nil
/// when no passive notice applies (normal R4 open).
/// SECURITY: Never exposes raw bundle IDs, window titles, or control characters.
/// Falls back to `prompt.appNameFallback` if `facts.displayName` is missing,
/// empty, or looks like a bundle identifier.
func buildDesktopOpenPassiveNoticePayload(
    _ notice: OperatorDesktopOpenNotice,
    facts: DesktopAppFacts,
    strings: AppStrings = .mainBundle
) -> DesktopOpenPassiveNotice? {
    guard desktopOpenNeedsPassiveNotice(notice, appCategoryType: facts.appCategoryType) else { return nil }
    let rawName = facts.displayName ?? ""
    let cleaned = approvalOneLine(rawName, max: approvalAppNameMaxChars)
    let safeName: String
    if cleaned.isEmpty || isValidBundleId(cleaned) || sameBundleId(cleaned, notice.app) {
        safeName = strings.text("prompt.appNameFallback")
    } else {
        safeName = cleaned
    }
    let message = strings.text("prompt.desktop.alwaysUsed", ["appName": safeName])
    let actionTitle = strings.text("prompt.desktop.alwaysUsed.action")
    return DesktopOpenPassiveNotice(
        appName: safeName,
        message: message,
        actionTitle: actionTitle,
        notificationTitle: "Browxai",
        notificationBody: message)
}

/// Render the localized passive notice line for a saved high-reach open
/// (`prompt.desktop.alwaysUsed`), or nil when no passive notice applies.
func buildDesktopOpenPassiveNotice(
    _ notice: OperatorDesktopOpenNotice,
    facts: DesktopAppFacts,
    strings: AppStrings = .mainBundle
) -> String? {
    buildDesktopOpenPassiveNoticePayload(notice, facts: facts, strings: strings)?.message
}

// MARK: - Live desktop-lists filtering and reconnect sync (RFC 0025 P6)

/// File-sourced allows eligible for live `desktop-lists.alwaysAllow` (matches
/// `fileSourceAllowIds(for:)` in status-daemon-env-model.swift):
/// excludes high-reach entries with `via: .migrated` and legacy v1 `desktopApps`
/// high-reach entries so they stay R7 (ask every open, box hidden) until
/// explicitly confirmed in Settings with owner authentication (RFC 0025 section 3.1).
func liveDesktopAlwaysAllowIds(for settings: DaemonSettings) -> [String] {
    if let entries = settings.desktopAlwaysAllow {
        return entries.compactMap { entry in
            if entry.via == .migrated && desktopHighReachCategory(entry.id) != nil {
                return nil
            }
            return entry.id
        }
    }
    if let legacy = settings.desktopApps {
        return legacy.filter { desktopHighReachCategory($0) == nil }
    }
    return []
}

/// Verified signer `teamId` bindings for entries eligible for live
/// `desktop-lists.alwaysAllow` (RFC 0025 P7).
func liveDesktopAlwaysAllowTeams(for settings: DaemonSettings) -> [String: String] {
    guard let entries = settings.desktopAlwaysAllow else { return [:] }
    var out: [String: String] = [:]
    for entry in entries {
        if entry.via == .migrated && desktopHighReachCategory(entry.id) != nil {
            continue
        }
        guard isValidBundleId(entry.id), !isBuiltInPermabanned(entry.id),
            let teamId = entry.teamId, isValidDesktopSignerTeamId(teamId)
        else { continue }
        out[entry.id] = teamId
    }
    return out
}

/// Build the verified `OperatorDesktopLists` frame payload to send to the daemon
/// on connect/reconnect or after a sealed write (RFC 0025 sections 3.4 and 3.5).
/// - Verified v2 seal: sends filtered `liveDesktopAlwaysAllowIds(for:)` plus
///   verified signer `alwaysAllowTeams` and the union of file bans + keychain
///   `mirroredPermaban`.
/// - Broken/stale/locked seal or absent/unreadable/invalid file: sends empty
///   `alwaysAllow: []` and all valid file/mirrored bans (fail closed; never
///   pushes unverified allows).
/// - Legacy unmigrated v1 file (no keychain key yet): returns nil so unverified
///   v1 allows are never pushed over `desktop-lists` and the startup v1 handoff
///   is preserved untouched.
func buildLiveDesktopListsPayload(
    settingsState: DaemonSettingsState,
    keychain: DesktopSealKeychainRead
) -> OperatorDesktopLists? {
    let mirrored = keychain.mirroredPermaban
    switch settingsState {
    case .valid(let settings):
        let seal = verifyDesktopListsSeal(settings: settings, keychain: keychain)
        if seal == .legacyUnmigratedV1 { return nil }
        let allows: [String]
        let teams: [String: String]
        if seal == .verified {
            allows = liveDesktopAlwaysAllowIds(for: settings).filter {
                isValidBundleId($0) && !isBuiltInPermabanned($0)
            }
            teams = liveDesktopAlwaysAllowTeams(for: settings)
        } else {
            allows = []
            teams = [:]
        }
        let bans = unionDesktopLists(settings.permabannedDesktopIds, mirrored).filter {
            isValidBundleId($0) && !isBuiltInPermabanned($0)
        }
        return OperatorDesktopLists(alwaysAllow: allows, permaban: bans, alwaysAllowTeams: teams)
    case .absent, .unreadable, .invalid:
        let bans = unionDesktopLists(mirrored, []).filter {
            isValidBundleId($0) && !isBuiltInPermabanned($0)
        }
        return OperatorDesktopLists(alwaysAllow: [], permaban: bans)
    }
}

// MARK: - Per-app disk write coalescing

/// Tracks in-memory desktop app usage and throttles atomic disk flushes to at
/// most one write per canonical app ID per `minInterval` seconds (default 60s).
struct DesktopUsageWriteCoalescer {
    let minInterval: TimeInterval
    private(set) var usage: DesktopAppUsage
    private var lastDiskWriteByApp: [String: Date] = [:]

    init(
        initial: DesktopAppUsage? = nil,
        minInterval: TimeInterval = desktopUsageWriteIntervalSeconds
    ) {
        self.minInterval = minInterval
        self.usage = initial ?? DesktopAppUsage()
    }

    /// Record an open for `bundleID` at `date`. Updates the in-memory `usage`
    /// map immediately and returns `true` iff a disk flush should run now
    /// (first write for this app ID, or `>= minInterval` seconds since its last
    /// disk flush). Returns `false` for invalid/banned IDs or throttled repeats.
    mutating func recordAndShouldFlush(bundleID: String, at date: Date) -> Bool {
        guard let updated = recordDesktopAppUse(usage, bundleID: bundleID, at: date) else {
            return false
        }
        usage = updated
        let key = bundleID.lowercased()
        if let last = lastDiskWriteByApp[key] {
            let elapsed = date.timeIntervalSince(last)
            if elapsed >= 0 && elapsed < minInterval {
                return false
            }
        }
        lastDiskWriteByApp[key] = date
        if lastDiskWriteByApp.count > desktopUsageMaxEntries {
            let liveKeys = Set(usage.apps.keys)
            lastDiskWriteByApp = lastDiskWriteByApp.filter { liveKeys.contains($0.key) }
        }
        return true
    }
}
