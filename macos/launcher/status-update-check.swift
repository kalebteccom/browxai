// Local self-check for the update models (status-update-*-model.swift), part of
// status-model-check.swift. Not compiled into Browxai.app and not run in CI.
//
// The golden files under test/fixtures/app-updates/ are the ones
// test/architecture/app-updates-golden.test.ts holds to `compareVersions`, the
// runtime schedule and the release scripts, so the Swift rules and the
// TypeScript rules read the same cases.

import Darwin
import Foundation

extension StatusModelCheck {
    static let updateGoldenDirectory: String = {
        let here = URL(fileURLWithPath: #filePath)
        let root = here.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        return root.appendingPathComponent("test/fixtures/app-updates").path
    }()

    static func updateGolden(_ name: String) -> [String: Any] {
        let path = updateGoldenDirectory + "/" + name
        guard let data = FileManager.default.contents(atPath: path),
            let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            check(false, "update golden: cannot read \(path)")
            return [:]
        }
        return object
    }

    static func goldenDate(_ value: Any?) -> Date? {
        (value as? String).flatMap(parseUpdateTimestamp)
    }

    static func goldenStrings(_ value: Any?) -> [String] { value as? [String] ?? [] }

    static func checkUpdateModels() {
        checkUpdateVersionsGolden()
        checkUpdateAssetsGolden()
        checkUpdateURLsGolden()
        checkUpdateReleasesGolden()
        checkSignedIdentityGolden()
        checkUpdateVerifyModels()
        checkUpdateScheduleGolden()
        checkUpdateStateGolden()
        checkUpdateStateEffective()
    }

    static func checkUpdateVersionsGolden() {
        let g = updateGolden("versions.json")
        let valid = goldenStrings(g["valid"])
        let invalid = goldenStrings(g["invalid"])
        check(valid.count >= 10 && invalid.count >= 20, "versions: golden lists are populated")
        for v in valid { check(parseSemVer(v)?.text == v, "versions: \(v) parses") }
        for v in invalid { check(parseSemVer(v) == nil, "versions: \(v.debugDescription) is refused") }

        let ascending = goldenStrings(g["ascending"]).compactMap(parseSemVer)
        check(ascending.count == goldenStrings(g["ascending"]).count && ascending.count >= 10, "versions: ascending list parses")
        for i in ascending.indices {
            for j in ascending.indices {
                let want = i < j ? -1 : (i == j ? 0 : 1)
                check(compareSemVer(ascending[i], ascending[j]) == want, "versions: \(ascending[i].text) vs \(ascending[j].text)")
            }
        }
        for pair in g["pairs"] as? [[String: Any]] ?? [] {
            let a = parseSemVer(pair["a"] as? String ?? "")
            let b = parseSemVer(pair["b"] as? String ?? "")
            let want = pair["cmp"] as? Int
            check(a != nil && b != nil, "versions: pair parses")
            if let a = a, let b = b {
                check(compareSemVer(a, b) == want, "versions: \(a.text) vs \(b.text) is \(want ?? 99)")
                check(compareSemVer(b, a) == -(want ?? 99), "versions: \(b.text) vs \(a.text) is the reverse")
            }
        }

        let tags = g["latestTags"] as? [String: Any] ?? [:]
        for t in tags["accepted"] as? [[String: String]] ?? [] {
            check(latestChannelTagVersion(t["tag"] ?? "")?.text == t["version"], "latest tags: \(t["tag"] ?? "") names \(t["version"] ?? "")")
        }
        for t in goldenStrings(tags["refused"]) {
            check(latestChannelTagVersion(t) == nil, "latest tags: \(t.debugDescription) is refused")
        }

        for c in g["forward"] as? [[String: Any]] ?? [] {
            let name = c["name"] as? String ?? "?"
            guard let candidate = parseSemVer(c["candidate"] as? String ?? "") else {
                check(false, "forward: \(name) candidate parses")
                continue
            }
            let got = updateVersionRefusal(
                candidate: candidate, running: c["running"] as? String ?? "",
                highWater: c["highWater"] as? String, held: goldenStrings(c["held"])
            )
            check(got?.rawValue == c["refusal"] as? String, "forward: \(name), got \(got?.rawValue ?? "offer")")
        }
    }

    static func checkUpdateAssetsGolden() {
        let g = updateGolden("assets.json")
        let labels = g["archLabels"] as? [[String: Any]] ?? []
        check(labels.count >= 8, "assets: label cases are populated")
        for c in labels {
            let archs = goldenStrings(c["archs"])
            check(updateArchLabel(architectures: archs)?.rawValue == c["label"] as? String, "assets: \(archs) maps to \(c["label"] ?? "nil")")
        }
        let prefs = g["labelPreference"] as? [String: [String]] ?? [:]
        check(Set(prefs.keys) == Set(UpdateArchLabel.allCases.map { $0.rawValue }), "assets: one preference per label")
        for label in UpdateArchLabel.allCases {
            check(updateLabelPreference(label).map { $0.rawValue } == prefs[label.rawValue], "assets: \(label.rawValue) preference")
        }
        for c in g["assetNames"] as? [[String: String]] ?? [] {
            guard let label = UpdateArchLabel(rawValue: c["label"] ?? "") else {
                check(false, "assets: golden label parses")
                continue
            }
            let v = c["version"] ?? ""
            check(updateZipAssetName(version: v, label: label) == c["zip"], "assets: zip name for \(v) \(label.rawValue)")
            check(updateChecksumAssetName(version: v, label: label) == c["checksum"], "assets: checksum name for \(v) \(label.rawValue)")
        }
    }

    static func checkUpdateURLsGolden() {
        let g = updateGolden("urls.json")
        check(g["repository"] as? String == updateRepositoryPath, "urls: repository path")
        check(g["latestReleaseURL"] as? String == updateLatestReleaseURLString, "urls: latest release URL")
        check(g["maxRedirects"] as? Int == maxUpdateRedirects, "urls: redirect cap")
        check(goldenStrings(g["redirectHosts"]) == updateRedirectHosts, "urls: redirect hosts")
        for c in g["assetURLs"] as? [[String: Any]] ?? [] {
            let got = isPinnedAssetURL(c["url"] as? String ?? "", tag: c["tag"] as? String ?? "", assetName: c["asset"] as? String ?? "")
            check(got == (c["accepted"] as? Bool), "urls: F1 \(c["name"] ?? "?")")
        }
        let pages = g["releasePages"] as? [[String: Any]] ?? []
        check(pages.count >= 8, "urls: release page cases are populated")
        for c in pages {
            let got = (c["url"] as? String) == pinnedReleasePageURLString(tag: c["tag"] as? String ?? "")
            check(got == (c["accepted"] as? Bool), "urls: release page \(c["name"] ?? "?")")
        }
        for c in g["redirects"] as? [[String: Any]] ?? [] {
            let got = updateRedirectAllowed(c["url"] as? String ?? "", redirectsFollowed: c["redirectsFollowed"] as? Int ?? 0)
            check(got == (c["accepted"] as? Bool), "urls: F2 \(c["name"] ?? "?")")
        }
    }

    /// A release case's answer bytes, with the fill and pad directives applied.
    static func releaseCaseBytes(_ c: [String: Any]) -> Data {
        guard var release = c["release"] as? [String: Any] else { return caseBytes(c) }
        if let fill = c["fillAssetsTo"] as? Int, var assets = release["assets"] as? [Any] {
            var k = 0
            while assets.count < fill {
                k += 1
                assets.append([
                    "name": "extra-\(k).txt", "size": 1, "created_at": "2026-12-01T11:00:00Z",
                    "browser_download_url": "https://github.com/kalebteccom/browxai/releases/download/x/extra-\(k).txt",
                ])
            }
            release["assets"] = assets
        }
        var data = (try? JSONSerialization.data(withJSONObject: release, options: [.sortedKeys])) ?? Data()
        if let pad = c["padBodyTo"] as? Int, data.count < pad {
            release["body"] = String(repeating: "x", count: pad - data.count + (release["body"] as? String ?? "").count)
            data = (try? JSONSerialization.data(withJSONObject: release, options: [.sortedKeys])) ?? Data()
            check(data.count >= pad, "releases: padded answer reaches \(pad) bytes")
        }
        return data
    }

    static func checkUpdateReleasesGolden() {
        let g = updateGolden("releases.json")
        check(g["maxResponseBytes"] as? Int == maxReleaseResponseBytes, "releases: response cap")
        check(g["maxAssets"] as? Int == maxReleaseAssets, "releases: asset count cap")
        check(g["maxZipBytes"] as? Int == maxUpdateZipBytes, "releases: zip cap")
        check(g["maxChecksumBytes"] as? Int == maxUpdateChecksumBytes, "releases: checksum cap")
        let cases = g["cases"] as? [[String: Any]] ?? []
        check(cases.count >= 50, "releases: golden cases are populated")
        for c in cases {
            let name = c["name"] as? String ?? "?"
            let ctx = c["context"] as? [String: Any] ?? [:]
            guard let label = UpdateArchLabel(rawValue: ctx["ownLabel"] as? String ?? ""), let now = goldenDate(ctx["now"]) else {
                check(false, "releases: \(name) context parses")
                continue
            }
            let context = UpdateCheckContext(
                runningVersion: ctx["runningVersion"] as? String ?? "", ownLabel: label,
                highWater: ctx["highWater"] as? String, held: goldenStrings(ctx["held"]),
                skipped: ctx["skipped"] as? String, now: now, manual: ctx["manual"] as? Bool == true
            )
            let data = releaseCaseBytes(c)
            let expect = c["expect"] as? [String: Any] ?? [:]
            let decision = evaluateReleaseResponse(data, context: context)
            if let want = expect["offer"] as? [String: String] {
                guard case .offer(let offer) = decision else {
                    check(false, "releases: \(name) should offer, got \(decision)")
                    continue
                }
                check(offer.version == want["version"] && offer.label.rawValue == want["label"], "releases: \(name) version and label")
                check(offer.zip.name == want["zip"] && offer.checksum.name == want["checksum"], "releases: \(name) assets")
                check(offer.tag == "v" + offer.version, "releases: \(name) tag")
                check(want["sha256"] != nil && offer.zipSHA256 == want["sha256"], "releases: \(name) zip digest hex")
                check(offer.htmlURL == pinnedReleasePageURLString(tag: offer.tag), "releases: \(name) release page is pinned")
            } else {
                check(decision == .none(code: expect["none"] as? String ?? "?"), "releases: \(name) refused as \(expect["none"] ?? "?"), got \(decision)")
                if let detail = expect["detail"] as? String {
                    if case .failure(let error) = decodeGitHubRelease(data) {
                        check(error.detail == detail, "releases: \(name) names \(detail), got \(error.detail ?? "nil")")
                    } else {
                        check(false, "releases: \(name) should fail to decode")
                    }
                }
            }
        }
        // A null body decodes as empty notes.
        if let c = cases.first(where: { $0["name"] as? String == "null release notes" }),
            case .success(let r) = decodeGitHubRelease(releaseCaseBytes(c))
        {
            check(r.body == "", "releases: null notes read as empty")
        } else {
            check(false, "releases: null notes case decodes")
        }
    }

    static func checkSignedIdentityGolden() {
        let g = updateGolden("signed-identity.json")
        check(g["bundleIdentifier"] as? String == pinnedAppBundleID, "F9: bundle id matches the launcher's pin")
        let cases = g["cases"] as? [[String: Any]] ?? []
        check(cases.count >= 12, "F9: golden cases are populated")
        for c in cases {
            let name = c["name"] as? String ?? "?"
            let f = c["facts"] as? [String: Any] ?? [:]
            guard let label = UpdateArchLabel(rawValue: c["offeredLabel"] as? String ?? "") else {
                check(false, "F9: \(name) label parses")
                continue
            }
            let facts = SignedBundleFacts(
                bundleIdentifier: f["bundleIdentifier"] as? String, shortVersion: f["shortVersion"] as? String,
                architectures: goldenStrings(f["architectures"])
            )
            let got = signedIdentityRefusal(
                facts: facts, offeredVersion: c["offeredVersion"] as? String ?? "", offeredLabel: label,
                running: c["running"] as? String ?? "", highWater: c["highWater"] as? String, held: goldenStrings(c["held"])
            )
            check(got?.code == c["refusal"] as? String, "F9: \(name), got \(got?.code ?? "accepted")")
        }
    }

    static func checkUpdateScheduleGolden() {
        let g = updateGolden("schedule.json")
        let k = g["constants"] as? [String: Double] ?? [:]
        check(k["firstCheckDelaySeconds"] == firstUpdateCheckDelay && k["intervalSeconds"] == updateCheckInterval, "schedule: first delay and interval")
        check(k["jitterSeconds"] == updateCheckJitter && k["publishDelaySeconds"] == updatePublishDelay, "schedule: jitter and publish delay")
        check(k["backoffFirstSeconds"] == updateBackoffFirst && k["backoffMaxSeconds"] == updateBackoffMax, "schedule: backoff bounds")
        check(k["manualMinIntervalSeconds"] == manualUpdateCheckMinInterval, "schedule: manual check interval")
        for c in g["backoff"] as? [[String: Double]] ?? [] {
            let n = Int(c["failures"] ?? -1)
            check(updateBackoff(failures: n) == c["seconds"], "schedule: backoff after \(n) failures")
        }
        for c in g["jitter"] as? [[String: Double]] ?? [] {
            let r = c["random"] ?? .nan
            check(updateJitter({ r }) == c["seconds"], "schedule: jitter for \(r)")
        }
        check(updateJitter({ .nan }) == 0 && updateJitter({ .infinity }) == 0, "schedule: a random source that is not finite gives no jitter")
        for c in g["due"] as? [[String: Any]] ?? [] {
            let name = c["name"] as? String ?? "?"
            var last: UpdateLastCheck? = nil
            if let l = c["lastCheck"] as? [String: Any] {
                guard let at = goldenDate(l["at"]), let result = UpdateCheckResult(rawValue: l["result"] as? String ?? "") else {
                    check(false, "schedule: \(name) last check parses")
                    continue
                }
                last = UpdateLastCheck(at: at, result: result, failures: l["failures"] as? Int ?? 0)
            }
            guard let launched = goldenDate(c["launchedAt"]), let now = goldenDate(c["now"]) else {
                check(false, "schedule: \(name) times parse")
                continue
            }
            let r = c["random"] as? Double ?? 0
            let due = nextScheduledUpdateCheck(
                autoCheck: c["autoCheck"] as? Bool == true, launchedAt: launched, lastCheck: last, now: now, random: { r }
            )
            check(due == goldenDate(c["due"]), "schedule: \(name), got \(due.map(formatUpdateTimestamp) ?? "nil")")
        }
        for c in g["delay"] as? [[String: Any]] ?? [] {
            guard let created = goldenDate(c["createdAt"]), let now = goldenDate(c["now"]) else {
                check(false, "schedule: delay case parses")
                continue
            }
            let got = releaseDelayElapsed(createdAt: created, now: now, manual: c["manual"] as? Bool == true)
            check(got == (c["elapsed"] as? Bool), "schedule: delay \(c["name"] ?? "?")")
        }
        for c in g["manual"] as? [[String: Any]] ?? [] {
            guard let now = goldenDate(c["now"]) else {
                check(false, "schedule: manual case parses")
                continue
            }
            let got = manualUpdateCheckAllowed(now: now, lastManualAt: goldenDate(c["lastManualAt"]))
            check(got == (c["allowed"] as? Bool), "schedule: manual \(c["name"] ?? "?")")
        }
    }

    static func goldenUpdateState(_ s: [String: Any]) -> UpdateState? {
        var state = UpdateState(
            autoCheck: s["autoCheck"] as? Bool ?? false, autoInstall: s["autoInstall"] as? Bool ?? true,
            highWater: s["highWater"] as? String, lastCheck: nil, etag: s["etag"] as? String, held: [],
            skipped: s["skipped"] as? String
        )
        if let l = s["lastCheck"] as? [String: Any] {
            guard let at = goldenDate(l["at"]), let result = UpdateCheckResult(rawValue: l["result"] as? String ?? "") else { return nil }
            state.lastCheck = UpdateLastCheck(at: at, result: result, failures: l["failures"] as? Int ?? -1)
        }
        for h in s["held"] as? [[String: String]] ?? [] {
            guard let reason = HeldUpdateReason(rawValue: h["reason"] ?? "") else { return nil }
            state.held.append(HeldUpdate(version: h["version"] ?? "", reason: reason))
        }
        return state
    }

    static func checkUpdateStateGolden() {
        let g = updateGolden("update-state.json")
        check(g["version"] as? Int == updateStateVersion, "update state: version")
        check(g["maxBytes"] as? Int == maxUpdateStateBytes && g["maxHeld"] as? Int == maxHeldUpdateVersions, "update state: caps")
        check(g["maxETagBytes"] as? Int == maxUpdateETagBytes && g["maxFailures"] as? Int == maxUpdateFailureCount, "update state: etag and failure caps")
        check(goldenStrings(g["results"]) == UpdateCheckResult.allCases.map { $0.rawValue }, "update state: results")
        check(goldenStrings(g["heldReasons"]) == HeldUpdateReason.allCases.map { $0.rawValue }, "update state: held reasons")
        check(Set(goldenStrings(g["keys"])) == Set(["version", "autoCheck", "autoInstall", "highWater", "lastCheck", "etag", "held", "skipped"]), "update state: key list")
        let cases = g["cases"] as? [[String: Any]] ?? []
        check(cases.count >= 50, "update state: golden cases are populated")
        for c in cases {
            let name = c["name"] as? String ?? "?"
            var data = caseBytes(c)
            if let pad = c["padTo"] as? Int, data.count < pad { data.append(Data(repeating: 0x20, count: pad - data.count)) }
            switch parseUpdateState(data) {
            case .success(let state):
                check(c["accepted"] as? Bool == true, "update state: \(name) should be refused")
                check(state == goldenUpdateState(c["state"] as? [String: Any] ?? [:]), "update state: \(name) parsed fields")
                let encoded = encodeUpdateState(state)
                check(isStrictJSON(encoded) && encoded.count <= maxUpdateStateBytes, "update state: \(name) encodes within the cap")
                check((try? parseUpdateState(encoded).get()) == state, "update state: \(name) round-trips")
            case .failure(let error):
                check(c["accepted"] as? Bool == false, "update state: \(name) should be accepted, got \(error.code)")
                check(error.code == c["error"] as? String, "update state: \(name) code \(error.code)")
                check(error.detail == c["detail"] as? String, "update state: \(name) detail \(error.detail ?? "nil")")
            }
        }
    }

    static func checkUpdateStateEffective() {
        check(effectiveUpdateState(.absent) == UpdateState(), "update state: no file means checks on, install off")
        check(UpdateState().autoCheck && !UpdateState().autoInstall, "update state: defaults")
        let closed = effectiveUpdateState(.invalid(.wrongType("autoCheck")))
        check(!closed.autoCheck && !closed.autoInstall && closed.held.isEmpty, "update state: an invalid file turns both off")
        check(effectiveUpdateState(.unreadable("x")) == closed, "update state: an unreadable file turns both off")
        let s = UpdateState(autoCheck: false, autoInstall: true, highWater: "0.27.0")
        check(effectiveUpdateState(.valid(s)) == s, "update state: a valid file is used as is")
        check(updateStateFile(.absent) == .absent, "update state: absent read")
        check(updateStateFile(.bytes(Data(#"{"version": 1, "autoInstall": true}"#.utf8))) == .valid(UpdateState(autoInstall: true)), "update state: bytes parse")
        check(updateStateFile(.bytes(Data("{}".utf8))) == .invalid(.unsupportedVersion), "update state: bytes refused")
        check(updateStateRelativePath == "Library/Application Support/Browxai/update-state.json", "update state: path beside daemon-settings.json")

        // The file on disk, through the existing W1 and W2 reader.
        let home = NSTemporaryDirectory() + "browxai-update-state-\(getpid())"
        let dir = home + "/Library/Application Support/Browxai"
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(atPath: home) }
        check(readUpdateState(home: home) == .absent, "update state: missing file reads as absent")
        try? encodeUpdateState(s).write(to: URL(fileURLWithPath: dir + "/" + updateStateFileName))
        check(readUpdateState(home: home) == .valid(s), "update state: written file reads back")
        try? Data(repeating: 0x20, count: maxUpdateStateBytes + 1).write(to: URL(fileURLWithPath: dir + "/" + updateStateFileName))
        if case .unreadable = readUpdateState(home: home) {
            check(true, "update state: a file over the cap is not read")
        } else {
            check(false, "update state: a file over the cap is not read")
        }
    }
}
