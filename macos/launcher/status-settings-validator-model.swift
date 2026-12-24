// Pure Swift validators and serializers for the settings registry (RFC 0023
// sections 2.1, 2.2 and 2.4). No AppKit and no IO.
//
// Implements the closed set of 36 named validators in
// `src/settings/settings-validators.ts` with identical acceptance rules,
// refusal codes, length/item caps and env serialization. Pinned against
// `test/fixtures/app-settings/settings-registry.json` and
// `test/fixtures/app-settings/settings-v2-handoff.json`.

import Darwin
import Foundation

// MARK: - Limits and canonical tables

/// Maximum UTF-16 length for any single setting string or list item (env spawn safety).
let maxSettingStringLength = 4096

/// Maximum length of a valid npm package name (matches `MAX_NPM_PACKAGE_NAME_LENGTH`).
let maxNpmPackageNameLength = 214

/// Maximum number of items in any setting list or map (except desktop lists, which use `maxDesktopListEntries`).
let maxSettingListItems = 64

/// Maximum safe integer magnitude representable losslessly in JSON (`2^53 - 1`).
let maxSafeSettingInt: Int64 = 9_007_199_254_740_991

private let hardLineCapabilities: Set<String> = ["operator-channel", "live-view"]

private let settableCapabilities: Set<String> = Set(
    capabilityTierTable.map(\.name).filter { !hardLineCapabilities.contains($0) }
)

private let allConfirmHooks: Set<String> = [
    "navigate_off_allowlist",
    "file_download",
    "file_upload",
    "byob_action",
    "native_device_app",
    "native_desktop_app",
    "native_secret_type",
]

private let implementedEngines: Set<String> = [
    "chromium",
    "firefox",
    "webkit",
    "android",
    "safari",
    "ios-app",
    "android-app",
    "electron",
    "macos-app",
    "windows-app",
    "linux-app",
]

private let iosTargets: Set<String> = ["simulator", "device"]
private let captchaProviders: Set<String> = ["2captcha", "capmonster"]
private let credentialsProviders: Set<String> = ["oathtool", "1password", "bitwarden", "lastpass", "none"]
private let chromiumSandboxModes: Set<String> = ["auto", "on", "off"]
private let toolListModes: Set<String> = ["all", "enabled"]
private let toolProfiles: Set<String> = ["full", "core", "agy-compact"]
private let capabilityGatedSchemes: Set<String> = ["file", "javascript", "chrome-extension", "moz-extension"]
private let attachLoopbackHosts: Set<String> = ["127.0.0.1", "localhost", "::1", "[::1]"]
private let captchaLoopbackHosts: Set<String> = ["127.0.0.1", "[::1]", "::1", "localhost"]

// MARK: - Typed values and diagnostics

/// A validated JSON value stored under `"settings"` in a version 2 settings file.
enum SettingValue: Equatable {
    case bool(Bool)
    case int(Int)
    case string(String)
    case stringList([String])
    case originMap([String: [String]])
    case viewport(width: Int, height: Int)
}

/// Outcome of validating one raw JSON value against a named registry validator.
enum SettingValidationResult: Equatable {
    case valid(SettingValue)
    case invalid(code: String)
}

/// How the parser resolved a non-fatal invalid value under `onInvalid`.
enum SettingDiagnosticAction: String, Equatable {
    case ignored
    case strictest
}

/// Safe diagnostic recorded for an `onInvalid: ignore` or `onInvalid: strictest`
/// setting value. Names only the static registry `id` and refusal `code`, never the value.
struct SettingDiagnostic: Equatable {
    let id: String
    let code: String
    let action: SettingDiagnosticAction
}

// MARK: - Primitive character and syntax helpers

/// Reject C0/DEL/C1 controls, Unicode line/paragraph separators, bidi controls/isolates,
/// and zero-width/BOM characters that spoof paths, URLs, or UI display.
private func hasSettingControlChar(_ s: String) -> Bool {
    for scalar in s.unicodeScalars {
        let code = scalar.value
        if code <= 0x1F || code == 0x7F { return true }
        if code >= 0x80 && code <= 0x9F { return true }
        if code == 0x2028 || code == 0x2029 { return true }
        if code == 0x061C || code == 0x200E || code == 0x200F
            || (code >= 0x202A && code <= 0x202E)
            || (code >= 0x2066 && code <= 0x2069)
        {
            return true
        }
        if (code >= 0x200B && code <= 0x200D) || code == 0xFEFF { return true }
    }
    return false
}

private func isTrimmedNonEmptySettingString(_ s: String) -> Bool {
    !s.isEmpty
        && s.utf16.count <= maxSettingStringLength
        && s.trimmingCharacters(in: .whitespacesAndNewlines) == s
        && !hasSettingControlChar(s)
}

private func isSafeSettingInt(_ raw: Any) -> Int? {
    guard let num = raw as? NSNumber, !isJSONBool(num) else { return nil }
    let d = num.doubleValue
    guard d.isFinite, d == floor(d), abs(d) <= Double(maxSafeSettingInt) else { return nil }
    return Int(d)
}

private func isLowerAlpha(_ v: UInt32) -> Bool { v >= 0x61 && v <= 0x7A }
private func isUpperAlpha(_ v: UInt32) -> Bool { v >= 0x41 && v <= 0x5A }
private func isAsciiAlpha(_ v: UInt32) -> Bool { isLowerAlpha(v) || isUpperAlpha(v) }
private func isAsciiDigit(_ v: UInt32) -> Bool { v >= 0x30 && v <= 0x39 }

/// `^[a-z][a-z0-9+.-]*$`
private func isValidSchemeName(_ s: String) -> Bool {
    let scalars = Array(s.unicodeScalars)
    guard let first = scalars.first, isLowerAlpha(first.value) else { return false }
    for scalar in scalars.dropFirst() {
        let v = scalar.value
        if !(isLowerAlpha(v) || isAsciiDigit(v) || v == 0x2B || v == 0x2E || v == 0x2D) {
            return false
        }
    }
    return true
}

/// `^[A-Za-z][A-Za-z0-9+.-]*$` (case-insensitive URL scheme prefix check).
private func isValidURLScheme(_ s: String) -> Bool {
    let scalars = Array(s.unicodeScalars)
    guard let first = scalars.first, isAsciiAlpha(first.value) else { return false }
    for scalar in scalars.dropFirst() {
        let v = scalar.value
        if !(isAsciiAlpha(v) || isAsciiDigit(v) || v == 0x2B || v == 0x2E || v == 0x2D) {
            return false
        }
    }
    return true
}

/// `^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+$`
private func isValidAndroidPackageName(_ s: String) -> Bool {
    let parts = s.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count >= 2 else { return false }
    guard let firstPart = parts.first, let firstScalar = firstPart.unicodeScalars.first,
        isAsciiAlpha(firstScalar.value)
    else { return false }
    for part in parts {
        guard !part.isEmpty else { return false }
        for scalar in part.unicodeScalars {
            let v = scalar.value
            if !(isAsciiAlpha(v) || isAsciiDigit(v) || v == 0x5F) { return false }
        }
    }
    return true
}

/// `^emulator-\d+$`
private func isEmulatorSerial(_ s: String) -> Bool {
    guard s.hasPrefix("emulator-") else { return false }
    let suffix = s.dropFirst("emulator-".count)
    guard !suffix.isEmpty else { return false }
    return suffix.unicodeScalars.allSatisfy { isAsciiDigit($0.value) }
}

/// `^[A-Z][A-Z0-9_]*$`
private func isValidSecretName(_ s: String) -> Bool {
    let scalars = Array(s.unicodeScalars)
    guard let first = scalars.first, isUpperAlpha(first.value) else { return false }
    return scalars.dropFirst().allSatisfy { scalar in
        let v = scalar.value
        return isUpperAlpha(v) || isAsciiDigit(v) || v == 0x5F
    }
}

private func isValidNpmNameSegment(_ s: Substring) -> Bool {
    let scalars = Array(s.unicodeScalars)
    guard let first = scalars.first else { return false }
    let f = first.value
    let firstOk = isLowerAlpha(f) || isAsciiDigit(f) || f == 0x2D || f == 0x7E
    guard firstOk else { return false }
    for scalar in scalars.dropFirst() {
        let v = scalar.value
        let ok = isLowerAlpha(v) || isAsciiDigit(v)
            || v == 0x2D || v == 0x2E || v == 0x5F || v == 0x7E
        if !ok { return false }
    }
    return true
}

/// Strict npm package-name validator matching `isValidNpmPackageName` in
/// `src/util/npm-package-name.ts`: lowercase ASCII only, optional single
/// `@scope/`, characters `[a-z0-9._~-]`, no leading `.` or `_`, length 1..214.
func isValidNpmPackageName(_ s: String) -> Bool {
    guard !s.isEmpty, s.utf16.count <= maxNpmPackageNameLength else { return false }
    if s.hasPrefix("@") {
        let rest = s.dropFirst()
        guard let slash = rest.firstIndex(of: "/") else { return false }
        let scope = rest[..<slash]
        let name = rest[rest.index(after: slash)...]
        guard !name.contains("/") else { return false }
        return isValidNpmNameSegment(scope) && isValidNpmNameSegment(name)
    }
    return isValidNpmNameSegment(s[...])
}

/// `^[A-Za-z0-9][A-Za-z0-9 ._@+:/-]{0,127}$`
private func isValidCredentialAccount(_ s: String) -> Bool {
    let scalars = Array(s.unicodeScalars)
    guard !scalars.isEmpty, scalars.count <= 128 else { return false }
    let first = scalars[0].value
    guard isAsciiAlpha(first) || isAsciiDigit(first) else { return false }
    for scalar in scalars.dropFirst() {
        let v = scalar.value
        let ok = isAsciiAlpha(v) || isAsciiDigit(v)
            || v == 0x20 || v == 0x2E || v == 0x5F || v == 0x40
            || v == 0x2B || v == 0x3A || v == 0x2F || v == 0x2D
        if !ok { return false }
    }
    return true
}

// MARK: - Strict URL and origin parsing

private struct ParsedSettingURL {
    let scheme: String
    let host: String?
    let hasUserinfo: Bool
    let path: String
    let hasQuery: Bool
    let hasFragment: Bool
}

private func parseStrictSettingURL(_ raw: String) -> ParsedSettingURL? {
    guard isTrimmedNonEmptySettingString(raw) else { return nil }
    // Reject raw whitespace inside URL strings (matches strict URL input expectations).
    if raw.unicodeScalars.contains(where: { CharacterSet.whitespacesAndNewlines.contains($0) }) {
        return nil
    }
    guard let components = URLComponents(string: raw),
        let schemeRaw = components.scheme,
        isValidURLScheme(schemeRaw)
    else { return nil }
    let scheme = schemeRaw.lowercased()

    // Check explicit authority after `://` for `@` userinfo and valid port range.
    var rawHasUserinfo = components.user != nil || components.password != nil
    if let range = raw.range(of: "://") {
        let afterScheme = raw[range.upperBound...]
        let authorityEnd = afterScheme.firstIndex(where: { $0 == "/" || $0 == "?" || $0 == "#" }) ?? afterScheme.endIndex
        let authority = afterScheme[..<authorityEnd]
        if authority.contains("@") { rawHasUserinfo = true }
    }
    if let port = components.port, port < 0 || port > 65535 {
        return nil
    }
    let specialSchemes: Set<String> = ["http", "https", "ws", "wss", "ftp"]
    if specialSchemes.contains(scheme) {
        guard raw.range(of: "://") != nil,
            let host = components.host, !host.isEmpty
        else { return nil }
    }
    let host = components.host.map { $0.lowercased() }
    return ParsedSettingURL(
        scheme: scheme,
        host: host,
        hasUserinfo: rawHasUserinfo,
        path: components.path,
        hasQuery: components.query != nil || raw.contains("?"),
        hasFragment: components.fragment != nil || raw.contains("#")
    )
}

private func isIosLoopbackHost(_ hostname: String) -> Bool {
    var h = hostname.lowercased()
    if h.hasPrefix("[") { h.removeFirst() }
    if h.hasSuffix("]") { h.removeLast() }
    if h == "localhost" || h.hasSuffix(".localhost") { return true }
    if h == "::1" || h == "::" || h == "0.0.0.0" { return true }
    if h.hasPrefix("127.") { return true }
    if h.hasPrefix("::ffff:") {
        let tail = String(h.dropFirst("::ffff:".count))
        if tail.hasPrefix("127.") || tail == "0.0.0.0" || tail == "0:0" { return true }
        if tail.hasPrefix("7f"), tail.count >= 5 {
            let idx4 = tail.index(tail.startIndex, offsetBy: 4)
            let hexPart = tail[tail.index(tail.startIndex, offsetBy: 2)..<idx4]
            if tail[idx4] == ":", hexPart.allSatisfy({ $0.isHexDigit }) { return true }
        }
    }
    return false
}

/// Matches `parseScopeEntry` in `src/util/secret-scope.ts`.
private func isValidScopeOrigin(_ raw: String) -> Bool {
    guard isTrimmedNonEmptySettingString(raw), !raw.contains(","), !raw.contains("|") else {
        return false
    }
    if raw.contains("*") { return false }
    let hasScheme: Bool
    if let sep = raw.range(of: "://") {
        hasScheme = isValidURLScheme(String(raw[..<sep.lowerBound]))
    } else {
        hasScheme = false
    }
    if !hasScheme {
        for ch in raw {
            if ch == "/" || ch == "?" || ch == "#" || ch == "@" || ch == "\\" || ch.isWhitespace {
                return false
            }
        }
    }
    let candidate = hasScheme ? raw : "https://\(raw)"
    guard let parsed = parseStrictSettingURL(candidate) else { return false }
    let pathOk = parsed.path.isEmpty || parsed.path == "/"
    guard !parsed.hasUserinfo, !parsed.hasQuery, !parsed.hasFragment, pathOk,
        let host = parsed.host, !host.isEmpty
    else { return false }
    return true
}

// MARK: - Path normalization and validation

private func normalizePosixSegments(_ segments: [String]) -> [String] {
    var out: [String] = []
    for seg in segments {
        if seg.isEmpty || seg == "." { continue }
        if seg == ".." {
            if !out.isEmpty { out.removeLast() }
            continue
        }
        out.append(seg)
    }
    return out
}

/// Strip macOS Firmlink and volume-mount aliases (`/System/Volumes/Data/...`,
/// and `/Volumes/<vol>` mounts pointing at home roots or the Data volume) before
/// broad/app-support checks.
private func stripMacOSVolumeAlias(_ lower: [String]) -> [String] {
    var cur = lower
    if cur.count >= 3 && cur[0] == "volumes"
        && (cur[2] == "users" || cur[2] == "home"
            || (cur.count >= 5 && cur[2] == "system" && cur[3] == "volumes" && cur[4] == "data"))
    {
        cur = Array(cur.dropFirst(2))
    }
    if cur.count >= 3 && cur[0] == "system" && cur[1] == "volumes" && cur[2] == "data" {
        cur = Array(cur.dropFirst(3))
    }
    return cur
}

private func isAppSupportRelative(_ rel: ArraySlice<String>) -> Bool {
    guard let first = rel.first, first == "library" else { return false }
    if rel.count == 1 { return true }
    let second = rel[rel.index(after: rel.startIndex)]
    if rel.count == 2 { return second == "application support" }
    let third = rel[rel.index(rel.startIndex, offsetBy: 2)]
    return second == "application support" && third == "browxai"
}

private func runtimeHomeSegmentLists() -> [[String]] {
    var out: [[String]] = []
    func add(_ rawPath: String) {
        guard rawPath.hasPrefix("/") else { return }
        let segs = stripMacOSVolumeAlias(
            normalizePosixSegments(
                rawPath.dropFirst().split(separator: "/", omittingEmptySubsequences: false).map(String.init)
            ).map { $0.lowercased() })
        guard !segs.isEmpty else { return }
        if !out.contains(segs) {
            out.append(segs)
        }
    }
    let home = NSHomeDirectory()
    add(home)
    var realBuf = [CChar](repeating: 0, count: Int(PATH_MAX) + 1)
    if Darwin.realpath(home, &realBuf) != nil {
        add(String(cString: realBuf))
    }
    return out
}

private func checkNormalizedDirSegments(_ rawLower: [String]) -> String? {
    let lower = stripMacOSVolumeAlias(rawLower)
    if lower.isEmpty { return "path-too-broad" }
    if (lower[0] == "users" || lower[0] == "home") && lower.count <= 2 {
        return "path-too-broad"
    }
    if lower[0] == "root" && lower.count == 1 {
        return "path-too-broad"
    }
    if lower.count == 2 && lower[0] == "var" && lower[1] == "root" {
        return "path-too-broad"
    }
    if lower.count == 3 && lower[0] == "private" && lower[1] == "var" && lower[2] == "root" {
        return "path-too-broad"
    }
    if (lower[0] == "users" || lower[0] == "home") && lower.count >= 3 {
        if isAppSupportRelative(lower[2...]) { return "path-app-support" }
    }
    if lower[0] == "root" && lower.count >= 2 {
        if isAppSupportRelative(lower[1...]) { return "path-app-support" }
    }
    if lower.count >= 3 && lower[0] == "var" && lower[1] == "root" {
        if isAppSupportRelative(lower[2...]) { return "path-app-support" }
    }
    if lower.count >= 4 && lower[0] == "private" && lower[1] == "var" && lower[2] == "root" {
        if isAppSupportRelative(lower[3...]) { return "path-app-support" }
    }
    for homeSegs in runtimeHomeSegmentLists() {
        guard lower.count >= homeSegs.count else { continue }
        var matches = true
        for i in 0..<homeSegs.count {
            if lower[i] != homeSegs[i] {
                matches = false
                break
            }
        }
        guard matches else { continue }
        if lower.count == homeSegs.count { return "path-too-broad" }
        if isAppSupportRelative(lower[homeSegs.count...]) { return "path-app-support" }
    }
    return nil
}

private func readPosixSymlinkTarget(_ path: String) -> String? {
    var buf = [CChar](repeating: 0, count: Int(PATH_MAX) + 1)
    let len = readlink(path, &buf, buf.count - 1)
    guard len > 0 else { return nil }
    buf[len] = 0
    return String(cString: buf)
}

private enum DiskPathResolution {
    case resolved(String)
    case notFound
    case symlinkLoop
}

/// Resolve an absolute path (or its nearest existing ancestor) via `realpath`,
/// also following dangling symlinks up to 16 hops so symlinks targeting
/// Application Support are blocked even when their leaf does not exist yet.
/// Exceeding 16 hops or hitting a symlink loop fails CLOSED with `.symlinkLoop`.
private func resolveOnDiskDirPath(_ absPath: String) -> DiskPathResolution {
    var current = absPath
    var visitedLinks = Set<String>()
    for _ in 0..<16 {
        var tail: [String] = []
        var probe = current
        var followedDangling = false
        for _ in 0..<256 {
            var realBuf = [CChar](repeating: 0, count: Int(PATH_MAX) + 1)
            errno = 0
            if Darwin.realpath(probe, &realBuf) != nil {
                let real = String(cString: realBuf)
                if tail.isEmpty { return .resolved(real) }
                let joined = (real == "/" ? "" : real) + "/" + tail.reversed().joined(separator: "/")
                let norm = normalizePosixSegments(
                    joined.dropFirst().split(separator: "/", omittingEmptySubsequences: false).map(String.init))
                return .resolved("/" + norm.joined(separator: "/"))
            }
            if errno == ELOOP {
                return .symlinkLoop
            }
            var st = stat()
            errno = 0
            if lstat(probe, &st) == 0, (st.st_mode & S_IFMT) == S_IFLNK {
                if !visitedLinks.insert(probe).inserted {
                    return .symlinkLoop
                }
                guard let target = readPosixSymlinkTarget(probe) else {
                    return .symlinkLoop
                }
                let parent = (probe as NSString).deletingLastPathComponent
                let resolvedTarget: String
                if target.hasPrefix("/") {
                    resolvedTarget = target
                } else {
                    resolvedTarget = (parent == "/" ? "" : parent) + "/" + target
                }
                let withTail = tail.isEmpty
                    ? resolvedTarget
                    : resolvedTarget + "/" + tail.reversed().joined(separator: "/")
                let norm = normalizePosixSegments(
                    withTail.dropFirst().split(separator: "/", omittingEmptySubsequences: false).map(String.init))
                current = "/" + norm.joined(separator: "/")
                followedDangling = true
                break
            } else if errno == ELOOP {
                return .symlinkLoop
            }
            let parent = (probe as NSString).deletingLastPathComponent
            if parent == probe || parent.isEmpty { return .notFound }
            let base = (probe as NSString).lastPathComponent
            if !base.isEmpty && base != "/" { tail.append(base) }
            probe = parent
        }
        if !followedDangling { return .notFound }
    }
    return .symlinkLoop
}

private func validatePathValue(_ raw: Any, mode: String) -> SettingValidationResult {
    guard let v = jsonString(raw) else { return .invalid(code: "invalid-path") }
    if v.utf16.count > maxSettingStringLength { return .invalid(code: "string-too-long") }
    guard isTrimmedNonEmptySettingString(v) else { return .invalid(code: "invalid-path") }

    if mode == "absolute" {
        guard v.hasPrefix("/") else { return .invalid(code: "path-not-absolute") }
        let rawSegs = v.dropFirst().split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        let segs = normalizePosixSegments(rawSegs)
        if segs.isEmpty { return .invalid(code: "path-too-broad") }
        if "/\(segs.joined(separator: "/"))" != v { return .invalid(code: "path-not-normalized") }
        return .valid(.string(v))
    }

    // RFC 0023 section 4 refusals for workspace-path and profile-dir-path:
    // normalize `.`, `..`, repeated `/`, and macOS Firmlink/volume aliases, then
    // re-check the realpath-resolved target on disk to block symlinks into App Support.
    let rawSegs: [String]
    let cleanReturnPath: String
    let expandedAbs: String
    var escapesTilde = false

    if v == "~" {
        rawSegs = ["Users", "__home__"]
        cleanReturnPath = "~"
        expandedAbs = NSHomeDirectory()
    } else if v.hasPrefix("~/") {
        let relRaw = v.dropFirst(2).split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        rawSegs = ["Users", "__home__"] + relRaw
        var relClean: [String] = []
        for seg in relRaw {
            if seg.isEmpty || seg == "." { continue }
            if seg == ".." {
                if relClean.isEmpty {
                    escapesTilde = true
                    break
                }
                relClean.removeLast()
            } else {
                relClean.append(seg)
            }
        }
        cleanReturnPath = "~/" + relClean.joined(separator: "/")
        let homeSegs = NSHomeDirectory()
            .drop(while: { $0 == "/" })
            .split(separator: "/", omittingEmptySubsequences: false)
            .map(String.init)
        let normExpanded = normalizePosixSegments(homeSegs + relRaw)
        expandedAbs = "/" + normExpanded.joined(separator: "/")
    } else if v.hasPrefix("/") {
        rawSegs = v.dropFirst().split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        let normSegs = normalizePosixSegments(rawSegs)
        cleanReturnPath = "/" + normSegs.joined(separator: "/")
        expandedAbs = cleanReturnPath
    } else {
        return .invalid(code: "path-not-absolute")
    }

    let segs = normalizePosixSegments(rawSegs)
    if let lexicalErr = checkNormalizedDirSegments(segs.map { $0.lowercased() }) {
        return .invalid(code: lexicalErr)
    }
    if escapesTilde {
        return .invalid(code: "path-not-normalized")
    }

    switch resolveOnDiskDirPath(expandedAbs) {
    case .symlinkLoop:
        return .invalid(code: "path-not-normalized")
    case .resolved(let resolved):
        let resolvedSegs = normalizePosixSegments(
            resolved.drop(while: { $0 == "/" })
                .split(separator: "/", omittingEmptySubsequences: false)
                .map(String.init))
        if let resolvedErr = checkNormalizedDirSegments(resolvedSegs.map { $0.lowercased() }) {
            return .invalid(code: resolvedErr)
        }
    case .notFound:
        break
    }
    return .valid(.string(cleanReturnPath))
}

// MARK: - Array, URL, enum and map validators

private func validateStringArray(
    _ raw: Any,
    nonEmpty: Bool = false,
    caseInsensitiveUnique: Bool = false,
    maxItems: Int = maxSettingListItems,
    itemCheck: (String) -> String?
) -> SettingValidationResult {
    guard let list = raw as? [Any] else { return .invalid(code: "not-a-list") }
    if nonEmpty && list.isEmpty { return .invalid(code: "empty-list") }
    if list.count > maxItems { return .invalid(code: "too-many-items") }
    var out: [String] = []
    var seen = Set<String>()
    for item in list {
        guard let s = jsonString(item) else { return .invalid(code: "item-not-string") }
        if s.utf16.count > maxSettingStringLength { return .invalid(code: "string-too-long") }
        if let err = itemCheck(s) { return .invalid(code: err) }
        let key = caseInsensitiveUnique ? s.lowercased() : s
        if !seen.insert(key).inserted { return .invalid(code: "duplicate-item") }
        out.append(s)
    }
    return .valid(.stringList(out))
}

private func checkBundleIdValidatorItem(_ item: String) -> String? {
    if item.utf16.count > maxDesktopIdLength { return "string-too-long" }
    guard isValidBundleId(item) else { return "invalid-bundle-id" }
    if let ban = builtInPermabanMatch(item) {
        return ban.isSelf ? "self-bundle-id" : "built-in-ban"
    }
    return nil
}

private func validateURLValue(_ raw: Any, mode: String) -> SettingValidationResult {
    guard let v = jsonString(raw) else { return .invalid(code: "invalid-url") }
    if v.utf16.count > maxSettingStringLength { return .invalid(code: "string-too-long") }
    guard let parsed = parseStrictSettingURL(v) else { return .invalid(code: "invalid-url") }
    if mode == "absolute" { return .valid(.string(v)) }
    if parsed.hasUserinfo { return .invalid(code: "url-userinfo-not-allowed") }
    let host = parsed.host ?? ""
    switch mode {
    case "loopback":
        guard ["http", "https", "ws", "wss"].contains(parsed.scheme) else {
            return .invalid(code: "invalid-scheme")
        }
        return attachLoopbackHosts.contains(host) ? .valid(.string(v)) : .invalid(code: "non-loopback-host")
    case "non-loopback-http":
        guard parsed.scheme == "http" || parsed.scheme == "https" else {
            return .invalid(code: "invalid-scheme")
        }
        return isIosLoopbackHost(host) ? .invalid(code: "loopback-host") : .valid(.string(v))
    case "https-or-loopback":
        if parsed.scheme == "https" { return .valid(.string(v)) }
        if parsed.scheme == "http" && captchaLoopbackHosts.contains(host) { return .valid(.string(v)) }
        return .invalid(code: "https-required")
    default:
        return .invalid(code: "invalid-url")
    }
}

private func validateEnumValue(_ raw: Any, allowed: Set<String>, code: String) -> SettingValidationResult {
    guard let v = jsonString(raw) else { return .invalid(code: code) }
    if v.utf16.count > maxSettingStringLength { return .invalid(code: "string-too-long") }
    return allowed.contains(v) ? .valid(.string(v)) : .invalid(code: code)
}

private func validateViewportValue(_ raw: Any) -> SettingValidationResult {
    guard let obj = raw as? [String: Any] else { return .invalid(code: "not-an-object") }
    guard obj.count == 2,
        let wRaw = obj["width"], let hRaw = obj["height"],
        let width = isSafeSettingInt(wRaw), width > 0,
        let height = isSafeSettingInt(hRaw), height > 0
    else { return .invalid(code: "invalid-viewport") }
    return .valid(.viewport(width: width, height: height))
}

private func validateCredentialOriginsMapValue(_ raw: Any) -> SettingValidationResult {
    guard let obj = raw as? [String: Any] else { return .invalid(code: "not-an-object") }
    if obj.count > maxSettingListItems { return .invalid(code: "too-many-items") }
    var out: [String: [String]] = [:]
    for account in obj.keys.sorted() {
        if account.utf16.count > maxSettingStringLength { return .invalid(code: "string-too-long") }
        guard isValidCredentialAccount(account), !account.contains(","), !account.contains("=") else {
            return .invalid(code: "invalid-account")
        }
        let rawOrigins = obj[account]!
        switch validateStringArray(rawOrigins, nonEmpty: true, itemCheck: { entry in
            isValidScopeOrigin(entry) ? nil : "invalid-scope-origin"
        }) {
        case .invalid(let code):
            return .invalid(code: code)
        case .valid(.stringList(let origins)):
            out[account] = origins
        case .valid:
            return .invalid(code: "not-a-list")
        }
    }
    return .valid(.originMap(out))
}

// MARK: - Public validator & serialization API

/// Validate one raw JSON value against a named registry validator from
/// `src/settings/registry.json`. Returns `.valid(SettingValue)` or `.invalid(code:)`.
func validateSettingJSONValue(validator: String, raw: Any) -> SettingValidationResult {
    switch validator {
    case "capability-list":
        return validateStringArray(raw, nonEmpty: true) { item in
            settableCapabilities.contains(item) ? nil : "invalid-capability"
        }
    case "confirm-hook-list":
        return validateStringArray(raw, nonEmpty: true) { item in
            allConfirmHooks.contains(item) ? nil : "invalid-confirm-hook"
        }
    case "origin-list":
        return validateStringArray(raw) { item in
            guard isTrimmedNonEmptySettingString(item), !item.contains(","),
                let parsed = parseStrictSettingURL(item),
                let host = parsed.host, !host.isEmpty
            else { return "invalid-origin" }
            if parsed.hasUserinfo { return "url-userinfo-not-allowed" }
            guard let sep = item.range(of: "://") else { return "invalid-origin" }
            let rest = item[sep.upperBound...]
            if rest.contains("/") || rest.contains("?") || rest.contains("#") {
                return "invalid-origin"
            }
            if parsed.hasQuery || parsed.hasFragment || (!parsed.path.isEmpty && parsed.path != "/") {
                return "invalid-origin"
            }
            return nil
        }
    case "navigate-extra-scheme-list":
        return validateStringArray(raw) { item in
            guard isValidSchemeName(item) else { return "invalid-scheme" }
            return capabilityGatedSchemes.contains(item) ? "capability-gated-scheme" : nil
        }
    case "bool-flag", "bool-01", "bool-one":
        guard isJSONBool(raw), let b = raw as? Bool else { return .invalid(code: "not-a-boolean") }
        return .valid(.bool(b))
    case "chromium-sandbox":
        return validateEnumValue(raw, allowed: chromiumSandboxModes, code: "invalid-chromium-sandbox")
    case "engine-kind":
        return validateEnumValue(raw, allowed: implementedEngines, code: "invalid-engine")
    case "chromium-channel":
        guard let v = jsonString(raw) else { return .invalid(code: "invalid-channel") }
        if v.utf16.count > maxSettingStringLength { return .invalid(code: "string-too-long") }
        let hasSpace = v.unicodeScalars.contains { CharacterSet.whitespacesAndNewlines.contains($0) }
        return (isTrimmedNonEmptySettingString(v) && !hasSpace)
            ? .valid(.string(v)) : .invalid(code: "invalid-channel")
    case "firefox-channel":
        guard let v = jsonString(raw) else { return .invalid(code: "invalid-firefox-channel") }
        if v.utf16.count > maxSettingStringLength { return .invalid(code: "string-too-long") }
        return v == "moz-firefox" ? .valid(.string(v)) : .invalid(code: "invalid-firefox-channel")
    case "tool-list-mode":
        return validateEnumValue(raw, allowed: toolListModes, code: "invalid-tool-list")
    case "tool-profile":
        return validateEnumValue(raw, allowed: toolProfiles, code: "invalid-tool-profile")
    case "action-timeout-ms":
        guard let n = isSafeSettingInt(raw), n >= 1, n <= 3_600_000 else {
            return .invalid(code: "invalid-action-timeout")
        }
        return .valid(.int(n))
    case "viewport":
        return validateViewportValue(raw)
    case "non-negative-int":
        guard let n = isSafeSettingInt(raw), n >= 0 else {
            return .invalid(code: "invalid-non-negative-int")
        }
        return .valid(.int(n))
    case "positive-int":
        guard let n = isSafeSettingInt(raw), n >= 1 else {
            return .invalid(code: "invalid-positive-int")
        }
        return .valid(.int(n))
    case "non-empty-string":
        guard let v = jsonString(raw) else { return .invalid(code: "empty-string") }
        if v.utf16.count > maxSettingStringLength { return .invalid(code: "string-too-long") }
        return isTrimmedNonEmptySettingString(v) ? .valid(.string(v)) : .invalid(code: "empty-string")
    case "non-empty-string-list":
        return validateStringArray(raw) { s in
            (isTrimmedNonEmptySettingString(s) && !s.contains(",")) ? nil : "invalid-list-item"
        }
    case "npm-package-name-list":
        return validateStringArray(raw) { s in
            isValidNpmPackageName(s) ? nil : "invalid-npm-package-name"
        }
    case "absolute-path":
        return validatePathValue(raw, mode: "absolute")
    case "workspace-path", "profile-dir-path":
        return validatePathValue(raw, mode: "dir")
    case "loopback-url":
        return validateURLValue(raw, mode: "loopback")
    case "non-loopback-http-url":
        return validateURLValue(raw, mode: "non-loopback-http")
    case "https-or-loopback-url":
        return validateURLValue(raw, mode: "https-or-loopback")
    case "absolute-url":
        return validateURLValue(raw, mode: "absolute")
    case "macos-bundle-id":
        guard let v = jsonString(raw) else { return .invalid(code: "invalid-bundle-id") }
        if let err = checkBundleIdValidatorItem(v) { return .invalid(code: err) }
        return .valid(.string(v))
    case "macos-bundle-id-list":
        return validateStringArray(
            raw, caseInsensitiveUnique: true, maxItems: maxDesktopListEntries,
            itemCheck: checkBundleIdValidatorItem)
    case "ios-target":
        return validateEnumValue(raw, allowed: iosTargets, code: "invalid-ios-target")
    case "device-scheme-list":
        return validateStringArray(raw) { s in
            isValidSchemeName(s) ? nil : "invalid-scheme"
        }
    case "android-physical-serial-list":
        return validateStringArray(raw) { s in
            guard isTrimmedNonEmptySettingString(s), !s.contains(",") else { return "invalid-serial" }
            return isEmulatorSerial(s) ? "emulator-serial-not-allowed" : nil
        }
    case "android-package-name":
        guard let v = jsonString(raw) else { return .invalid(code: "invalid-android-package") }
        if v.utf16.count > maxSettingStringLength { return .invalid(code: "string-too-long") }
        return isValidAndroidPackageName(v) ? .valid(.string(v)) : .invalid(code: "invalid-android-package")
    case "credentials-provider":
        return validateEnumValue(raw, allowed: credentialsProviders, code: "invalid-credentials-provider")
    case "credential-origins-map":
        return validateCredentialOriginsMapValue(raw)
    case "captcha-provider":
        return validateEnumValue(raw, allowed: captchaProviders, code: "invalid-captcha-provider")
    case "secret-name-list":
        return validateStringArray(raw) { s in
            isValidSecretName(s) ? nil : "invalid-secret-name"
        }
    default:
        return .invalid(code: "unknown-validator")
    }
}

/// Convert a typed `SettingValue` back to Foundation JSON representation for
/// defensive re-validation at handoff time.
private func settingValueToRawJSON(_ value: SettingValue) -> Any {
    switch value {
    case .bool(let b): return NSNumber(value: b)
    case .int(let n): return NSNumber(value: n)
    case .string(let s): return s
    case .stringList(let list): return list
    case .originMap(let map): return map
    case .viewport(let w, let h): return ["width": NSNumber(value: w), "height": NSNumber(value: h)]
    }
}

/// Re-validate a typed `SettingValue` against `validator`. Returns nil when valid,
/// or the stable refusal code when invalid.
func validateSettingValue(validator: String, value: SettingValue) -> String? {
    switch validateSettingJSONValue(validator: validator, raw: settingValueToRawJSON(value)) {
    case .valid: return nil
    case .invalid(let code): return code
    }
}

/// Serialise a validated `SettingValue` into the exact string form its TS env reader
/// parses (matches `serializeSettingForEnv` in `src/settings/settings-validators.ts`).
func serializeSettingValueForEnv(_ value: SettingValue) -> String {
    switch value {
    case .bool(let b):
        return b ? "1" : "0"
    case .int(let n):
        return String(n)
    case .string(let s):
        return s
    case .stringList(let list):
        return list.joined(separator: ",")
    case .originMap(let map):
        return map.keys.sorted().map { key in
            "\(key)=\((map[key] ?? []).joined(separator: "|"))"  // ui-craft-ok: environment value syntax
        }.joined(separator: ",")
    case .viewport:
        return ""
    }
}

/// Deterministic JSON literal encoding of a `SettingValue` for `encodeDaemonSettings`.
func jsonEncodeSettingValue(_ value: SettingValue) -> String {
    switch value {
    case .bool(let b):
        return b ? "true" : "false"
    case .int(let n):
        return String(n)
    case .string(let s):
        return jsonStringLiteral(s)
    case .stringList(let list):
        return jsonStringArray(list)
    case .originMap(let map):
        if map.isEmpty { return "{}" }
        let pairs = map.keys.sorted().map { key in
            "\(jsonStringLiteral(key)): \(jsonStringArray(map[key] ?? []))"
        }
        return "{ " + pairs.joined(separator: ", ") + " }"
    case .viewport(let w, let h):
        return "{ \"width\": \(w), \"height\": \(h) }"
    }
}

/// Strict setting value for an `onInvalid: strictest` registry entry (RFC 0023 section 2.4).
/// Returns nil if the entry has no definable strict value (caller fails closed).
func strictestSettingValue(for spec: SettingSpec) -> SettingValue? {
    switch spec.type {
    case .bool:
        switch spec.widens {
        case .boolFalse: return .bool(true)
        case .boolTrue: return .bool(false)
        default: return nil
        }
    case .enum:
        if case .order(let order) = spec.widens, let strict = order.first {
            return .string(strict)
        }
        return nil
    default:
        return nil
    }
}
