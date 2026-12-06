// Pure rules for verifying a downloaded update (RFC 0022 fences F3, F4, F5 and
// F7). No network, no file IO and no Security.framework: S6 reads the bytes, the
// sizes and the requirement texts, and hands them in.
//
// The caps come from the measured 0.27.0 arm64 zip (64,313,102 bytes, 211,172 KB
// extracted, 12,981 zip entries) with room for growth. The requirement form is the
// one `SecRequirementCopyString` returned for the signed 0.27.0 app and its helper.

import Foundation

// MARK: - Size and count caps (F3, F5)

/// F3: the extracted bundle may grow to 1.2 GiB (1.2 x 2^30, rounded down). The
/// staging watcher enforces it while `ditto` runs, because zip header sizes are claims.
let maxUpdateExtractedBytes = 1_288_490_188
/// F5: entries in the archive, `._` AppleDouble entries included.
let maxUpdateArchiveEntries = 50_000
/// F3: free space needed on the staging volume before a download starts: the zip
/// and its extracted bundle at their caps, side by side.
let minUpdateFreeSpaceBytes = maxUpdateZipBytes + maxUpdateExtractedBytes

func updateFreeSpaceSufficient(availableBytes: Int64) -> Bool {
    availableBytes >= Int64(minUpdateFreeSpaceBytes)
}

/// The staging watcher's rule: `ditto` keeps running while this holds, and is
/// killed and staging wiped the moment it does not.
func updateExtractionWithinCap(stagedBytes: Int64) -> Bool {
    stagedBytes >= 0 && stagedBytes <= Int64(maxUpdateExtractedBytes)
}

func updateArchiveEntryCountAllowed(_ count: Int) -> Bool {
    count >= 0 && count <= maxUpdateArchiveEntries
}

// MARK: - Digests (F4)

private func isLowerHex64<C: Collection>(_ bytes: C) -> Bool where C.Element == UInt8 {
    bytes.count == 64 && bytes.allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }
}

/// The hex of an asset's API `digest`: exactly `sha256:` stripped from
/// `sha256:<64 lower-case hex>`. Nil for any other algorithm or form.
func updateAssetSHA256Hex(_ digest: String) -> String? {
    let bytes = Array(digest.utf8)
    let prefix = Array("sha256:".utf8)
    guard bytes.count == prefix.count + 64, Array(bytes.prefix(prefix.count)) == prefix else { return nil }
    let hex = bytes.dropFirst(prefix.count)
    return isLowerHex64(hex) ? String(decoding: hex, as: UTF8.self) : nil
}

enum UpdateChecksumFileError: String, Error, Equatable {
    case tooLarge = "too-large"
    /// Not one ASCII line of `<hex>  <name>` ending in a single `\n`.
    case format
    case badHex = "bad-hex"
    case wrongName = "wrong-name"
}

/// F4: the `.sha256` asset's body, exactly as `shasum -a 256 <zip name>` writes it
/// in release-app.sh: 64 lower-case hex digits, two spaces, the zip asset's name,
/// one `\n`. The name must be the zip asset's name, so a checksum file for another
/// label or version is refused. Returns the hex.
func parseUpdateChecksumFile(_ data: Data, assetName: String) -> Result<String, UpdateChecksumFileError> {
    guard data.count <= maxUpdateChecksumBytes else { return .failure(.tooLarge) }
    let bytes = Array(data)
    // ASCII only, so byte offsets and character offsets agree, and one final LF.
    guard let last = bytes.last, last == 0x0A, bytes.allSatisfy({ $0 < 0x7F }),
        bytes.firstIndex(of: 0x0A) == bytes.count - 1, !bytes.contains(0x0D)
    else { return .failure(.format) }
    let line = bytes.dropLast()
    guard line.count > 66, line[64] == 0x20, line[65] == 0x20 else { return .failure(.format) }
    let name = line.dropFirst(66)
    guard name.allSatisfy({ $0 >= 0x21 && $0 <= 0x7E }) else { return .failure(.format) }
    let hex = line.prefix(64)
    guard isLowerHex64(hex) else { return .failure(.badHex) }
    guard String(decoding: name, as: UTF8.self) == assetName else { return .failure(.wrongName) }
    return .success(String(decoding: hex, as: UTF8.self))
}

// MARK: - Designated requirement (F7)

/// The designated requirement text `SecRequirementCopyString` gives for a
/// Developer ID build of `identifier` by `team`.
func pinnedDesignatedRequirement(identifier: String, team: String) -> String {
    "identifier \"\(identifier)\" and anchor apple generic"
        + " and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */"
        + " and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */"
        + " and certificate leaf[subject.OU] = \(team)"
}

/// An Apple team identifier: ten upper-case letters or digits.
func isAppleTeamID(_ s: String) -> Bool {
    let bytes = Array(s.utf8)
    return bytes.count == 10 && bytes.allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x41 && $0 <= 0x5A) }
}

/// The team in a running copy's requirement text, when the text is exactly the
/// pinned Developer ID form for `identifier`. The team is read from the running
/// copy every time; no team is compiled in.
func designatedRequirementTeam(_ requirement: String, identifier: String) -> String? {
    let marker = " and certificate leaf[subject.OU] = "
    guard let range = requirement.range(of: marker, options: .backwards) else { return nil }
    let team = String(requirement[range.upperBound...])
    guard isAppleTeamID(team), requirement == pinnedDesignatedRequirement(identifier: identifier, team: team) else {
        return nil
    }
    return team
}

enum DesignatedRequirementRefusal: String, Equatable {
    /// The running copy's requirement is not the Developer ID form, so there is no
    /// team to pin to (an ad hoc or development build): nothing is installed.
    case runningRequirement = "running-requirement"
    case requirementMismatch = "requirement-mismatch"
    /// The app and its helper name different teams.
    case teamMismatch = "team-mismatch"
}

/// F7 for one bundle: the staged requirement text equals the running copy's, and
/// that text is the pinned form for `identifier` with the running team.
func designatedRequirementRefusal(identifier: String, running: String, staged: String) -> DesignatedRequirementRefusal? {
    guard designatedRequirementTeam(running, identifier: identifier) != nil else { return .runningRequirement }
    return staged == running ? nil : .requirementMismatch
}

/// The running app and the running helper are signed by one team.
func runningRequirementsTeamRefusal(app: String, helper: String) -> DesignatedRequirementRefusal? {
    guard let appTeam = designatedRequirementTeam(app, identifier: pinnedAppBundleID),
        let helperTeam = designatedRequirementTeam(helper, identifier: desktopHelperExpectedBundleID)
    else { return .runningRequirement }
    return appTeam == helperTeam ? nil : .teamMismatch
}
