// Pure model for the GitHub `releases/latest` answer (RFC 0022 section 4.1):
// decode with size and count caps, then decide whether the release is an update
// for this copy. No network; S2 hands in the bytes and the context.
//
// Decoding ignores fields it does not use. A required field that is missing or
// has the wrong type refuses the whole answer, which the check reports as "no
// update". The selection refuses a draft, a flagged prerelease, a tag that is
// not a release version, a version that does not move forward, a release with no
// asset for this copy's label, and an asset URL off the pinned source (F1).

import Foundation

let maxReleaseResponseBytes = 1_048_576
let maxReleaseAssets = 100
/// F3's zip cap, 400 MiB. The measured 0.27.0 arm64 zip is 64,313,102 bytes.
let maxUpdateZipBytes = 400 * 1_048_576
/// F3: the `.sha256` file holds one `shasum` line.
let maxUpdateChecksumBytes = 256

struct ReleaseAsset: Equatable {
    var name: String
    var size: Int
    var downloadURL: String
    var createdAt: Date
    /// The API `digest`. GitHub sends `sha256:<64 lower-case hex>` on every asset;
    /// nil when the field is missing or null, which the chosen zip may not be.
    var digest: String?
}

struct GitHubRelease: Equatable {
    var tagName: String
    var draft: Bool
    var prerelease: Bool
    var publishedAt: Date
    var htmlURL: String
    /// The release notes. GitHub sends null for a release with none, read as empty.
    var body: String
    var assets: [ReleaseAsset]
}

enum ReleaseDecodeError: Error, Equatable {
    case tooLarge
    case invalidJSON
    case rootNotObject
    case missingField(String)
    case wrongType(String)
    case badTime(String)
    case tooManyAssets

    var code: String {
        switch self {
        case .tooLarge: return "too-large"
        case .invalidJSON: return "invalid-json"
        case .rootNotObject: return "root-not-object"
        case .missingField: return "missing-field"
        case .wrongType: return "wrong-type"
        case .badTime: return "bad-time"
        case .tooManyAssets: return "too-many-assets"
        }
    }

    var detail: String? {
        switch self {
        case .missingField(let f), .wrongType(let f), .badTime(let f): return f
        case .tooLarge, .invalidJSON, .rootNotObject, .tooManyAssets: return nil
        }
    }
}

/// `2026-12-05T10:00:00Z`, the form GitHub sends. Fractional seconds and offsets
/// other than Z are refused.
func parseUpdateTimestamp(_ text: String) -> Date? {
    let bytes = Array(text.utf8)
    guard bytes.count == 20, bytes[19] == 0x5A else { return nil }
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime]
    return formatter.date(from: text)
}

func formatUpdateTimestamp(_ date: Date) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime]
    return formatter.string(from: date)
}

/// A JSON integer below 2^53, never a boolean or a fraction.
func jsonInteger(_ value: Any) -> Int? {
    guard let n = value as? NSNumber, !isJSONBool(n), !CFNumberIsFloatType(n) else { return nil }
    let d = n.doubleValue
    guard d.rounded() == d, abs(d) < 9_007_199_254_740_992 else { return nil }
    return n.intValue
}

private struct FieldReader {
    let object: [String: Any]
    let prefix: String

    func raw(_ key: String) throws -> Any {
        guard let v = object[key] else { throw ReleaseDecodeError.missingField(prefix + key) }
        return v
    }

    func string(_ key: String, nullAsEmpty: Bool = false) throws -> String {
        let v = try raw(key)
        if nullAsEmpty, v is NSNull { return "" }
        guard let s = jsonString(v) else { throw ReleaseDecodeError.wrongType(prefix + key) }
        return s
    }

    func bool(_ key: String) throws -> Bool {
        let v = try raw(key)
        guard isJSONBool(v), let b = v as? Bool else { throw ReleaseDecodeError.wrongType(prefix + key) }
        return b
    }

    func time(_ key: String) throws -> Date {
        guard let d = parseUpdateTimestamp(try string(key)) else { throw ReleaseDecodeError.badTime(prefix + key) }
        return d
    }
}

private func decodeAsset(_ value: Any) throws -> ReleaseAsset {
    guard let object = value as? [String: Any] else { throw ReleaseDecodeError.wrongType("assets") }
    let r = FieldReader(object: object, prefix: "assets.")
    let name = try r.string("name")
    guard let size = jsonInteger(try r.raw("size")), size >= 0 else { throw ReleaseDecodeError.wrongType("assets.size") }
    let url = try r.string("browser_download_url")
    let created = try r.time("created_at")
    var digest: String? = nil
    if let d = object["digest"], !(d is NSNull) {
        guard let s = jsonString(d) else { throw ReleaseDecodeError.wrongType("assets.digest") }
        digest = s
    }
    return ReleaseAsset(name: name, size: size, downloadURL: url, createdAt: created, digest: digest)
}

/// Decode the `releases/latest` body. At most `maxReleaseResponseBytes` and
/// `maxReleaseAssets` assets; strict RFC 8259 syntax.
func decodeGitHubRelease(_ data: Data) -> Result<GitHubRelease, ReleaseDecodeError> {
    guard data.count <= maxReleaseResponseBytes else { return .failure(.tooLarge) }
    guard let value = parseJSONValue(data) else { return .failure(.invalidJSON) }
    guard let root = value as? [String: Any] else { return .failure(.rootNotObject) }
    let r = FieldReader(object: root, prefix: "")
    do {
        let tag = try r.string("tag_name")
        let draft = try r.bool("draft")
        let prerelease = try r.bool("prerelease")
        let published = try r.time("published_at")
        let html = try r.string("html_url")
        let body = try r.string("body", nullAsEmpty: true)
        guard let list = try r.raw("assets") as? [Any] else { return .failure(.wrongType("assets")) }
        guard list.count <= maxReleaseAssets else { return .failure(.tooManyAssets) }
        var assets: [ReleaseAsset] = []
        for item in list { assets.append(try decodeAsset(item)) }
        return .success(GitHubRelease(
            tagName: tag, draft: draft, prerelease: prerelease, publishedAt: published,
            htmlURL: html, body: body, assets: assets
        ))
    } catch let error as ReleaseDecodeError {
        return .failure(error)
    } catch {
        return .failure(.invalidJSON)
    }
}

// MARK: - Selection

/// What the check knows about this copy and its state when an answer arrives.
struct UpdateCheckContext: Equatable {
    var runningVersion: String
    var ownLabel: UpdateArchLabel
    var highWater: String?
    var held: [String]
    /// A version the person chose to skip. Only a scheduled check hides it.
    var skipped: String?
    var now: Date
    /// "Check for Updates...": no delay after publish, and a skipped version shows.
    var manual: Bool
}

struct UpdateOffer: Equatable {
    var version: String
    var tag: String
    var label: UpdateArchLabel
    var zip: ReleaseAsset
    var checksum: ReleaseAsset
    /// The zip's API digest without `sha256:`. F4 compares the download and the
    /// `.sha256` file with it.
    var zipSHA256: String
    var htmlURL: String
    var body: String
    /// When the release was published. Nil only for an offer built without one.
    var publishedAt: Date? = nil
}

enum UpdateDecision: Equatable {
    case offer(UpdateOffer)
    /// No update. `code` is stable and names the rule, never a value from the answer.
    case none(code: String)
}

/// Whether `release` is an update for this copy, and which assets to fetch.
func evaluateRelease(_ release: GitHubRelease, context: UpdateCheckContext) -> UpdateDecision {
    if release.draft { return .none(code: "draft") }
    if release.prerelease { return .none(code: "prerelease") }
    guard let version = latestChannelTagVersion(release.tagName) else { return .none(code: "tag-not-release") }
    if let refusal = updateVersionRefusal(
        candidate: version, running: context.runningVersion, highWater: context.highWater, held: context.held
    ) {
        return .none(code: refusal.rawValue)
    }
    // The first label with a zip wins; its checksum must sit beside it. A zip
    // without its checksum is a Release still being uploaded: no update yet.
    var chosen: (UpdateArchLabel, ReleaseAsset)? = nil
    for label in updateLabelPreference(context.ownLabel) {
        let matches = release.assets.filter { $0.name == updateZipAssetName(version: version.text, label: label) }
        if matches.count > 1 { return .none(code: "duplicate-asset") }
        if let zip = matches.first { chosen = (label, zip); break }
    }
    guard let (label, zip) = chosen else { return .none(code: "no-asset") }
    let sums = release.assets.filter { $0.name == updateChecksumAssetName(version: version.text, label: label) }
    if sums.count > 1 { return .none(code: "duplicate-asset") }
    guard let checksum = sums.first else { return .none(code: "no-checksum") }
    guard isPinnedAssetURL(zip.downloadURL, tag: release.tagName, assetName: zip.name) else { return .none(code: "asset-url") }
    guard isPinnedAssetURL(checksum.downloadURL, tag: release.tagName, assetName: checksum.name) else {
        return .none(code: "checksum-url")
    }
    guard release.htmlURL == pinnedReleasePageURLString(tag: release.tagName) else { return .none(code: "release-url") }
    if zip.size == 0 || zip.size > maxUpdateZipBytes { return .none(code: "asset-size") }
    if checksum.size == 0 || checksum.size > maxUpdateChecksumBytes { return .none(code: "checksum-size") }
    // The zip's digest is required, since GitHub sends one on every asset. The
    // checksum file's own digest is not used; it is checked for form when present.
    guard let zipDigest = zip.digest else { return .none(code: "no-digest") }
    guard let zipSHA256 = updateAssetSHA256Hex(zipDigest) else { return .none(code: "bad-digest") }
    if let d = checksum.digest, updateAssetSHA256Hex(d) == nil { return .none(code: "bad-checksum-digest") }
    // The later of the two uploads starts the window, so a replaced or late
    // checksum file waits the full 24 hours too.
    if !releaseDelayElapsed(createdAt: max(zip.createdAt, checksum.createdAt), now: context.now, manual: context.manual) {
        return .none(code: "delay")
    }
    if !context.manual, let skip = context.skipped.flatMap(parseSemVer), compareSemVer(skip, version) == 0 {
        return .none(code: "skipped")
    }
    return .offer(UpdateOffer(
        version: version.text, tag: release.tagName, label: label, zip: zip, checksum: checksum,
        zipSHA256: zipSHA256, htmlURL: release.htmlURL, body: release.body, publishedAt: release.publishedAt
    ))
}

/// Decode and select in one step. A refused answer is "no update" with the decode code.
func evaluateReleaseResponse(_ data: Data, context: UpdateCheckContext) -> UpdateDecision {
    switch decodeGitHubRelease(data) {
    case .success(let release): return evaluateRelease(release, context: context)
    case .failure(let error): return .none(code: error.code)
    }
}
