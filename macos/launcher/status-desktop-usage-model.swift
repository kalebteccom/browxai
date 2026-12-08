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

/// Whether `notice` requires showing the passive notice (row R5: high-reach
/// saved allow). Defense in depth: also triggers if the app is on macOS's
/// built-in high-reach table even if `via` only reported `.alwaysAllow`.
func desktopOpenNeedsPassiveNotice(_ notice: OperatorDesktopOpenNotice) -> Bool {
    notice.via == .alwaysAllowHighReach || desktopHighReachCategory(notice.app) != nil
}

/// Render the localized passive notice for a saved high-reach open (`prompt.desktop.alwaysUsed`),
/// or nil when no passive notice applies (normal R4 open).
/// SECURITY: Never exposes raw bundle IDs or control characters. Falls back to
/// `prompt.appNameFallback` if `facts.displayName` is missing, empty, or looks
/// like a bundle identifier.
func buildDesktopOpenPassiveNotice(
    _ notice: OperatorDesktopOpenNotice,
    facts: DesktopAppFacts,
    strings: AppStrings = .mainBundle
) -> String? {
    guard desktopOpenNeedsPassiveNotice(notice) else { return nil }
    let rawName = facts.displayName ?? ""
    let cleaned = approvalOneLine(rawName, max: approvalAppNameMaxChars)
    let safeName: String
    if cleaned.isEmpty || isValidBundleId(cleaned) || sameBundleId(cleaned, notice.app) {
        safeName = strings.text("prompt.appNameFallback")
    } else {
        safeName = cleaned
    }
    return strings.text("prompt.desktop.alwaysUsed", ["appName": safeName])
}
