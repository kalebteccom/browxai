// Local self-check for status-update-verify-model.swift, part of
// status-model-check.swift. Not compiled into Browxai.app and not run in CI.
//
// Reads archive.json, checksum-file.json and the requirement cases in
// signed-identity.json, the files test/architecture/app-updates-golden.test.ts
// holds to the same rules.

import Foundation

extension StatusModelCheck {
    static func checkUpdateVerifyModels() {
        checkUpdateArchiveGolden()
        checkUpdateChecksumFileGolden()
        checkDesignatedRequirementGolden()
        checkAssetDigestForms()
    }

    static func checkUpdateArchiveGolden() {
        let g = updateGolden("archive.json")
        check(g["maxZipBytes"] as? Int == maxUpdateZipBytes, "archive: zip cap")
        check(g["maxChecksumBytes"] as? Int == maxUpdateChecksumBytes, "archive: checksum cap")
        check(g["maxExtractedBytes"] as? Int == maxUpdateExtractedBytes, "archive: extracted cap")
        check(g["maxEntries"] as? Int == maxUpdateArchiveEntries, "archive: entry cap")
        check(g["minFreeSpaceBytes"] as? Int == minUpdateFreeSpaceBytes, "archive: free space")
        check(minUpdateFreeSpaceBytes == maxUpdateZipBytes + maxUpdateExtractedBytes, "archive: free space is the zip cap plus the extracted cap")
        for c in g["freeSpace"] as? [[String: Any]] ?? [] {
            let n = (c["availableBytes"] as? NSNumber)?.int64Value ?? 0
            check(updateFreeSpaceSufficient(availableBytes: n) == (c["sufficient"] as? Bool), "archive: free space \(n)")
        }
        for c in g["extracted"] as? [[String: Any]] ?? [] {
            let n = (c["stagedBytes"] as? NSNumber)?.int64Value ?? 0
            check(updateExtractionWithinCap(stagedBytes: n) == (c["withinCap"] as? Bool), "archive: staged \(n)")
        }
        for c in g["entries"] as? [[String: Any]] ?? [] {
            let n = c["count"] as? Int ?? 0
            check(updateArchiveEntryCountAllowed(n) == (c["allowed"] as? Bool), "archive: \(n) entries")
        }
    }

    static func checkUpdateChecksumFileGolden() {
        let g = updateGolden("checksum-file.json")
        check(g["maxBytes"] as? Int == maxUpdateChecksumBytes, "checksum file: cap")
        let cases = g["cases"] as? [[String: Any]] ?? []
        check(cases.count >= 20, "checksum file: golden cases are populated")
        for c in cases {
            let name = c["name"] as? String ?? "?"
            let got = parseUpdateChecksumFile(caseBytes(c), assetName: c["assetName"] as? String ?? "")
            switch got {
            case .success(let hex): check(c["hex"] as? String == hex, "checksum file: \(name) gives the hex")
            case .failure(let error): check(c["error"] as? String == error.rawValue, "checksum file: \(name), got \(error.rawValue)")
            }
        }
        if let real = cases.first {
            check(caseBytes(real).count == g["realBodyBytes"] as? Int, "checksum file: the real body is 97 bytes")
        }
    }

    static func checkDesignatedRequirementGolden() {
        let g = updateGolden("signed-identity.json")
        let dr = g["designatedRequirements"] as? [String: String] ?? [:]
        let team = dr["team"] ?? ""
        check(isAppleTeamID(team), "F7: the golden team is a team id")
        check(dr["helperBundleIdentifier"] == desktopHelperExpectedBundleID, "F7: helper bundle id")
        check(dr["app"] == pinnedDesignatedRequirement(identifier: pinnedAppBundleID, team: team), "F7: the real app requirement has the pinned form")
        check(dr["helper"] == pinnedDesignatedRequirement(identifier: desktopHelperExpectedBundleID, team: team), "F7: the real helper requirement has the pinned form")
        check(designatedRequirementTeam(dr["app"] ?? "", identifier: pinnedAppBundleID) == team, "F7: the team is read from the app requirement")
        check(designatedRequirementTeam(dr["helper"] ?? "", identifier: desktopHelperExpectedBundleID) == team, "F7: the team is read from the helper requirement")
        let cases = g["requirementCases"] as? [[String: Any]] ?? []
        check(cases.count >= 12, "F7: requirement cases are populated")
        for c in cases {
            let got = designatedRequirementRefusal(
                identifier: c["identifier"] as? String ?? "", running: c["running"] as? String ?? "", staged: c["staged"] as? String ?? ""
            )
            check(got?.rawValue == c["refusal"] as? String, "F7: \(c["name"] ?? "?"), got \(got?.rawValue ?? "accepted")")
        }
        for c in g["requirementPairs"] as? [[String: Any]] ?? [] {
            let got = runningRequirementsTeamRefusal(app: c["app"] as? String ?? "", helper: c["helper"] as? String ?? "")
            check(got?.rawValue == c["refusal"] as? String, "F7: \(c["name"] ?? "?"), got \(got?.rawValue ?? "accepted")")
        }
    }

    static func checkAssetDigestForms() {
        let hex = String(repeating: "0123456789abcdef", count: 4)
        check(updateAssetSHA256Hex("sha256:" + hex) == hex, "F4: sha256 digest strips exactly the prefix")
        check(updateAssetSHA256Hex("sha256:sha256:" + hex) == nil, "F4: a doubled prefix is refused")
        check(updateAssetSHA256Hex(" sha256:" + hex) == nil, "F4: a leading space is refused")
        check(updateAssetSHA256Hex("sha256:" + hex + "\n") == nil, "F4: a trailing newline is refused")
        check(updateAssetSHA256Hex("sha512:" + hex + hex) == nil, "F4: sha512 is refused")
        check(updateAssetSHA256Hex("") == nil, "F4: an empty digest is refused")
    }
}
