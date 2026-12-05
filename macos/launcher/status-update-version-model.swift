// Pure model for the app update check (RFC 0022): version precedence, the
// architecture label and asset names, the source URL pin (F1), the redirect host
// rule (F2) and the version and identity rules of F9. No network, no file access,
// no Security.framework.
//
// Version precedence copies `compareVersions` in src/cli/runtime-layout.ts,
// including its quirks: a numeric prerelease identifier may carry leading zeros,
// and two numeric identifiers of equal value end the comparison as equal. The
// golden files under test/fixtures/app-updates/ are read by a TypeScript test
// against `compareVersions` (in CI) and by status-update-check.swift (local).

import Foundation

// MARK: - Versions

/// An exact semver version with no build metadata, as `isVersion` accepts it.
struct SemVer: Equatable {
    let major: Int
    let minor: Int
    let patch: Int
    /// Nil for a release. Never empty when set.
    let prerelease: [String]?
    /// The text it was parsed from.
    let text: String

    var isPrerelease: Bool { prerelease != nil }
}

private func isASCIIDigit(_ b: UInt8) -> Bool { b >= 0x30 && b <= 0x39 }

private func isIdentifierByte(_ b: UInt8) -> Bool {
    isASCIIDigit(b) || (b >= 0x41 && b <= 0x5A) || (b >= 0x61 && b <= 0x7A) || b == 0x2D
}

/// `0|[1-9]\d*` that fits an Int. A number past Int.max is refused, which only
/// touches versions nobody publishes; TypeScript would accept them.
private func coreNumber(_ part: Substring) -> Int? {
    let bytes = Array(part.utf8)
    guard !bytes.isEmpty, bytes.allSatisfy(isASCIIDigit) else { return nil }
    if bytes.count > 1 && bytes[0] == 0x30 { return nil }
    return Int(String(part))
}

func parseSemVer(_ text: String) -> SemVer? {
    let core: Substring
    var prerelease: [String]? = nil
    if let dash = text.firstIndex(of: "-") {
        core = text[..<dash]
        let rest = text[text.index(after: dash)...]
        let ids = rest.split(separator: ".", omittingEmptySubsequences: false)
        guard !ids.isEmpty else { return nil }
        for id in ids where id.isEmpty || !id.utf8.allSatisfy(isIdentifierByte) {
            return nil
        }
        prerelease = ids.map(String.init)
    } else {
        core = Substring(text)
    }
    let parts = core.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 3, let major = coreNumber(parts[0]), let minor = coreNumber(parts[1]),
        let patch = coreNumber(parts[2])
    else { return nil }
    return SemVer(major: major, minor: minor, patch: patch, prerelease: prerelease, text: text)
}

/// Numeric value order of two digit strings of any length.
private func compareDigits(_ a: String, _ b: String) -> Int {
    let x = Array(a.utf8.drop(while: { $0 == 0x30 }))
    let y = Array(b.utf8.drop(while: { $0 == 0x30 }))
    if x.count != y.count { return x.count < y.count ? -1 : 1 }
    for (p, q) in zip(x, y) where p != q { return p < q ? -1 : 1 }
    return 0
}

private func compareBytes(_ a: String, _ b: String) -> Int {
    let x = Array(a.utf8)
    let y = Array(b.utf8)
    for (p, q) in zip(x, y) where p != q { return p < q ? -1 : 1 }
    return x.count == y.count ? 0 : (x.count < y.count ? -1 : 1)
}

private func comparePrerelease(_ a: [String]?, _ b: [String]?) -> Int {
    if a == b { return 0 }
    guard let xs = a else { return 1 }
    guard let ys = b else { return -1 }
    for i in 0..<max(xs.count, ys.count) {
        if i >= xs.count { return -1 }
        if i >= ys.count { return 1 }
        let x = xs[i]
        let y = ys[i]
        if x == y { continue }
        let nx = x.utf8.allSatisfy(isASCIIDigit)
        let ny = y.utf8.allSatisfy(isASCIIDigit)
        // As in TypeScript: equal numeric values end the comparison here.
        if nx && ny { return compareDigits(x, y) }
        if nx != ny { return nx ? -1 : 1 }
        return compareBytes(x, y)
    }
    return 0
}

/// Semver precedence: -1 when `a` is older than `b`, 0 when equal, 1 when newer.
func compareSemVer(_ a: SemVer, _ b: SemVer) -> Int {
    for (x, y) in [(a.major, b.major), (a.minor, b.minor), (a.patch, b.patch)] where x != y {
        return x < y ? -1 : 1
    }
    return comparePrerelease(a.prerelease, b.prerelease)
}

/// The version a tag names on the `latest` channel: `v` and a release version.
/// A prerelease tag GitHub did not flag is refused here, so it is never offered.
func latestChannelTagVersion(_ tag: String) -> SemVer? {
    guard tag.hasPrefix("v"), let v = parseSemVer(String(tag.dropFirst())), !v.isPrerelease else { return nil }
    return v
}

/// Why a candidate version is not offered. Raw values are the golden codes.
enum UpdateVersionRefusal: String, Equatable {
    case runningUnknown = "running-unknown"
    case prerelease
    case notNewer = "not-newer"
    case notAboveHighWater = "not-above-high-water"
    case held
}

/// The forward-only rule: a candidate on `latest` is a release, strictly newer
/// than the running version and than the high-water mark, and not held. A
/// high-water mark or hold the parser could not read never widens anything:
/// the state validator refuses such a file before it gets here.
func updateVersionRefusal(candidate: SemVer, running: String, highWater: String?, held: [String]) -> UpdateVersionRefusal? {
    guard let current = parseSemVer(running) else { return .runningUnknown }
    if candidate.isPrerelease { return .prerelease }
    if compareSemVer(candidate, current) <= 0 { return .notNewer }
    if let raw = highWater {
        guard let mark = parseSemVer(raw) else { return .notAboveHighWater }
        if compareSemVer(candidate, mark) <= 0 { return .notAboveHighWater }
    }
    if held.contains(where: { parseSemVer($0).map { compareSemVer($0, candidate) == 0 } ?? false }) { return .held }
    return nil
}

// MARK: - Architecture label and asset names

/// The zip label `release-app.sh` writes from the main executable's architectures.
enum UpdateArchLabel: String, CaseIterable, Equatable {
    case arm64
    case x64
    case universal
}

/// The label for a set of Mach-O architecture names (`lipo -archs` spelling), as
/// the `case "$APP_ARCHS"` in release-app.sh maps them. Nil for any other set.
func updateArchLabel(architectures: [String]) -> UpdateArchLabel? {
    switch Set(architectures) {
    case ["arm64"]: return .arm64
    case ["x86_64"]: return .x64
    case ["arm64", "x86_64"]: return .universal
    default: return nil
    }
}

/// The labels a running copy takes, in order (RFC 0022 Q10): its own, then
/// `universal`, which holds both architectures. A universal copy never moves to a thin one.
func updateLabelPreference(_ own: UpdateArchLabel) -> [UpdateArchLabel] {
    own == .universal ? [.universal] : [own, .universal]
}

func updateZipAssetName(version: String, label: UpdateArchLabel) -> String {
    "browxai-\(version)-macos-\(label.rawValue).zip"
}

/// release-app.sh writes `shasum -a 256` output next to the zip as `<zip>.sha256`.
func updateChecksumAssetName(version: String, label: UpdateArchLabel) -> String {
    updateZipAssetName(version: version, label: label) + ".sha256"
}

// MARK: - Source pin (F1) and redirect hosts (F2)

let updateRepositoryPath = "kalebteccom/browxai"
let updateLatestReleaseURLString = "https://api.github.com/repos/\(updateRepositoryPath)/releases/latest"

/// The one URL an asset may be downloaded from: the pinned repository, the tag the
/// selection read and the asset name it chose.
func pinnedAssetURLString(tag: String, assetName: String) -> String {
    "https://github.com/\(updateRepositoryPath)/releases/download/\(tag)/\(assetName)"
}

/// F1: the API's `browser_download_url` must be the pinned URL exactly, byte for byte.
func isPinnedAssetURL(_ url: String, tag: String, assetName: String) -> Bool {
    url == pinnedAssetURLString(tag: tag, assetName: assetName)
}

/// The release page "View on GitHub" opens. The API's `html_url` must be this
/// exactly, so no other scheme, host or path reaches the release-notes link.
func pinnedReleasePageURLString(tag: String) -> String {
    "https://github.com/\(updateRepositoryPath)/releases/tag/\(tag)"
}

/// Hosts a download may be redirected to. Provisional: spike U1 measures the real
/// chain, and a host GitHub adds later fails closed until it is listed.
let updateRedirectHosts: [String] = ["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"]
let maxUpdateRedirects = 3

/// F2: whether a download may follow a redirect to `target` after
/// `redirectsFollowed` earlier ones. Printable ASCII only (no space, tab, CR, LF
/// or NUL), `https` in lower case, a listed host in lower case with no trailing
/// dot, no user or password (not even empty ones), no port but 443, and the same
/// host under both URLComponents and URL, so the two parsers cannot disagree.
func updateRedirectAllowed(_ target: String, redirectsFollowed: Int) -> Bool {
    guard redirectsFollowed >= 0, redirectsFollowed < maxUpdateRedirects,
        !target.isEmpty, target.utf8.allSatisfy({ $0 >= 0x21 && $0 <= 0x7E }),
        let parts = URLComponents(string: target), parts.scheme == "https",
        parts.percentEncodedUser == nil, parts.percentEncodedPassword == nil,
        parts.port == nil || parts.port == 443,
        let host = parts.percentEncodedHost, parts.host == host,
        URL(string: target)?.host == host
    else { return false }
    return updateRedirectHosts.contains(host)
}

// MARK: - Signed bundle identity (F9)

/// What S6 reads from the signed Info.plist of the staged bundle and from its
/// main executable. Plain values here, so the rule is testable without a bundle.
struct SignedBundleFacts: Equatable {
    var bundleIdentifier: String?
    var shortVersion: String?
    var architectures: [String]
}

enum SignedIdentityRefusal: Equatable {
    case bundleIdentifier
    case versionMismatch
    case architecture
    case version(UpdateVersionRefusal)

    var code: String {
        switch self {
        case .bundleIdentifier: return "bundle-id"
        case .versionMismatch: return "version-mismatch"
        case .architecture: return "architecture"
        case .version(let v): return v.rawValue
        }
    }
}

/// F9: the staged bundle is Browxai, says the version the tag and asset name say,
/// is built for the label it was downloaded as, and moves forward.
func signedIdentityRefusal(
    facts: SignedBundleFacts, offeredVersion: String, offeredLabel: UpdateArchLabel,
    running: String, highWater: String?, held: [String]
) -> SignedIdentityRefusal? {
    guard facts.bundleIdentifier == pinnedAppBundleID else { return .bundleIdentifier }
    guard let short = facts.shortVersion, short == offeredVersion, let version = parseSemVer(short) else {
        return .versionMismatch
    }
    guard updateArchLabel(architectures: facts.architectures) == offeredLabel else { return .architecture }
    if let refusal = updateVersionRefusal(candidate: version, running: running, highWater: highWater, held: held) {
        return .version(refusal)
    }
    return nil
}
