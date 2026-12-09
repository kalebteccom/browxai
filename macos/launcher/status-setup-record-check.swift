// Local self-check for the setup record on the app's side
// (status-setup-record-model.swift and status-setup-record-io.swift) and the
// directory chain rule (`directoryChainVerdict` in status-mcp-config.swift), part of
// status-model-check.swift. Not compiled into Browxai.app and not run in CI.
//
// The goldens under test/fixtures/setup-record/ are the ones
// test/architecture/setup-record-golden.test.ts holds the CLI's code to, so the two
// readers and merges cannot drift without a failure. The writer runs against an
// in-memory file system for every refusal and race, then once more in a temp directory.

import Darwin
import Foundation

/// An in-memory file system for the record writer. Paths are absolute and normalized.
final class FakeSetupRecordFileSystem: SetupRecordFileSystem {
    enum Node: Equatable {
        case directory(uid: uid_t)
        case file(Data, uid: uid_t, mode: mode_t)
        case symlink(String)
    }

    var nodes: [String: Node] = ["/": .directory(uid: 0)]
    var userID: uid_t = 501
    /// Directories whose chain the fake reports as untrusted.
    var untrusted: Set<String> = []
    var failRename = false
    var failCreate = false
    /// Runs once after each temp file is created: another writer's change.
    var afterTempCreated: ((FakeSetupRecordFileSystem) -> Void)? = nil
    var suffixCounter = 0
    var renames = 0

    func info(atPath path: String) -> SetupFileInfo? {
        switch nodes[path] {
        case .directory(let uid)?: return SetupFileInfo(kind: .directory, uid: uid)
        case .file(_, let uid, _)?: return SetupFileInfo(kind: .regular, uid: uid)
        case .symlink?: return SetupFileInfo(kind: .symlink, uid: userID)
        case nil: return nil
        }
    }

    func directoryChainIsTrusted(_ path: String) -> Bool {
        var current = path
        while true {
            if untrusted.contains(current) { return false }
            if current == "/" { return true }
            current = (current as NSString).deletingLastPathComponent
        }
    }

    func makeDirectory(_ path: String, mode: mode_t) -> Bool {
        if nodes[path] != nil { return true }
        guard case .directory? = nodes[(path as NSString).deletingLastPathComponent] else { return false }
        nodes[path] = .directory(uid: userID)
        return true
    }

    func readCheckedFile(_ path: String, maxBytes: Int) -> SetupCheckedRead {
        switch nodes[path] {
        case nil: return .absent
        case .symlink?: return .refused(.symlink, detail: "it is a symbolic link")
        case .directory?: return .refused(.notRegular, detail: "it is not a regular file")
        case .file(let data, let uid, let mode)?:
            if uid != userID { return .refused(.otherOwner, detail: "another user owns it") }
            if data.count > maxBytes { return .refused(.tooLarge, detail: "too large") }
            return .bytes(data, mode: mode)
        }
    }

    func createFile(_ path: String, data: Data, mode: mode_t) -> SetupCreateResult {
        if failCreate { return .failed("refused by the fake") }
        if nodes[path] != nil { return .exists }
        nodes[path] = .file(data, uid: userID, mode: mode)
        if path.contains(".browxai-tmp-"), let hook = afterTempCreated { hook(self) }
        return .created
    }

    func rename(_ from: String, to: String) -> Bool {
        guard !failRename, let node = nodes[from] else { return false }
        nodes[to] = node
        nodes[from] = nil
        renames += 1
        return true
    }

    func removeFile(_ path: String) { nodes[path] = nil }

    func contentsOfDirectory(_ path: String) -> [String] {
        let prefix = path == "/" ? "/" : path + "/"
        return nodes.keys.filter { $0.hasPrefix(prefix) && !$0.dropFirst(prefix.count).contains("/") }
            .map { String($0.dropFirst(prefix.count)) }
    }

    func syncDirectory(_ path: String) {}

    func randomSuffix() -> String {
        suffixCounter += 1
        return String(format: "%08x", suffixCounter)
    }

    func put(_ path: String, _ text: String, mode: mode_t = 0o600, uid: uid_t? = nil) {
        nodes[path] = .file(Data(text.utf8), uid: uid ?? userID, mode: mode)
    }

    func text(_ path: String) -> String? {
        if case .file(let data, _, _)? = nodes[path] { return String(decoding: data, as: UTF8.self) }
        return nil
    }

    func mode(_ path: String) -> mode_t? {
        if case .file(_, _, let mode)? = nodes[path] { return mode }
        return nil
    }

    func names(in dir: String, containing part: String) -> [String] {
        contentsOfDirectory(dir).filter { $0.contains(part) }.sorted()
    }
}

extension StatusModelCheck {
    static func setupGolden(_ name: String) -> [String: SetupJSON] {
        let path = doctorRepoRoot.appendingPathComponent("test/fixtures/setup-record/" + name).path
        guard let data = FileManager.default.contents(atPath: path), case .object(let o)? = parseSetupJSON(data) else {
            check(false, "setup record: cannot read \(name)")
            return [:]
        }
        return o
    }

    static func goldenCases(_ file: [String: SetupJSON]) -> [[String: SetupJSON]] {
        guard case .array(let items)? = file["cases"] else { return [] }
        return items.compactMap { if case .object(let o) = $0 { return o } else { return nil } }
    }

    static func goldenString(_ v: SetupJSON?) -> String? {
        if case .string(let s)? = v { return s }
        return nil
    }

    static func goldenBool(_ v: SetupJSON?) -> Bool? {
        if case .bool(let b)? = v { return b }
        return nil
    }

    static func goldenInt(_ v: SetupJSON?) -> Int? {
        if case .number(let d)? = v { return Int(d) }
        return nil
    }

    /// A record a golden spells out as JSON, through the reader's own check.
    static func goldenRecord(_ v: SetupJSON?) -> SetupRecord? {
        guard let v = v, case .ok(let record) = checkSetupRecord(v) else { return nil }
        return record
    }

    static func goldenDraft(_ v: SetupJSON?) -> SetupDraft? {
        guard let v = v else { return nil }
        let wrapped = SetupJSON.object(["version": .number(1), "drafts": .object(["app": v])])
        return goldenRecord(wrapped)?.drafts?[.app]
    }

    static func goldenUpdate(_ v: SetupJSON?) -> SetupRecordUpdate? {
        guard case .object(let o)? = v, let by = goldenString(o["by"]).flatMap(SetupWriter.init(rawValue:)),
            let at = goldenString(o["at"])
        else { return nil }
        var u = SetupRecordUpdate(by: by, at: at)
        u.deviceKind = goldenString(o["deviceKind"]).flatMap(SetupDeviceKind.init(rawValue:))
        switch o["language"] {
        case .null?: u.language = .clear
        case .string(let s)?: u.language = SetupLanguage(rawValue: s).map { .set($0) }
        default: break
        }
        if case .object(let c)? = o["consent"], let dv = goldenInt(c["defaultsVersion"]), let apps = goldenBool(c["desktopApps"]) {
            u.consent = (dv, apps)
        }
        if case .array(let steps)? = o["skip"] {
            u.skip = steps.compactMap { goldenString($0).flatMap(SetupStepID.init(rawValue:)) }
        }
        u.completedOnce = goldenBool(o["completedOnce"]) == true
        switch o["draft"] {
        case .null?: u.draft = .remove
        case let d?: u.draft = goldenDraft(d).map { .set($0) }
        case nil: break
        }
        return u
    }

    static func checkSetupRecordSide() {
        checkSetupRecordGoldens()
        checkSetupRecordParser()
        checkSetupRecordEncoding()
        checkDirectoryChainRule()
        checkSetupRecordFakeWriter()
        checkSetupRecordOnDisk()
    }

    // MARK: Goldens

    static func checkSetupRecordGoldens() {
        let records = setupGolden("records.json")
        check(goldenInt(records["version"]) == setupRecordVersion, "setup goldens: version pinned")
        check(goldenInt(records["maxBytes"]) == setupRecordMaxBytes, "setup goldens: size cap pinned")
        var outcomes = Set<String>()
        let recordCases = goldenCases(records)
        check(recordCases.count >= 40, "setup goldens: records.json read (\(recordCases.count) cases)")
        for c in recordCases {
            let name = goldenString(c["name"]) ?? "?"
            let text = (goldenBool(c["bom"]) == true ? "\u{FEFF}" : "") + (goldenString(c["text"]) ?? "")
            let expected = goldenString(c["outcome"]) ?? "?"
            outcomes.insert(expected)
            let got: String
            var record: SetupRecord? = nil
            if let raw = parseSetupJSON(Data(text.utf8)) {
                switch checkSetupRecord(raw) {
                case .ok(let r):
                    got = "ok"
                    record = r
                case .invalid: got = "invalid"
                case .unsupportedVersion: got = "unsupported-version"
                }
            } else {
                got = "malformed"
            }
            check(got == expected, "setup goldens: reads \(name): expected \(expected), got \(got)")
            if expected == "ok" {
                let want = goldenRecord(c["record"])
                check(want != nil && record == want, "setup goldens: \(name) reads to the expected record")
                if let r = record {
                    check(parseSetupJSON(encodeSetupRecord(r)).map(checkSetupRecord) == .ok(r), "setup goldens: \(name) survives a write and a read")
                }
            }
            // The same bytes through the file decoder: 0600 is read, anything wider is not.
            let decoded = decodeSetupRecord(Data(text.utf8), mode: 0o600)
            let decodedOutcome: String
            switch decoded {
            case .ok: decodedOutcome = "ok"
            case .ignored(let reason, _): decodedOutcome = reason.rawValue
            case .absent: decodedOutcome = "absent"
            }
            check(decodedOutcome == expected, "setup goldens: \(name) decodes the same from a file")
        }
        check(outcomes == ["ok", "invalid", "unsupported-version", "malformed"], "setup goldens: every outcome is covered")

        let merges = goldenCases(setupGolden("merge.json"))
        check(merges.count >= 15, "setup goldens: merge.json read")
        for c in merges {
            let name = goldenString(c["name"]) ?? "?"
            let current: SetupRecord? = { if case .null? = c["current"] { return nil }; return goldenRecord(c["current"]) }()
            guard let update = goldenUpdate(c["update"]), let expected = goldenRecord(c["expected"]) else {
                check(false, "setup goldens: merge \(name) could not be read")
                continue
            }
            let merged = mergeSetupRecord(current, update)
            check(merged == expected, "setup goldens: merges \(name)")
            check(parseSetupJSON(encodeSetupRecord(merged)).map(checkSetupRecord) == .ok(merged), "setup goldens: merge \(name) passes the check")
        }

        let steps = goldenCases(setupGolden("steps.json"))
        check(steps.count >= 10, "setup goldens: steps.json read")
        for c in steps {
            let name = goldenString(c["name"]) ?? "?"
            guard let step = goldenString(c["step"]).flatMap(SetupStepID.init(rawValue:)), case .object(let e)? = c["expected"] else {
                check(false, "setup goldens: step \(name) could not be read")
                continue
            }
            let record: SetupRecord? = { if case .null? = c["record"] { return nil }; return goldenRecord(c["record"]) }()
            let state = setupStepState(step, record: record, defaultsVersion: goldenInt(c["defaultsVersion"]) ?? 1, factsDone: goldenBool(c["factsDone"]))
            check(
                state.done == goldenBool(e["done"]) && state.skipped == goldenBool(e["skipped"])
                    && state.doneBy?.by.rawValue == goldenString(e["doneBy"]),
                "setup goldens: steps \(name)")
        }

        let drafts = goldenCases(setupGolden("drafts.json"))
        check(drafts.count >= 5, "setup goldens: drafts.json read")
        for c in drafts {
            let name = goldenString(c["name"]) ?? "?"
            let record: SetupRecord? = { if case .null? = c["record"] { return nil }; return goldenRecord(c["record"]) }()
            let surface = goldenString(c["surface"]).flatMap(SetupSurface.init(rawValue:)) ?? .app
            let expected: SetupDraft? = { if case .null? = c["expected"] { return nil }; return goldenDraft(c["expected"]) }()
            check(setupDraftChoices(record, surface: surface, defaultsVersion: goldenInt(c["defaultsVersion"]) ?? 1) == expected, "setup goldens: drafts \(name)")
        }

        let legacy = goldenCases(setupGolden("legacy-flag.json"))
        check(legacy.count >= 4, "setup goldens: legacy-flag.json read")
        for c in legacy {
            let name = goldenString(c["name"]) ?? "?"
            let record: SetupRecord? = { if case .null? = c["record"] { return nil }; return goldenRecord(c["record"]) }()
            let outcome = setupLegacyFlagOutcome(
                flagSet: goldenBool(c["flagSet"]) ?? false, requiredStepsDone: goldenBool(c["requiredStepsDone"]) ?? false, record: record)
            check(outcome.rawValue == goldenString(c["expected"]), "setup goldens: legacy flag \(name)")
        }
        let migrated = mergeSetupRecord(nil, setupLegacyCompletionUpdate(at: "2026-12-06T10:00:00Z"))
        check(migrated.completedOnce == SetupStamp(by: .appLegacy, at: "2026-12-06T10:00:00Z") && migrated.drafts == nil, "setup goldens: the legacy update stamps app-legacy and touches nothing else")

        let paths = setupGolden("paths.json")
        check(goldenString(paths["file"]) == setupRecordFileName, "setup goldens: the record's file name")
        var darwinCases = 0
        for c in goldenCases(paths) where goldenString(c["platform"]) == "darwin" {
            darwinCases += 1
            let home = goldenString(c["home"]) ?? ""
            check(setupRecordDirectory(home: home) == goldenString(c["expected"]), "setup goldens: directory \(goldenString(c["name"]) ?? "?")")
            check(setupRecordPath(home: home) == (goldenString(c["expected"]) ?? "") + "/" + setupRecordFileName, "setup goldens: path \(goldenString(c["name"]) ?? "?")")
        }
        check(darwinCases >= 2, "setup goldens: the macOS path cases ran")
    }

    // MARK: The reader's JSON

    static func outcome(_ text: String) -> String {
        guard let raw = parseSetupJSON(Data(text.utf8)) else { return "malformed" }
        switch checkSetupRecord(raw) {
        case .ok: return "ok"
        case .invalid: return "invalid"
        case .unsupportedVersion: return "unsupported-version"
        }
    }

    static func checkSetupRecordParser() {
        // Each expectation is what JSON.parse and the CLI's check make of the text.
        let cases: [(String, String, String)] = [
            (#"{"version":1.0}"#, "ok", "1.0 is the number 1"),
            (#"{"version":1e0}"#, "ok", "1e0 is the number 1"),
            (#"{"version":2,"version":1}"#, "ok", "a repeated key keeps its last value"),
            (#"{"version":1,"version":2}"#, "unsupported-version", "a repeated key keeps its last value, newer"),
            (" \t\n{\"version\":1}\r\n ", "ok", "space around the value"),
            (#"{"version":1} x"#, "malformed", "text after the value"),
            (#"{"version":01}"#, "malformed", "a leading zero"),
            (#"{"version":1.}"#, "malformed", "a dot with no digits"),
            (#"{"version":-}"#, "malformed", "a lone minus"),
            (#"{"version":1,}"#, "malformed", "a trailing comma"),
            ("{\"version\":1,\"x\":\"a\u{01}b\"}", "malformed", "a raw control character in a string"),
            (#"{"version":1,"language":{"value":"es","by":"app","at":"2026-12-06T10:00:00Z"}}"#, "ok", "an escaped letter"),
            (#"{"version":1,"language":{"value":"es\ud800","by":"app","at":"2026-12-06T10:00:00Z"}}"#, "invalid", "a lone surrogate never matches"),
            (#"{"version":9007199254740993}"#, "invalid", "a version past the safe integers"),
            (#"{"version":1e400}"#, "invalid", "an infinite version"),
            (#"{"version":true}"#, "invalid", "true is not 1"),
            ("{\"version\":1,\"x\":" + String(repeating: "[", count: 100_000) + String(repeating: "]", count: 100_000) + "}", "invalid", "deep nesting is read without recursion"),
            ("{\"version\":3,\"x\":" + String(repeating: "[", count: 100_000) + String(repeating: "]", count: 100_000) + "}", "unsupported-version", "deep nesting beside a newer version"),
            (String(repeating: "[", count: 100_000), "malformed", "unterminated deep nesting"),
            ("{\"version\":1,\"x\":" + String(repeating: "[{\"a\":", count: 40) + "1" + String(repeating: "}]", count: 40) + "}", "invalid", "deep objects are checked too"),
            ("{\"version\":1,\"x\":" + String(repeating: "[{\"a\":", count: 40) + "1" + String(repeating: "}]", count: 39) + "}", "malformed", "a deep object left open"),
            ("{\"version\":1,\"x\":" + String(repeating: "[[", count: 20) + "1,]" + String(repeating: "]", count: 39) + "}", "malformed", "a deep trailing comma"),
            (#"{"version":1,"deviceKind":{"value":"personal","by":"cli","at":"0000-01-01T00:00:00Z"}}"#, "ok", "year zero is a real instant"),
            (#"{"version":1,"deviceKind":{"value":"personal","by":"cli","at":"2027-02-29T00:00:00Z"}}"#, "invalid", "no 29 February outside a leap year"),
            (#"{"version":1,"deviceKind":{"value":"personal","by":"cli","at":"2100-02-29T00:00:00Z"}}"#, "invalid", "2100 is not a leap year"),
            (#"{"version":1,"deviceKind":{"value":"personal","by":"cli","at":"2000-02-29T00:00:00Z"}}"#, "ok", "2000 is a leap year"),
            (#"{"version":1,"deviceKind":{"value":"personal","by":"cli","at":"2026-12-06T10:00:60Z"}}"#, "invalid", "no second 60"),
            (#"{"version":1,"drafts":{"cli":{"step":"clients","selectedClients":["a234567890123456789012345678901234567890"]}}}"#, "ok", "a 40 character client id"),
            (#"{"version":1,"drafts":{"cli":{"step":"clients","selectedClients":["a2345678901234567890123456789012345678901"]}}}"#, "invalid", "a 41 character client id"),
            (#"{"version":1,"drafts":{"cli":{"step":"clients","selectedClients":["9lives"]}}}"#, "invalid", "a client id starts with a letter"),
            (#"{"version":1,"skipped":{}}"#, "ok", "an empty skipped list"),
            (#"{"version":1,"consent":{"defaultsVersion":2.5,"desktopApps":false,"by":"app","at":"2026-12-06T10:06:02Z"}}"#, "invalid", "a fractional defaults version"),
        ]
        for (text, expected, name) in cases {
            check(outcome(text) == expected, "setup parser: \(name): expected \(expected), got \(outcome(text))")
        }
        check(parseSetupJSON(Data([0x7B, 0x22, 0x76, 0xFF, 0x22, 0x3A, 0x31, 0x7D])).map(checkSetupRecord) != nil, "setup parser: a bad UTF-8 byte inside a string still parses, as Node reads it")
        check(outcome("{\"version\":1,\"x\u{FF}\":1}") == "invalid", "setup parser: a key with a non-ASCII letter is an unknown field")
        check(isSetupStamp("2026-12-06T10:02:11Z") && !isSetupStamp("2026-12-06T10:02:11z") && !isSetupStamp("2026-12-6T10:02:11Z"), "setup parser: stamp shape")
        check(setupStamp(Date(timeIntervalSince1970: 0)) == "1970-01-01T00:00:00Z", "setup parser: stamps are UTC to the second")
        check(setupStamp(Date(timeIntervalSince1970: 1_765_015_331.9)) == "2025-12-06T10:02:11Z", "setup parser: a stamp drops the fraction")
    }

    // MARK: The bytes a write produces

    static func checkSetupRecordEncoding() {
        let rfcExample = "{\n  \"version\": 1,\n  \"deviceKind\": {\n    \"value\": \"personal\",\n    \"by\": \"cli\",\n    \"at\": \"2026-12-06T10:02:11Z\"\n  },\n  \"language\": {\n    \"value\": \"es\",\n    \"by\": \"app\",\n    \"at\": \"2026-12-06T10:05:40Z\"\n  },\n  \"consent\": {\n    \"defaultsVersion\": 1,\n    \"desktopApps\": false,\n    \"by\": \"app\",\n    \"at\": \"2026-12-06T10:06:02Z\"\n  },\n  \"skipped\": {\n    \"clients\": {\n      \"by\": \"cli\",\n      \"at\": \"2026-12-06T10:03:00Z\"\n    }\n  },\n  \"completedOnce\": {\n    \"by\": \"app\",\n    \"at\": \"2026-12-06T10:07:30Z\"\n  },\n  \"drafts\": {\n    \"app\": {\n      \"step\": \"clients\",\n      \"selectedClients\": [\n        \"claude-desktop\"\n      ]\n    },\n    \"cli\": {\n      \"step\": \"browser\"\n    }\n  }\n}\n"
        // The same record with its fields in another order: the writer puts them in schema order.
        let shuffled = #"{"drafts":{"cli":{"step":"browser"},"app":{"selectedClients":["claude-desktop"],"step":"clients"}},"completedOnce":{"at":"2026-12-06T10:07:30Z","by":"app"},"skipped":{"clients":{"at":"2026-12-06T10:03:00Z","by":"cli"}},"consent":{"by":"app","at":"2026-12-06T10:06:02Z","desktopApps":false,"defaultsVersion":1},"language":{"at":"2026-12-06T10:05:40Z","by":"app","value":"es"},"deviceKind":{"at":"2026-12-06T10:02:11Z","by":"cli","value":"personal"},"version":1}"#
        if let raw = parseSetupJSON(Data(shuffled.utf8)), case .ok(let record) = checkSetupRecord(raw) {
            check(String(decoding: encodeSetupRecord(record), as: UTF8.self) == rfcExample, "setup encoding: the RFC example in the CLI's exact bytes")
        } else {
            check(false, "setup encoding: the RFC example reads")
        }
        let empty = SetupRecord(drafts: [.cli: SetupDraft(step: .clients, selectedClients: [])])
        check(
            String(decoding: encodeSetupRecord(empty), as: UTF8.self)
                == "{\n  \"version\": 1,\n  \"drafts\": {\n    \"cli\": {\n      \"step\": \"clients\",\n      \"selectedClients\": []\n    }\n  }\n}\n",
            "setup encoding: an empty list as JSON.stringify writes it")
        check(String(decoding: encodeSetupRecord(SetupRecord()), as: UTF8.self) == "{\n  \"version\": 1\n}\n", "setup encoding: version only")
    }

    // MARK: The directory chain rule

    static func checkDirectoryChainRule() {
        let me: uid_t = 501
        func dir(_ mode: mode_t, uid: uid_t = 501, gid: gid_t = 20, isDirectory: Bool = true) -> ChainDirectory {
            ChainDirectory(isDirectory: isDirectory, uid: uid, gid: gid, mode: S_IFDIR | mode)
        }
        let root = dir(0o755, uid: 0, gid: 0)
        let table: [([ChainDirectory], ChainLeafRule, Bool, String)] = [
            ([dir(0o700), dir(0o755), root], .privateDirectory, true, "a private folder under a private chain"),
            ([dir(0o755), root], .privateDirectory, true, "a 0755 folder: others read, nobody else writes"),
            ([dir(0o770), root], .privateDirectory, false, "the folder itself group-writable"),
            ([dir(0o720), root], .privateDirectory, false, "the folder itself group-writable, write only"),
            ([dir(0o702), root], .privateDirectory, false, "the folder itself world-writable, write only"),
            ([dir(0o1777), root], .privateDirectory, false, "the folder itself sticky and world-writable: no sticky exemption for the leaf"),
            ([dir(0o1770), root], .privateDirectory, false, "the folder itself sticky and group-writable"),
            ([dir(0o775, gid: 80), root], .privateDirectory, false, "the folder itself admin-writable"),
            ([dir(0o775, gid: 80), root], .adminGroupWritable, true, "a tool's bin may be admin-writable"),
            ([dir(0o777, gid: 80), root], .adminGroupWritable, false, "a tool's bin may not be world-writable"),
            ([dir(0o1777, gid: 80), root], .adminGroupWritable, false, "a tool's bin may not be world-writable, sticky or not"),
            ([dir(0o700), dir(0o777), root], .privateDirectory, false, "an ancestor world-writable, not sticky"),
            ([dir(0o700), dir(0o770), root], .privateDirectory, false, "an ancestor group-writable, not admin, not sticky"),
            ([dir(0o700), dir(0o1777, uid: 0), root], .privateDirectory, true, "a sticky ancestor (/tmp) above a folder of mine"),
            ([dir(0o700, uid: 0), dir(0o1777, uid: 0), root], .privateDirectory, true, "a sticky ancestor above a root folder"),
            ([dir(0o700, uid: 502), dir(0o1777, uid: 0), root], .privateDirectory, false, "a sticky ancestor above another user's folder"),
            ([dir(0o700), dir(0o1770), root], .privateDirectory, true, "a sticky group-writable ancestor above a folder of mine"),
            ([dir(0o700), dir(0o775, uid: 0, gid: 80), root], .privateDirectory, true, "an admin-writable ancestor"),
            ([dir(0o700), dir(0o777, uid: 0, gid: 80), root], .privateDirectory, false, "an admin group does not excuse world write"),
            ([dir(0o700), dir(0o755, uid: 502), root], .privateDirectory, false, "an ancestor another user owns"),
            ([dir(0o700, uid: 502), root], .privateDirectory, false, "the folder another user owns"),
            ([dir(0o600, isDirectory: false), root], .privateDirectory, false, "not a directory"),
            ([], .privateDirectory, false, "an empty chain"),
        ]
        for (chain, leaf, expected, name) in table {
            check(directoryChainVerdict(chain, uid: me, leaf: leaf) == expected, "chain rule: \(name)")
        }

        // The same rule on disk, as the CLI's test runs it.
        let fm = FileManager.default
        let base = NSTemporaryDirectory() + "chaincheck-\(UUID().uuidString)"
        try? fm.createDirectory(atPath: base, withIntermediateDirectories: true)
        defer {
            chmod(base + "/open", 0o700)
            try? fm.removeItem(atPath: base)
        }
        guard let real = resolveRealPath(base) else {
            check(false, "chain rule: temp folder")
            return
        }
        chmod(real, 0o700)
        check(directoryChainIsTrusted(startingAt: real), "chain rule on disk: a private temp folder")
        let inner = real + "/open/inner"
        try? fm.createDirectory(atPath: inner, withIntermediateDirectories: true)
        chmod(inner, 0o700)
        for (mode, expected) in [(0o777, false), (0o770, false), (0o1777, true), (0o700, true)] as [(mode_t, Bool)] {
            chmod(real + "/open", mode)
            check(directoryChainIsTrusted(startingAt: inner) == expected, "chain rule on disk: under a folder with mode \(String(mode, radix: 8))")
        }
        for mode: mode_t in [0o1777, 0o1770, 0o770, 0o720, 0o702] {
            chmod(inner, mode)
            check(!directoryChainIsTrusted(startingAt: inner), "chain rule on disk: the folder itself with mode \(String(mode, radix: 8))")
        }
        chmod(inner, 0o700)
        check(!directoryChainIsTrusted(startingAt: real + "/missing"), "chain rule on disk: a missing folder")
    }

    // MARK: The writer, in memory

    static let setupAt = "2026-12-06T10:00:00Z"
    static let setupLater = "2026-12-06T11:00:00Z"
    static let setupNow = Date(timeIntervalSince1970: 1_796_558_400)  // 2026-12-06T12:00:00Z

    static func checkSetupRecordFakeWriter() {
        let home = "/Users/someone"
        let dir = setupRecordDirectory(home: home)
        let path = setupRecordPath(home: home)
        func freshFS() -> FakeSetupRecordFileSystem {
            let fs = FakeSetupRecordFileSystem()
            for p in ["/Users", home, home + "/Library", home + "/Library/Application Support"] {
                fs.nodes[p] = .directory(uid: p == "/Users" ? 0 : fs.userID)
            }
            return fs
        }
        func temps(_ fs: FakeSetupRecordFileSystem) -> [String] { fs.names(in: dir, containing: ".browxai-tmp-") }
        func backups(_ fs: FakeSetupRecordFileSystem) -> [String] { fs.names(in: dir, containing: ".browxai-bak-") }
        func written(_ r: SetupRecordWriteResult) -> SetupRecord? {
            if case .written(let record) = r { return record }
            return nil
        }
        func refusal(_ r: SetupRecordWriteResult) -> SetupRecordWriteRefusal? {
            if case .refused(let why, _) = r { return why }
            return nil
        }

        // A first write makes the folder and a 0600 file in the CLI's bytes.
        var fs = freshFS()
        check(readSetupRecord(at: path, fs: fs) == .absent, "fake writer: no folder reads as absent")
        let first = writeSetupRecord(at: path, update: SetupRecordUpdate(by: .app, at: setupAt, deviceKind: .personal), now: setupNow, fs: fs)
        let firstRecord = SetupRecord(deviceKind: SetupAnswer(value: .personal, stamp: SetupStamp(by: .app, at: setupAt)))
        check(written(first) == firstRecord, "fake writer: a first write returns the record")
        check(fs.nodes[dir] == .directory(uid: fs.userID) && fs.mode(path) == 0o600, "fake writer: folder made, file 0600")
        check(fs.text(path).map { Data($0.utf8) } == encodeSetupRecord(firstRecord), "fake writer: the bytes are the CLI's")
        check(readSetupRecord(at: path, fs: fs) == .ok(firstRecord), "fake writer: reads back")
        check(temps(fs).isEmpty && backups(fs).isEmpty, "fake writer: no temp file and no backup left")

        // Only the fields it sets change; the CLI's answers and draft stay.
        fs = freshFS()
        fs.nodes[dir] = .directory(uid: fs.userID)
        fs.put(path, #"{"version":1,"language":{"value":"es","by":"cli","at":"2026-12-06T11:00:00Z"},"drafts":{"cli":{"step":"browser"}}}"#)
        var u = SetupRecordUpdate(by: .app, at: setupAt, deviceKind: .personal)
        u.language = .set(.en)
        u.draft = .set(SetupDraft(step: .clients, selectedClients: ["claude-desktop"]))
        let kept = written(writeSetupRecord(at: path, update: u, now: setupNow, fs: fs))
        check(kept?.language == SetupAnswer(value: .es, stamp: SetupStamp(by: .cli, at: setupLater)), "fake writer: a newer answer to the same field stays")
        check(kept?.drafts?[.cli] == SetupDraft(step: .browser) && kept?.drafts?[.app]?.selectedClients == ["claude-desktop"], "fake writer: each surface keeps its own draft")
        check(backups(fs).isEmpty, "fake writer: a valid record is not backed up")

        // Records that are replaced after a backup of their bytes.
        for (text, mode, name) in [
            (#"{"version": 1,"#, mode_t(0o600), "corrupt"),
            (#"{"version":1,"secret":"hunter2"}"#, mode_t(0o600), "schema-invalid"),
            (#"{"version":1}"#, mode_t(0o644), "readable by others"),
        ] {
            fs = freshFS()
            fs.nodes[dir] = .directory(uid: fs.userID)
            fs.put(path, text, mode: mode)
            if mode != 0o600 { check(readSetupRecord(at: path, fs: fs).ignoredReason == .permissions, "fake writer: a \(name) record is not read") }
            let r = writeSetupRecord(at: path, update: SetupRecordUpdate(by: .app, at: setupAt, completedOnce: true), now: setupNow, fs: fs)
            check(written(r)?.completedOnce == SetupStamp(by: .app, at: setupAt), "fake writer: a \(name) record is replaced")
            check(backups(fs) == ["setup-record.json.browxai-bak-20261206-120000"], "fake writer: a \(name) record gets one backup, got \(backups(fs))")
            check(fs.text(dir + "/" + (backups(fs).first ?? "")) == text && fs.mode(dir + "/" + (backups(fs).first ?? "")) == 0o600, "fake writer: the \(name) backup holds the old bytes at 0600")
            check(fs.mode(path) == 0o600 && fs.text(path)?.contains("hunter2") == false, "fake writer: the \(name) replacement is 0600 and clean")
        }

        // Files that are never replaced.
        let refusals: [(String, (FakeSetupRecordFileSystem) -> Void, SetupRecordWriteRefusal)] = [
            ("a newer version", { $0.put(path, #"{"version":2,"futureField":true}"#) }, .ignored(.unsupportedVersion)),
            ("an oversized file", { $0.put(path, String(repeating: " ", count: setupRecordMaxBytes + 1)) }, .ignored(.tooLarge)),
            ("a symlink", { $0.nodes[path] = .symlink("/tmp/elsewhere.json") }, .ignored(.symlink)),
            ("another user's file", { $0.put(path, #"{"version":1}"#, uid: 502) }, .ignored(.otherOwner)),
            ("a directory in the file's place", { $0.nodes[path] = .directory(uid: $0.userID) }, .ignored(.notRegular)),
            ("a symlinked folder", { $0.nodes[dir] = .symlink("/tmp/real") }, .ignored(.untrustedDirectory)),
            ("another user's folder", { $0.nodes[dir] = .directory(uid: 502) }, .ignored(.untrustedDirectory)),
            ("a folder under an untrusted chain", { $0.untrusted.insert(home + "/Library") }, .ignored(.untrustedDirectory)),
        ]
        for (name, plant, expected) in refusals {
            fs = freshFS()
            fs.nodes[dir] = fs.nodes[dir] ?? .directory(uid: fs.userID)
            plant(fs)
            let before = fs.nodes
            let r = writeSetupRecord(at: path, update: SetupRecordUpdate(by: .app, at: setupAt, deviceKind: .server), now: setupNow, fs: fs)
            check(refusal(r) == expected, "fake writer: refuses \(name), got \(r)")
            check(fs.nodes == before, "fake writer: \(name) leaves every file as it was")
            if case .ignored(let reason) = expected, reason != .unsupportedVersion {
                check(readSetupRecord(at: path, fs: fs).ignoredReason == reason, "fake reader: ignores \(name)")
            }
        }
        fs = freshFS()
        fs.nodes[dir] = .directory(uid: fs.userID)
        fs.put(path, #"{"version":2,"futureField":true}"#)
        check(readSetupRecord(at: path, fs: fs).ignoredReason == .unsupportedVersion, "fake reader: a newer version is reported unsupported")

        // An update that would put a path in the record is refused and writes nothing.
        fs = freshFS()
        var bad = SetupRecordUpdate(by: .app, at: setupAt)
        bad.draft = .set(SetupDraft(step: .clients, selectedClients: ["/usr/local/bin/x"]))
        check(refusal(writeSetupRecord(at: path, update: bad, now: setupNow, fs: fs)) == .ignored(.invalid), "fake writer: a path in a draft is refused")
        check(fs.nodes[path] == nil && temps(fs).isEmpty, "fake writer: nothing written for a refused update")
        check(refusal(writeSetupRecord(at: path, update: SetupRecordUpdate(by: .app, at: "yesterday", deviceKind: .server), now: setupNow, fs: fs)) == .ignored(.invalid), "fake writer: a stamp that is not one is refused")

        // Another writer changes the file between the read and the rename: merge again.
        fs = freshFS()
        fs.nodes[dir] = .directory(uid: fs.userID)
        fs.put(path, #"{"version":1}"#)
        var raced = false
        fs.afterTempCreated = { f in
            guard !raced else { return }
            raced = true
            f.put(path, #"{"version":1,"language":{"value":"es","by":"cli","at":"2026-12-06T10:30:00Z"}}"#)
        }
        let merged = written(writeSetupRecord(at: path, update: SetupRecordUpdate(by: .app, at: setupAt, deviceKind: .personal), now: setupNow, fs: fs))
        check(merged?.language?.value == .es && merged?.deviceKind?.value == .personal, "fake writer: a change mid-write is merged, not lost")
        check(fs.renames == 1 && temps(fs).isEmpty, "fake writer: one rename, the stale temp file removed")

        // A file that keeps changing is left alone after three tries.
        fs = freshFS()
        fs.nodes[dir] = .directory(uid: fs.userID)
        fs.put(path, #"{"version":1}"#)
        var flips = 0
        fs.afterTempCreated = { f in
            flips += 1
            f.put(path, "{\"version\":1,\"skipped\":{\"clients\":{\"by\":\"cli\",\"at\":\"2026-12-06T10:0\(flips):00Z\"}}}")
        }
        check(refusal(writeSetupRecord(at: path, update: SetupRecordUpdate(by: .app, at: setupAt, deviceKind: .server), now: setupNow, fs: fs)) == .changing, "fake writer: a record that keeps changing is refused")
        check(flips == 3 && fs.renames == 0 && temps(fs).isEmpty, "fake writer: three tries, no rename, no temp left")

        // A rename or create that fails leaves the file and removes the temp.
        fs = freshFS()
        fs.nodes[dir] = .directory(uid: fs.userID)
        fs.put(path, #"{"version":1}"#)
        fs.failRename = true
        check(refusal(writeSetupRecord(at: path, update: SetupRecordUpdate(by: .app, at: setupAt, deviceKind: .server), now: setupNow, fs: fs)) == .io, "fake writer: a failed rename is refused")
        check(fs.text(path) == #"{"version":1}"# && temps(fs).isEmpty, "fake writer: a failed rename leaves the file and no temp")
        fs.failRename = false
        fs.failCreate = true
        check(refusal(writeSetupRecord(at: path, update: SetupRecordUpdate(by: .app, at: setupAt, deviceKind: .server), now: setupNow, fs: fs)) == .io, "fake writer: a failed temp file is refused")
        check(fs.text(path) == #"{"version":1}"#, "fake writer: a failed temp file leaves the file")

        // Backups: the newest three of its own names stay, a foreign name is never pruned,
        // and a second backup in the same second gets an attempt suffix.
        fs = freshFS()
        fs.nodes[dir] = .directory(uid: fs.userID)
        for d in 1...4 { fs.put(dir + "/setup-record.json.browxai-bak-2026120\(d)-000000", "x") }
        fs.put(dir + "/setup-record.json.browxai-bak-notours", "x")
        fs.put(path, "not json")
        _ = writeSetupRecord(at: path, update: SetupRecordUpdate(by: .app, at: setupAt), now: setupNow, fs: fs)
        check(
            backups(fs) == [
                "setup-record.json.browxai-bak-20261203-000000", "setup-record.json.browxai-bak-20261204-000000",
                "setup-record.json.browxai-bak-20261206-120000", "setup-record.json.browxai-bak-notours",
            ], "fake writer: keeps the newest three backups, got \(backups(fs))")
        fs = freshFS()
        fs.nodes[dir] = .directory(uid: fs.userID)
        fs.put(path, "one")
        _ = writeSetupRecord(at: path, update: SetupRecordUpdate(by: .app, at: setupAt), now: setupNow, fs: fs)
        fs.put(path, "two")
        _ = writeSetupRecord(at: path, update: SetupRecordUpdate(by: .app, at: setupAt), now: setupNow, fs: fs)
        check(backups(fs) == ["setup-record.json.browxai-bak-20261206-120000", "setup-record.json.browxai-bak-20261206-120000-1"], "fake writer: a second backup in one second, got \(backups(fs))")
    }

    // MARK: The writer, on disk

    static func checkSetupRecordOnDisk() {
        let fm = FileManager.default
        let base = NSTemporaryDirectory() + "setuprecord-\(UUID().uuidString)"
        try? fm.createDirectory(atPath: base, withIntermediateDirectories: true)
        guard let real = resolveRealPath(base) else {
            check(false, "disk writer: temp folder")
            return
        }
        chmod(real, 0o700)
        defer {
            for p in [real + "/open", real + "/shared", real + "/leaf/browxai"] { chmod(p, 0o700) }
            try? fm.removeItem(atPath: real)
        }
        let disk = DarwinSetupRecordFileSystem()
        func modeOf(_ p: String) -> mode_t? {
            var st = stat()
            return lstat(p, &st) == 0 ? st.st_mode & 0o7777 : nil
        }
        let dir = real + "/home/browxai"
        let path = dir + "/" + setupRecordFileName
        check(readSetupRecord(at: path, fs: disk) == .absent, "disk writer: absent before the first write")
        let w = writeSetupRecord(at: path, update: SetupRecordUpdate(by: .app, at: setupAt, deviceKind: .server), now: setupNow, fs: disk)
        let expected = SetupRecord(deviceKind: SetupAnswer(value: .server, stamp: SetupStamp(by: .app, at: setupAt)))
        check(w == .written(expected), "disk writer: first write, got \(w)")
        check(modeOf(dir) == 0o700 && modeOf(real + "/home") == 0o700 && modeOf(path) == 0o600, "disk writer: folders 0700, file 0600")
        check(readSetupRecord(at: path, fs: disk) == .ok(expected), "disk writer: reads back")
        check(fm.contents(atPath: path) == encodeSetupRecord(expected), "disk writer: the CLI's bytes")
        check(((try? fm.contentsOfDirectory(atPath: dir)) ?? []) == [setupRecordFileName], "disk writer: no temp file or backup left")

        // Too widely readable: not read, replaced at 0600 after a backup.
        chmod(path, 0o644)
        check(readSetupRecord(at: path, fs: disk).ignoredReason == .permissions, "disk reader: a 0644 record is not read")
        _ = writeSetupRecord(at: path, update: SetupRecordUpdate(by: .app, at: setupLater, deviceKind: .personal), now: setupNow, fs: disk)
        check(modeOf(path) == 0o600 && ((try? fm.contentsOfDirectory(atPath: dir)) ?? []).filter { $0.contains(".browxai-bak-") }.count == 1, "disk writer: a 0644 record is replaced at 0600 after one backup")

        // A newer version and an oversized file stay exactly as they are.
        let newer = #"{"version":2,"futureField":true}"#
        try? Data(newer.utf8).write(to: URL(fileURLWithPath: path))
        chmod(path, 0o600)
        check(readSetupRecord(at: path, fs: disk).ignoredReason == .unsupportedVersion, "disk reader: a newer version is unsupported")
        check(writeSetupRecord(at: path, update: SetupRecordUpdate(by: .app, at: setupAt), now: setupNow, fs: disk) == .refused(.ignored(.unsupportedVersion), detail: "version 2 is newer than this build reads (1)"), "disk writer: a newer version is never overwritten")
        check(fm.contents(atPath: path) == Data(newer.utf8), "disk writer: the newer record is untouched")
        try? Data(repeating: 0x20, count: setupRecordMaxBytes + 1).write(to: URL(fileURLWithPath: path))
        check(readSetupRecord(at: path, fs: disk).ignoredReason == .tooLarge, "disk reader: over 64 KB is not read")
        try? Data(("{\"version\":1}" + String(repeating: " ", count: setupRecordMaxBytes - 13)).utf8).write(to: URL(fileURLWithPath: path))
        check(readSetupRecord(at: path, fs: disk) == .ok(SetupRecord()), "disk reader: exactly 64 KB is read")

        // A symlink, to a valid record, is neither read nor written through.
        let target = real + "/elsewhere.json"
        try? Data(#"{"version":1}"#.utf8).write(to: URL(fileURLWithPath: target))
        chmod(target, 0o600)
        unlink(path)
        symlink(target, path)
        check(readSetupRecord(at: path, fs: disk).ignoredReason == .symlink, "disk reader: a symlink is not followed")
        check(writeSetupRecord(at: path, update: SetupRecordUpdate(by: .app, at: setupAt), now: setupNow, fs: disk) == .refused(.ignored(.symlink), detail: "it is a symbolic link"), "disk writer: a symlink is refused")
        check(fm.contents(atPath: target) == Data(#"{"version":1}"#.utf8), "disk writer: the link's target is untouched")
        unlink(path)

        // A hardlink (st_nlink > 1) is neither read nor written through.
        let hardTarget = real + "/hard-elsewhere.json"
        try? Data(#"{"version":1}"#.utf8).write(to: URL(fileURLWithPath: hardTarget))
        chmod(hardTarget, 0o600)
        check(Darwin.link(hardTarget, path) == 0, "disk hardlink: created test hardlink")
        check(readSetupRecord(at: path, fs: disk).ignoredReason == .notRegular, "disk reader: a hardlink is refused")
        check(writeSetupRecord(at: path, update: SetupRecordUpdate(by: .app, at: setupAt), now: setupNow, fs: disk) == .refused(.ignored(.notRegular), detail: "it has multiple hard links"), "disk writer: a hardlink is refused")
        check(fm.contents(atPath: hardTarget) == Data(#"{"version":1}"#.utf8), "disk writer: the hardlink target is untouched")
        unlink(path)
        unlink(hardTarget)

        // The folder rules, on read and on write.
        for mode: mode_t in [0o1777, 0o770] {
            try? Data(#"{"version":1}"#.utf8).write(to: URL(fileURLWithPath: path))
            chmod(path, 0o600)
            chmod(dir, mode)
            check(readSetupRecord(at: path, fs: disk).ignoredReason == .untrustedDirectory, "disk reader: a record folder with mode \(String(mode, radix: 8)) is refused")
            check(writeSetupRecord(at: path, update: SetupRecordUpdate(by: .app, at: setupAt), now: setupNow, fs: disk) == .refused(.ignored(.untrustedDirectory), detail: "the folder or one above it can be changed by another user"), "disk writer: a record folder with mode \(String(mode, radix: 8)) is refused")
            chmod(dir, 0o700)
        }
        let openDir = real + "/open"
        mkdir(openDir, 0o700)
        chmod(openDir, 0o777)
        check(refusalOf(writeSetupRecord(at: openDir + "/browxai/" + setupRecordFileName, update: SetupRecordUpdate(by: .app, at: setupAt), now: setupNow, fs: disk)) == .ignored(.untrustedDirectory), "disk writer: a folder under a world-writable parent is refused")
        let shared = real + "/shared"
        mkdir(shared, 0o700)
        chmod(shared, 0o1777)
        let below = shared + "/browxai/" + setupRecordFileName
        check(writeSetupRecord(at: below, update: SetupRecordUpdate(by: .app, at: setupAt), now: setupNow, fs: disk) == .written(SetupRecord()), "disk writer: a private folder below a sticky one is fine")
        let linked = real + "/linked"
        symlink(real + "/home", linked)
        check(readSetupRecord(at: linked + "/" + setupRecordFileName, fs: disk).ignoredReason == .untrustedDirectory, "disk reader: a symlinked record folder is refused")
    }

    static func refusalOf(_ r: SetupRecordWriteResult) -> SetupRecordWriteRefusal? {
        if case .refused(let why, _) = r { return why }
        return nil
    }
}
