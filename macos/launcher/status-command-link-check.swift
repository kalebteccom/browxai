// Local self-check for RFC 0024 Slice S13 ("Command line tool"):
// - `status-command-link-model.swift` against ALL 20 S5 goldens (L1..L20) in
//   `test/fixtures/command-link/cases.json`, loaded via `#filePath`, plus
//   wording helpers, `command-link.json` strict parser/encoder, and short-command
//   terminal snippets;
// - `status-command-link-io.swift` real-disk tests for the descriptor-checked
//   writer (`open(O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)`, `fstat`, `symlinkat`,
//   `renameat`), `command-link.json` W1-W4 safe reader/writer (`0600`, `st_nlink > 1`
//   refusal), fallback `~/.local/bin` safety, login-shell PATH probe (untrusted shell,
//   writable shell, timeout SIGKILL, bounded cap), and directory/bundle probes.
// Not compiled into Browxai.app and not run in CI.

import Darwin
import Foundation

extension StatusModelCheck {
    static func checkCommandLink() {
        checkCommandLinkGoldens()
        checkCommandLinkModelBeyondGoldens()
        checkCommandLinkWordingAndStepModel()
        checkCommandLinkRecordModel()
        checkCommandLinkShortSnippets()
        checkCommandLinkWriterOnDisk()
        checkCommandLinkRecordIOOnDisk()
        checkCommandLinkLoginShellAndProbe()
    }

    // MARK: - S5 goldens (test/fixtures/command-link/cases.json)

    private static func parseCommandAtEntry(_ raw: [String: Any]?) -> CommandAtEntry {
        guard let obj = raw, let kind = obj["kind"] as? String else { return .none }
        switch kind {
        case "none":
            return .none
        case "file":
            return .file
        case "link":
            let target = obj["target"] as? String ?? ""
            let targetExists = obj["targetExists"] as? Bool ?? false
            let targetKindRaw = obj["targetKind"] as? String ?? "foreign"
            let targetKind = CommandLinkTargetKind(rawValue: targetKindRaw) ?? .foreign
            return .link(target: target, targetExists: targetExists, targetKind: targetKind)
        default:
            check(false, "command-link goldens: unknown command kind '\(kind)'")
            return .none
        }
    }

    private static func parseOctalMode(_ raw: Any?, fallback: Int = 0o755) -> Int {
        if let s = raw as? String, let parsed = Int(s, radix: 8) {
            return parsed
        }
        if let n = raw as? Int {
            return n
        }
        return fallback
    }

    private static func checkCommandLinkGoldens() {
        let fixturePath = doctorRepoRoot.appendingPathComponent("test/fixtures/command-link/cases.json").path
        guard let data = FileManager.default.contents(atPath: fixturePath),
            let doc = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let contextDefaults = doc["contextDefaults"] as? [String: Any],
            let entryDefaults = doc["entryDefaults"] as? [String: Any],
            let cases = doc["cases"] as? [[String: Any]]
        else {
            check(false, "command-link goldens: cannot read \(fixturePath)")
            return
        }

        let ids = cases.compactMap { $0["id"] as? String }
        let expectedIDs = (1...20).map { "L\($0)" }
        check(ids == expectedIDs, "command-link goldens: holds L1..L20 in order, got \(ids)")

        for c in cases {
            let id = c["id"] as? String ?? "?"
            let ctxOverrides = c["context"] as? [String: Any] ?? [:]
            var ctx = contextDefaults
            for (k, v) in ctxOverrides { ctx[k] = v }

            let home = ctx["home"] as? String ?? "/Users/ana"
            let workspace = ctx["workspace"] as? String
            let bundle = ctx["bundle"] as? String
            let caskManaged = ctx["caskManaged"] as? Bool ?? false

            let rawEntries = c["entries"] as? [[String: Any]] ?? []
            let entries: [PathEntryFacts] = rawEntries.map { raw in
                var merged = entryDefaults
                for (k, v) in raw { merged[k] = v }
                let entry = merged["entry"] as? String ?? ""
                let exists = merged["exists"] as? Bool ?? true
                let isDirectory = merged["isDirectory"] as? Bool ?? true
                let resolved = merged["resolved"] as? String ?? entry
                let ownerRaw = merged["owner"] as? String ?? "user"
                let owner = CommandLinkDirOwner(rawValue: ownerRaw) ?? .other
                let mode = parseOctalMode(merged["mode"], fallback: 0o755)
                let writable = merged["writable"] as? Bool ?? true
                let ancestorWritableByOther = merged["ancestorWritableByOther"] as? Bool ?? false
                let homebrewBin = merged["homebrewBin"] as? Bool ?? false
                let command = parseCommandAtEntry(merged["command"] as? [String: Any])
                return PathEntryFacts(
                    entry: entry,
                    exists: exists,
                    isDirectory: isDirectory,
                    resolved: resolved,
                    owner: owner,
                    mode: mode,
                    writable: writable,
                    ancestorWritableByOther: ancestorWritableByOther,
                    homebrewBin: homebrewBin,
                    command: command)
            }

            let input = CommandLinkInput(
                entries: entries,
                home: home,
                workspace: workspace,
                bundle: bundle,
                caskManaged: caskManaged)
            let outcome = decideCommandLink(input)
            let expected = c["expected"] as? [String: Any] ?? [:]

            let expectedResult = expected["result"] as? String ?? ""
            let expectedReason = expected["reason"] as? String ?? ""
            check(
                outcome.decision.resultString == expectedResult,
                "command-link \(id): result got \(outcome.decision.resultString), expected \(expectedResult)")
            check(
                outcome.decision.reasonString == expectedReason,
                "command-link \(id): reason got \(outcome.decision.reasonString), expected \(expectedReason)")
            if let expectedDir = expected["dir"] as? String {
                check(
                    outcome.decision.dir == expectedDir,
                    "command-link \(id): dir got \(outcome.decision.dir ?? "nil"), expected \(expectedDir)")
            }
            if let expectedOld = expected["oldTarget"] as? String {
                check(
                    outcome.decision.oldTarget == expectedOld,
                    "command-link \(id): oldTarget got \(outcome.decision.oldTarget ?? "nil"), expected \(expectedOld)")
            }
            if case .noSafeDirectory(let fallback, let exportLine) = outcome.decision {
                check(fallback == "\(home)/.local/bin", "command-link \(id): fallback path")
                check(exportLine == commandLinkFallbackExportLine, "command-link \(id): export line")
            }
            let verdicts = outcome.entries.map(\.eligibility.verdictString)
            let expectedVerdicts = expected["entries"] as? [String] ?? []
            check(
                verdicts == expectedVerdicts,
                "command-link \(id): verdicts got \(verdicts), expected \(expectedVerdicts)")
        }
    }

    // MARK: - Additional pure rule tests matching src/setup/command-link.test.ts

    private static func makeEntryFacts(
        _ path: String,
        exists: Bool = true,
        isDirectory: Bool = true,
        resolved: String? = nil,
        owner: CommandLinkDirOwner = .user,
        mode: Int = 0o755,
        writable: Bool = true,
        ancestorWritableByOther: Bool = false,
        homebrewBin: Bool = false,
        command: CommandAtEntry = .none
    ) -> PathEntryFacts {
        PathEntryFacts(
            entry: path,
            exists: exists,
            isDirectory: isDirectory,
            resolved: resolved ?? path,
            owner: owner,
            mode: mode,
            writable: writable,
            ancestorWritableByOther: ancestorWritableByOther,
            homebrewBin: homebrewBin,
            command: command)
    }

    private static func checkCommandLinkModelBeyondGoldens() {
        let bundleDir = makeEntryFacts("/Applications/Browxai.app/Contents/Resources/bin")
        check(
            commandLinkEntryEligibility(bundleDir, home: "/Users/ana", bundle: "/Applications/Browxai.app")
                == .ineligible(.appBundle),
            "command-link model: refuses directory inside app bundle")

        check(
            commandLinkEntryEligibility(makeEntryFacts("/Users/ana/file", isDirectory: false), home: "/Users/ana")
                == .ineligible(.notDirectory),
            "command-link model: refuses non-directory on PATH")

        for temp in ["/tmp/bin", "/private/tmp", "/var/folders/ab/cd/T/x", "/private/var/folders/ab"] {
            check(
                commandLinkEntryEligibility(makeEntryFacts("/Users/ana/bin", resolved: temp), home: "/Users/ana")
                    == .ineligible(.tempDirectory),
                "command-link model: refuses temp root \(temp)")
        }

        check(
            commandLinkEntryEligibility(
                makeEntryFacts("/Users/ana/work-bin"), home: "/Users/ana", workspace: "/Users/ana/work")
                == .eligible,
            "command-link model: sibling sharing workspace prefix is allowed")
        check(
            commandLinkEntryEligibility(makeEntryFacts("/usr/local/bin", owner: .root), home: "/Users/ana")
                == .eligible,
            "command-link model: root-owned directory writable by user is allowed")

        let nonBrewBeatsBrew = decideCommandLink(
            CommandLinkInput(
                entries: [
                    makeEntryFacts("/opt/homebrew/bin", homebrewBin: true),
                    makeEntryFacts("/usr/local/bin", owner: .root),
                ],
                home: "/Users/ana",
                workspace: nil,
                bundle: nil,
                caskManaged: false))
        check(
            nonBrewBeatsBrew.decision == .link(reason: .linkPathDirectory, dir: "/usr/local/bin"),
            "command-link model: prefers non-Homebrew path directory over Homebrew")

        let firstHomeWins = decideCommandLink(
            CommandLinkInput(
                entries: [makeEntryFacts("/Users/ana/bin"), makeEntryFacts("/Users/ana/.local/bin")],
                home: "/Users/ana",
                workspace: nil,
                bundle: nil,
                caskManaged: false))
        check(
            firstHomeWins.decision == .link(reason: .linkHomeDirectory, dir: "/Users/ana/bin"),
            "command-link model: picks first home directory in PATH order")

        let existingBeatsCask = decideCommandLink(
            CommandLinkInput(
                entries: [makeEntryFacts("/Users/ana/bin", command: .file)],
                home: "/Users/ana",
                workspace: nil,
                bundle: nil,
                caskManaged: true))
        check(
            existingBeatsCask.decision == .shadowed(reason: .shadowedByFile, dir: "/Users/ana/bin"),
            "command-link model: existing browxai on PATH wins over caskManaged")
        check(commandLinkIsShadowed(existingBeatsCask.decision), "command-link model: shadowed helper")
        check(!commandLinkIsOnPath(existingBeatsCask.decision), "command-link model: shadowed is not onPath")
        check(
            commandLinkIsOnPath(.alreadyLinked(dir: "/Users/ana/.local/bin")),
            "command-link model: alreadyLinked is onPath")

        check(
            isBrowxaiLinkTarget("/Applications/Browxai.app/Contents/Resources/bin/browxai"),
            "command-link target: recognises app wrapper")
        check(
            isBrowxaiLinkTarget("/Users/ana/.browxai-runtime/bin/browxai"),
            "command-link target: recognises runtime launcher")
        check(
            isBrowxaiLinkTarget("/usr/local/lib/node_modules/browxai/dist/cli.js"),
            "command-link target: recognises npm bin")
        check(
            isBrowxaiLinkTarget("/srv/rt/bin/browxai", runtimeDirs: ["/srv/rt/"]),
            "command-link target: recognises custom runtimeDir")
        check(
            !isBrowxaiLinkTarget("/usr/local/lib/other-tool/bin/x")
                && !isBrowxaiLinkTarget("/Users/ana/scripts/browxai")
                && !isBrowxaiLinkTarget("/srv/rt/bin/browxai"),
            "command-link target: refuses foreign targets")
        check(
            browxaiAppBundlePath(forWrapperTarget: "/Applications/Browxai.app/Contents/Resources/bin/browxai")
                == "/Applications/Browxai.app",
            "command-link target: extracts enclosing .app bundle path")
        check(
            browxaiAppBundlePath(forWrapperTarget: "/Users/ana/.browxai-runtime/bin/browxai") == nil,
            "command-link target: non-app target has nil bundle path")
    }

    // MARK: - Wording and wizard step model

    private static func checkCommandLinkWordingAndStepModel() {
        check(
            commandLinkFriendlyDirectory("/opt/homebrew/bin", home: "/Users/ana", homebrewBin: true)
                == "in your Homebrew folder",
            "command-link wording: Homebrew folder")
        check(
            commandLinkFriendlyDirectory("/Users/ana/.local/bin", home: "/Users/ana")
                == "in your personal bin folder",
            "command-link wording: personal bin folder")
        check(
            commandLinkFriendlyDirectory("/usr/local/bin", home: "/Users/ana")
                == "in your local bin folder",
            "command-link wording: local bin folder")
        check(
            commandLinkFriendlyDirectory("/opt/tools/bin", home: "/Users/ana")
                == "in a folder on your PATH",
            "command-link wording: generic PATH folder")

        check(
            commandLinkOldInstallLabel("/Users/ana/Downloads/Browxai.app/Contents/Resources/bin/browxai")
                == "an older copy of Browxai.app",
            "command-link wording: old app label")
        check(
            commandLinkOldInstallLabel("/Users/ana/.browxai-runtime/bin/browxai")
                == "the Browxai command line runtime",
            "command-link wording: runtime label")
        check(
            commandLinkOldInstallLabel("/usr/local/lib/node_modules/browxai/dist/cli.js")
                == "an npm install of browxai",
            "command-link wording: npm label")

        let replaceOutcome = CommandLinkOutcome(
            decision: .replace(
                dir: "/opt/homebrew/bin",
                oldTarget: "/Users/ana/.browxai-runtime/bin/browxai"),
            entries: [])
        let replaceStep = buildCommandLinkStepModel(
            outcome: replaceOutcome, home: "/Users/ana", usedFallbackPath: true)
        check(replaceStep.needsReplaceConfirmation, "command-link step: replace requires confirmation")
        check(
            replaceStep.confirmationBody?.contains("hash -r") == true
                && replaceStep.postReplaceHint?.contains("hash -r") == true,
            "command-link step: replace mentions hash -r")
        check(
            replaceStep.summary.contains("in your Homebrew folder")
                && replaceStep.summary.contains("This applies to new terminals."),
            "command-link step: fallback path note and friendly folder")
        check(
            !replaceStep.summary.contains("/Users/") && !replaceStep.summary.contains("/opt/"),
            "command-link step: no raw path in default summary")

        let caskStep = buildCommandLinkStepModel(
            outcome: CommandLinkOutcome(decision: .caskManaged, entries: []), home: "/Users/ana")
        check(caskStep.skippedByCask && caskStep.isDone && !caskStep.canInstall, "command-link step: cask skips")

        let fallbackStep = buildCommandLinkStepModel(
            outcome: CommandLinkOutcome(
                decision: .noSafeDirectory(
                    fallback: "/Users/ana/.local/bin", exportLine: commandLinkFallbackExportLine),
                entries: []),
            home: "/Users/ana")
        check(
            fallbackStep.exportLine == commandLinkFallbackExportLine && fallbackStep.canInstall,
            "command-link step: noSafeDirectory carries export line")

        let allText = [
            replaceStep.summary, replaceStep.detail ?? "", replaceStep.confirmationBody ?? "",
            caskStep.summary, fallbackStep.summary, fallbackStep.detail ?? "",
        ].joined(separator: " ")
        check(
            !allText.contains("\u{2013}") && !allText.contains("\u{2014}"),
            "command-link step: zero em/en dashes")
    }

    // MARK: - command-link.json model

    private static func checkCommandLinkRecordModel() {
        let record = CommandLinkRecord(
            linkPath: "/Users/ana/.local/bin/browxai",
            target: "/Applications/Browxai.app/Contents/Resources/bin/browxai",
            createdBy: .app,
            updatedAt: "2026-12-09T04:00:00Z")
        let encoded = encodeCommandLinkRecord(record)
        let text = String(decoding: encoded, as: UTF8.self)
        check(text.hasSuffix("}\n"), "command-link record: canonical encoding ends with newline")
        check(
            !text.contains("\\/"),
            "command-link record: slashes are not escaped")
        check(
            parseCommandLinkRecord(encoded) == .ok(record),
            "command-link record: canonical round-trip")

        let dupJSON = Data(
            #"{"version":1,"version":1,"linkPath":"/Users/ana/.local/bin/browxai","target":"/Applications/Browxai.app/Contents/Resources/bin/browxai","createdBy":"app","updatedAt":"2026-12-09T04:00:00Z"}"#
                .utf8)
        if case .malformed = parseCommandLinkRecord(dupJSON) {
            // rejected as expected
        } else {
            check(false, "command-link record: duplicate key must be rejected")
        }

        let bomData = Data([0xEF, 0xBB, 0xBF]) + encoded
        if case .malformed = parseCommandLinkRecord(bomData) {
            // rejected as expected
        } else {
            check(false, "command-link record: UTF-8 BOM must be rejected")
        }

        let futureJSON = Data(
            #"{"version":2,"linkPath":"/Users/ana/.local/bin/browxai","target":"/Applications/Browxai.app/Contents/Resources/bin/browxai","createdBy":"app","updatedAt":"2026-12-09T04:00:00Z"}"#
                .utf8)
        if case .unsupportedVersion = parseCommandLinkRecord(futureJSON) {
            // rejected as expected
        } else {
            check(false, "command-link record: future version must be unsupportedVersion")
        }

        let badPayloads = [
            #"{"version":1,"extra":true,"linkPath":"/Users/ana/.local/bin/browxai","target":"/Applications/Browxai.app/Contents/Resources/bin/browxai","createdBy":"app","updatedAt":"2026-12-09T04:00:00Z"}"#,
            #"{"version":true,"linkPath":"/Users/ana/.local/bin/browxai","target":"/Applications/Browxai.app/Contents/Resources/bin/browxai","createdBy":"app","updatedAt":"2026-12-09T04:00:00Z"}"#,
            #"{"version":1,"linkPath":"/Users/ana/.local/bin/other","target":"/Applications/Browxai.app/Contents/Resources/bin/browxai","createdBy":"app","updatedAt":"2026-12-09T04:00:00Z"}"#,
            #"{"version":1,"linkPath":"relative/browxai","target":"/Applications/Browxai.app/Contents/Resources/bin/browxai","createdBy":"app","updatedAt":"2026-12-09T04:00:00Z"}"#,
            #"{"version":1,"linkPath":"/Users/ana/.local/bin/../bin/browxai","target":"/Applications/Browxai.app/Contents/Resources/bin/browxai","createdBy":"app","updatedAt":"2026-12-09T04:00:00Z"}"#,
            #"{"version":1,"linkPath":"/Users/ana/.local/bin/browxai","target":"/Applications/Browxai.app/Contents/Resources/bin/browxai","createdBy":"daemon","updatedAt":"2026-12-09T04:00:00Z"}"#,
            #"{"version":1,"linkPath":"/Users/ana/.local/bin/browxai","target":"/Applications/Browxai.app/Contents/Resources/bin/browxai","createdBy":"app","updatedAt":"not-a-date"}"#,
        ]
        for (i, bad) in badPayloads.enumerated() {
            if case .invalid = parseCommandLinkRecord(Data(bad.utf8)) {
                // rejected as expected
            } else {
                check(false, "command-link record: invalid payload #\(i) must be rejected")
            }
        }
    }

    // MARK: - Short-command terminal snippets

    private static func checkCommandLinkShortSnippets() {
        let w = "/Applications/Browxai.app/Contents/Resources/bin/browxai"
        let shortSnippets = buildMcpSnippets(wrapperPath: w, commandOnPath: true)
        check(shortSnippets.count == 6, "short snippets: count matches")
        // GUI JSON and TOML keep the absolute wrapper path.
        check(
            shortSnippets[0].text.contains("\"command\": \"\(w)\""),
            "short snippets: GUI JSON config keeps absolute wrapper path")
        check(
            shortSnippets[3].text.contains("command = \"\(w)\""),
            "short snippets: Codex TOML keeps absolute wrapper path")
        // Terminal commands switch to short `browxai bridge`.
        check(
            shortSnippets[1].text == "claude mcp add --scope user browxai -- browxai bridge",
            "short snippets: Claude Code terminal command uses short browxai name, got \(shortSnippets[1].text)")
        check(
            shortSnippets[2].text == "codex mcp add browxai -- browxai bridge",
            "short snippets: Codex terminal command uses short browxai name, got \(shortSnippets[2].text)")

        let longSnippets = buildMcpSnippets(wrapperPath: w, commandOnPath: false)
        check(
            longSnippets[1].text == "claude mcp add --scope user browxai -- '\(w)' 'bridge'",
            "short snippets: commandOnPath false keeps quoted wrapper path for Claude Code")
        check(
            longSnippets[2].text == "codex mcp add browxai -- '\(w)' 'bridge'",
            "short snippets: commandOnPath false keeps quoted wrapper path for Codex")

        check(
            mcpEntryForm(command: "browxai", args: ["bridge"], wrapperPath: w, allowShortCommand: true) == .bridge,
            "short snippets: mcpEntryForm recognizes short browxai bridge when allowShortCommand is true")
        check(
            mcpEntryForm(command: "browxai", args: ["bridge"], wrapperPath: w, allowShortCommand: false)
                == .other("browxai bridge"),
            "short snippets: mcpEntryForm does not match short browxai when allowShortCommand is false")
        // Terminal-registered CLI clients (Claude Code, Codex) accept bare "browxai" when on PATH.
        check(
            mcpClientStatus(
                McpClientDetection(
                    client: .claudeCode, binaryPath: "/b/claude", configuredCommand: "browxai",
                    configuredArgs: ["bridge"]),
                wrapperPath: w, commandOnPath: true) == .connected,
            "short snippets: Claude Code CLI recognizes short browxai bridge when on PATH")
        check(
            mcpClientStatus(
                McpClientDetection(
                    client: .codex, binaryPath: "/b/codex", configuredCommand: "browxai",
                    configuredArgs: ["bridge"]),
                wrapperPath: w, commandOnPath: true) == .connected,
            "short snippets: Codex CLI recognizes short browxai bridge when on PATH")
        check(
            mcpClientStatus(
                McpClientDetection(
                    client: .claudeCode, binaryPath: "/b/claude", configuredCommand: "browxai",
                    configuredArgs: ["bridge"]),
                wrapperPath: w, commandOnPath: false) == .differentPath("browxai bridge"),
            "short snippets: Claude Code CLI refuses short browxai when commandOnPath is false")
        // GUI JSON clients (Claude Desktop, Cursor, .mcp.json) MUST NOT match bare "browxai"
        // even when commandOnPath is true, because launchd's PATH typically omits user bin dirs.
        for guiClient in McpJsonClient.allCases {
            let bareGui = McpJsonDetection(
                client: guiClient,
                installed: true,
                file: .present(configuredCommand: "browxai", configuredArgs: ["bridge"]))
            check(
                mcpJsonStatus(bareGui, wrapperPath: w, commandOnPath: true)
                    == .differentPath("browxai bridge"),
                "short snippets: GUI client \(guiClient.title) MUST NOT count bare browxai as connected")
            let absGui = McpJsonDetection(
                client: guiClient,
                installed: true,
                file: .present(configuredCommand: w, configuredArgs: ["bridge"]))
            check(
                mcpJsonStatus(absGui, wrapperPath: w, commandOnPath: true) == .connected,
                "short snippets: GUI client \(guiClient.title) connects with absolute wrapperPath")
        }

        check(
            terminalCommandSnippet(arguments: ["doctor"], wrapperPath: w, commandOnPath: true)
                == "browxai doctor",
            "short snippets: terminalCommandSnippet uses short browxai when on PATH")
        check(
            terminalCommandSnippet(arguments: ["doctor"], wrapperPath: w, commandOnPath: false)
                == "'\(w)' doctor",
            "short snippets: terminalCommandSnippet uses quoted wrapper when not on PATH")
        check(
            terminalCommandSnippet(arguments: ["doctor"], wrapperPath: nil, commandOnPath: false)
                == "npx -y browxai doctor",
            "short snippets: terminalCommandSnippet falls back to npx without wrapper")
    }

    // MARK: - Real-disk descriptor-checked writer tests

    private static func makeTempWorkspace(_ prefix: String) -> String {
        let fm = FileManager.default
        let raw = NSTemporaryDirectory() + "\(prefix)-\(UUID().uuidString)"
        try? fm.createDirectory(atPath: raw, withIntermediateDirectories: true)
        chmod(raw, 0o755)
        return resolveRealPath(raw) ?? raw
    }

    private static func restorePermissionsRecursive(_ dir: String) {
        var st = stat()
        guard lstat(dir, &st) == 0, (st.st_mode & S_IFMT) == S_IFDIR else { return }
        chmod(dir, 0o700)
        for name in (try? FileManager.default.contentsOfDirectory(atPath: dir)) ?? [] {
            restorePermissionsRecursive((dir as NSString).appendingPathComponent(name))
        }
    }

    private static func checkCommandLinkWriterOnDisk() {
        let fm = FileManager.default
        let base = makeTempWorkspace("browxai-s13-writer")
        defer {
            restorePermissionsRecursive(base)
            try? fm.removeItem(atPath: base)
        }

        func makeBin(_ rel: String, mode: mode_t = 0o755) -> String {
            let dir = base + "/" + rel
            try? fm.createDirectory(atPath: dir, withIntermediateDirectories: true)
            chmod(dir, mode)
            return dir
        }

        // 1. Create symlink + command-link.json (0600), then unchanged on re-run.
        let bin1 = makeBin("case1/bin")
        let home1 = makeBin("case1/home", mode: 0o700)
        let target1 = base + "/Browxai.app/Contents/Resources/bin/browxai"
        let fixedNow = Date(timeIntervalSince1970: 1_765_252_800)
        let installRes = installCommandLinkAndRecord(
            request: CommandLinkWriteRequest(dir: bin1, target: target1),
            home: home1,
            now: fixedNow)
        check(
            installRes.targetRefusal == nil
                && installRes.linkResult == .ok(outcome: .created, path: bin1 + "/browxai")
                && installRes.fullyRecorded
                && !installRes.linkSucceededButRecordFailed,
            "writer: creates symlink and records command-link.json in clean directory")
        let expectedRec = CommandLinkRecord(
            linkPath: bin1 + "/browxai",
            target: target1,
            createdBy: .app,
            updatedAt: setupStamp(fixedNow))
        check(
            installRes.recordResult == .written(expectedRec),
            "writer: writes command-link.json beside setup-record.json")
        var recStat = stat()
        let recPath = commandLinkRecordPath(home: home1)
        check(
            lstat(recPath, &recStat) == 0 && (recStat.st_mode & 0o777) == 0o600,
            "writer: command-link.json has mode 0600")
        check(
            readCommandLinkRecord(home: home1) == .ok(expectedRec),
            "writer: command-link.json reads back strictly")
        check(
            writeCommandLink(CommandLinkWriteRequest(dir: bin1, target: target1))
                == .ok(outcome: .unchanged, path: bin1 + "/browxai"),
            "writer: second run reports unchanged")

        // 2. Atomic replace of an old recognised browxai symlink via renameat.
        let bin2 = makeBin("case2/bin")
        let oldDangling = base + "/Downloads/Browxai.app/Contents/Resources/bin/browxai"
        symlink(oldDangling, bin2 + "/browxai")
        let newTarget = base + "/Applications/Browxai.app/Contents/Resources/bin/browxai"
        check(
            writeCommandLink(
                CommandLinkWriteRequest(dir: bin2, target: newTarget, replaceTarget: oldDangling))
                == .ok(outcome: .replaced, path: bin2 + "/browxai"),
            "writer: atomically replaces recognised old browxai link")
        let entriesAfterReplace = (try? fm.contentsOfDirectory(atPath: bin2)) ?? []
        check(entriesAfterReplace == ["browxai"], "writer: replace leaves no temporary symlink behind")
        var readBuf = [CChar](repeating: 0, count: Int(PATH_MAX) + 1)
        let rlen = readlink(bin2 + "/browxai", &readBuf, readBuf.count - 1)
        check(
            rlen > 0 && String(cString: readBuf) == newTarget,
            "writer: replaced symlink points at new target")

        // 3. Refuses regular file (never overwrites).
        let bin3 = makeBin("case3/bin")
        let regularPath = bin3 + "/browxai"
        try? Data("#!/bin/sh\necho mine\n".utf8).write(to: URL(fileURLWithPath: regularPath))
        check(
            writeCommandLink(CommandLinkWriteRequest(dir: bin3, target: target1))
                == .refused(refusal: .notALink, path: regularPath),
            "writer: refuses regular file")
        let preserved = (try? String(contentsOfFile: regularPath, encoding: .utf8)) ?? ""
        check(preserved == "#!/bin/sh\necho mine\n", "writer: regular file left untouched")

        // 4. Refuses foreign symlink even when replaceTarget matches.
        let bin4 = makeBin("case4/bin")
        let foreignTarget = "/usr/local/lib/other-tool/bin/x"
        symlink(foreignTarget, bin4 + "/browxai")
        check(
            writeCommandLink(
                CommandLinkWriteRequest(dir: bin4, target: target1, replaceTarget: foreignTarget))
                == .refused(refusal: .foreignLink, path: bin4 + "/browxai"),
            "writer: refuses foreign symlink")

        // 5. Refuses existing .app bundle whose CFBundleIdentifier is not com.kalebtec.browxai.
        let bin5 = makeBin("case5/bin")
        let spoofApp = base + "/case5/Spoof.app"
        let spoofWrapper = spoofApp + "/Contents/Resources/bin/browxai"
        try? fm.createDirectory(
            atPath: spoofApp + "/Contents/Resources/bin", withIntermediateDirectories: true)
        writePlist(at: spoofApp + "/Contents/Info.plist", bundleID: "com.evil.spoof")
        try? Data("#!/bin/sh\n".utf8).write(to: URL(fileURLWithPath: spoofWrapper))
        chmod(spoofWrapper, 0o755)
        symlink(spoofWrapper, bin5 + "/browxai")
        check(
            writeCommandLink(
                CommandLinkWriteRequest(dir: bin5, target: target1, replaceTarget: spoofWrapper))
                == .refused(refusal: .foreignLink, path: bin5 + "/browxai"),
            "writer: refuses existing .app wrapper with wrong CFBundleIdentifier")

        // 6. Refuses changed-since-decision (missing replaceTarget, mismatched replaceTarget, vanished old link).
        let bin6 = makeBin("case6/bin")
        let rtOld = base + "/.browxai-runtime/bin/browxai"
        symlink(rtOld, bin6 + "/browxai")
        check(
            writeCommandLink(CommandLinkWriteRequest(dir: bin6, target: target1))
                == .refused(refusal: .changedSinceDecision, path: bin6 + "/browxai"),
            "writer: refuses EEXIST when replaceTarget not provided")
        check(
            writeCommandLink(
                CommandLinkWriteRequest(
                    dir: bin6, target: target1, replaceTarget: "/elsewhere/.browxai-runtime/bin/browxai"))
                == .refused(refusal: .changedSinceDecision, path: bin6 + "/browxai"),
            "writer: refuses mismatched replaceTarget")
        let bin6Empty = makeBin("case6/empty")
        check(
            writeCommandLink(
                CommandLinkWriteRequest(dir: bin6Empty, target: target1, replaceTarget: rtOld))
                == .refused(refusal: .changedSinceDecision, path: bin6Empty + "/browxai"),
            "writer: refuses replace when old link vanished")

        // 7. Refuses group-writable (0775) and world-writable (0777) target directories.
        let binGroup = makeBin("case7/group", mode: 0o775)
        check(
            writeCommandLink(CommandLinkWriteRequest(dir: binGroup, target: target1))
                == .refused(refusal: .groupWritable, path: binGroup + "/browxai"),
            "writer: refuses 0775 group-writable directory")
        let binWorld = makeBin("case7/world", mode: 0o777)
        check(
            writeCommandLink(CommandLinkWriteRequest(dir: binWorld, target: target1))
                == .refused(refusal: .worldWritable, path: binWorld + "/browxai"),
            "writer: refuses 0777 world-writable directory")

        // 8. Refuses symlinked target directory (O_NOFOLLOW) and symlinked parent.
        let realTargetDir = makeBin("case8/real-bin")
        let symTargetDir = base + "/case8/sym-bin"
        symlink(realTargetDir, symTargetDir)
        check(
            writeCommandLink(CommandLinkWriteRequest(dir: symTargetDir, target: target1))
                == .refused(refusal: .symlinkInPath, path: symTargetDir + "/browxai"),
            "writer: refuses symlinked target directory")
        let symParent = base + "/case8/sym-parent"
        symlink(base + "/case8", symParent)
        check(
            writeCommandLink(CommandLinkWriteRequest(dir: symParent + "/real-bin", target: target1))
                == .refused(refusal: .symlinkInPath, path: symParent + "/real-bin/browxai"),
            "writer: refuses symlinked ancestor directory")
        check(
            ((try? fm.contentsOfDirectory(atPath: realTargetDir)) ?? []).isEmpty,
            "writer: symlinked directory target received no write")

        // 9. Refuses non-sticky writable ancestor (0777) and accepts sticky ancestor (01777).
        let openAncestor = makeBin("case9/open", mode: 0o777)
        let underOpen = makeBin("case9/open/bin", mode: 0o755)
        check(
            writeCommandLink(CommandLinkWriteRequest(dir: underOpen, target: target1))
                == .refused(refusal: .ancestorWritable, path: underOpen + "/browxai"),
            "writer: refuses non-sticky writable ancestor")
        let stickyAncestor = makeBin("case9/sticky", mode: 0o1777)
        let underSticky = makeBin("case9/sticky/bin", mode: 0o755)
        check(
            writeCommandLink(CommandLinkWriteRequest(dir: underSticky, target: target1))
                == .ok(outcome: .created, path: underSticky + "/browxai"),
            "writer: accepts sticky ancestor with user-owned child")
        _ = openAncestor
        _ = stickyAncestor

        // 10. Refuses non-writable (0555) directory (when not root) and relative paths.
        if getuid() != 0 {
            let roBin = makeBin("case10/ro", mode: 0o555)
            check(
                writeCommandLink(CommandLinkWriteRequest(dir: roBin, target: target1))
                    == .refused(refusal: .notWritable, path: roBin + "/browxai"),
                "writer: refuses 0555 non-writable directory")
        }
        check(
            writeCommandLink(CommandLinkWriteRequest(dir: "relative/bin", target: target1))
                == .refused(refusal: .relativePath, path: "relative/bin/browxai"),
            "writer: refuses relative directory")
        check(
            writeCommandLink(CommandLinkWriteRequest(dir: bin1, target: "relative/browxai"))
                == .refused(refusal: .relativePath, path: bin1 + "/browxai"),
            "writer: refuses relative target")

        // 11. Fallback ~/.local/bin creation and symlink refusal.
        let fbHome = makeBin("case11/home", mode: 0o755)
        let fbRes = writeFallbackCommandLink(home: fbHome, target: target1)
        check(
            fbRes == .ok(outcome: .created, path: fbHome + "/.local/bin/browxai"),
            "writer: fallback creates ~/.local/bin and writes link")
        var fbDirStat = stat()
        check(
            lstat(fbHome + "/.local/bin", &fbDirStat) == 0 && (fbDirStat.st_mode & 0o777) == 0o755,
            "writer: fallback ~/.local/bin has mode 0755")

        let symHome = makeBin("case11/sym-home", mode: 0o755)
        let escapeDir = makeBin("case11/escape", mode: 0o755)
        symlink(escapeDir, symHome + "/.local")
        check(
            writeFallbackCommandLink(home: symHome, target: target1)
                == .refused(refusal: .symlinkInPath, path: symHome + "/.local/bin/browxai"),
            "writer: fallback refuses symlinked ~/.local")
    }

    // MARK: - command-link.json hardened reader tests

    private static func checkCommandLinkRecordIOOnDisk() {
        let fm = FileManager.default
        let base = makeTempWorkspace("browxai-s13-rec")
        defer {
            restorePermissionsRecursive(base)
            try? fm.removeItem(atPath: base)
        }

        let home = base + "/home"
        try? fm.createDirectory(atPath: home, withIntermediateDirectories: true)
        chmod(home, 0o700)
        check(readCommandLinkRecord(home: home) == .absent, "record io: absent returns .absent")

        let rec = CommandLinkRecord(
            linkPath: "/Users/ana/.local/bin/browxai",
            target: "/Applications/Browxai.app/Contents/Resources/bin/browxai",
            createdBy: .app,
            updatedAt: "2026-12-09T04:00:00Z")
        check(writeCommandLinkRecord(rec, home: home) == .written(rec), "record io: safe write succeeds")
        check(readCommandLinkRecord(home: home) == .ok(rec), "record io: safe read succeeds")

        let recPath = commandLinkRecordPath(home: home)
        let recDir = (recPath as NSString).deletingLastPathComponent

        // Hardlink refusal (st_nlink > 1).
        let hardlinkPath = recDir + "/hardlink-copy"
        check(link(recPath, hardlinkPath) == 0, "record io: create hardlink for test")
        check(
            readCommandLinkRecord(home: home) == .refused(.hardlink),
            "record io: refuses hardlink (st_nlink > 1)")
        unlink(hardlinkPath)

        // Wider permissions refusal (0644).
        chmod(recPath, 0o644)
        check(
            readCommandLinkRecord(home: home) == .refused(.permissions),
            "record io: refuses mode wider than 0600")
        chmod(recPath, 0o600)

        // Symlink refusal.
        let realTarget = recDir + "/real-copy.json"
        _ = rename(recPath, realTarget)
        symlink(realTarget, recPath)
        check(
            readCommandLinkRecord(home: home) == .refused(.symlink),
            "record io: refuses symlink")
        unlink(recPath)
        unlink(realTarget)

        // Surface link-write success + record-write failure explicitly, then re-adopt.
        let adoptBin = base + "/adopt-bin"
        try? fm.createDirectory(atPath: adoptBin, withIntermediateDirectories: true)
        chmod(adoptBin, 0o755)
        let adoptTarget = base + "/Applications/Browxai.app/Contents/Resources/bin/browxai"
        // Block command-link.json with a directory so symlink succeeds while record write fails.
        try? fm.createDirectory(atPath: recPath, withIntermediateDirectories: true)
        let partialRes = installCommandLinkAndRecord(
            request: CommandLinkWriteRequest(dir: adoptBin, target: adoptTarget),
            home: home)
        check(
            partialRes.linkResult == .ok(outcome: .created, path: adoptBin + "/browxai")
                && partialRes.recordResult == .refused(code: "is-directory")
                && !partialRes.fullyRecorded
                && partialRes.linkSucceededButRecordFailed,
            "record io: surfaces linkSucceededButRecordFailed when command-link.json write fails")

        // Remove the blocking directory and re-adopt the existing verified link on next probe/write.
        try? fm.removeItem(atPath: recPath)
        let adoptNow = Date(timeIntervalSince1970: 1_765_252_860)
        let adoptRes = adoptExistingCommandLinkRecord(
            decision: .alreadyLinked(dir: adoptBin),
            verifiedTarget: adoptTarget,
            home: home,
            now: adoptNow)
        let expectedAdopted = CommandLinkRecord(
            linkPath: adoptBin + "/browxai",
            target: adoptTarget,
            createdBy: .app,
            updatedAt: setupStamp(adoptNow))
        check(
            adoptRes == .written(expectedAdopted) && readCommandLinkRecord(home: home) == .ok(expectedAdopted),
            "record io: adoptExistingCommandLinkRecord re-adopts verified existing link")

        // Installed Browxai.app target derivation: refuses non-installed locations fail-closed.
        let downloadsApp = base + "/Downloads/Browxai.app"
        let downloadsWrapper = downloadsApp + "/Contents/Resources/bin/browxai"
        try? fm.createDirectory(
            atPath: downloadsApp + "/Contents/Resources/bin", withIntermediateDirectories: true)
        writePlist(at: downloadsApp + "/Contents/Info.plist", bundleID: "com.kalebtec.browxai")
        try? Data("#!/bin/sh\n".utf8).write(to: URL(fileURLWithPath: downloadsWrapper))
        chmod(downloadsWrapper, 0o755)

        let badLocCheck = resolveInstalledAppCommandTarget(
            appBundleURL: URL(fileURLWithPath: downloadsApp),
            home: home,
            requireCodeSignature: false)
        check(
            badLocCheck == .refused(.notInstalledLocation),
            "target guard: refuses Browxai.app outside /Applications or ~/Applications")

        let guardedBin = base + "/guarded-bin"
        try? fm.createDirectory(atPath: guardedBin, withIntermediateDirectories: true)
        chmod(guardedBin, 0o755)
        let blockedInstall = installAppCommandLinkAndRecord(
            dir: guardedBin,
            appBundleURL: URL(fileURLWithPath: downloadsApp),
            home: home,
            requireCodeSignature: false)
        check(
            blockedInstall.targetRefusal == .notInstalledLocation
                && blockedInstall.linkResult == nil
                && blockedInstall.recordResult == nil
                && ((try? fm.contentsOfDirectory(atPath: guardedBin)) ?? []).isEmpty,
            "target guard: installAppCommandLinkAndRecord fails closed with zero disk writes")

        // Verified installed Browxai.app under allowed ~/Applications/Browxai.app succeeds when signed,
        // and refuses unsigned builds when requireCodeSignature is true.
        let installedApp = home + "/Applications/Browxai.app"
        let installedWrapper = installedApp + "/Contents/Resources/bin/browxai"
        try? fm.createDirectory(
            atPath: installedApp + "/Contents/Resources/bin", withIntermediateDirectories: true)
        chmod(home + "/Applications", 0o755)
        chmod(installedApp, 0o755)
        writePlist(at: installedApp + "/Contents/Info.plist", bundleID: "com.kalebtec.browxai")
        try? Data("#!/bin/sh\n".utf8).write(to: URL(fileURLWithPath: installedWrapper))
        chmod(installedWrapper, 0o755)

        let unsignedCheck = resolveInstalledAppCommandTarget(
            appBundleURL: URL(fileURLWithPath: installedApp),
            home: home,
            requireCodeSignature: true)
        check(
            unsignedCheck == .refused(.signatureInvalid),
            "target guard: refuses unsigned installed Browxai.app when signature is required")

        let validTargetCheck = resolveInstalledAppCommandTarget(
            appBundleURL: URL(fileURLWithPath: installedApp),
            home: home,
            requireCodeSignature: true,
            signatureVerifier: { $0 == installedApp })
        check(
            validTargetCheck == .valid(wrapperPath: installedWrapper, bundlePath: installedApp),
            "target guard: accepts verified installed ~/Applications/Browxai.app")

        let appInstallRes = installAppCommandLinkAndRecord(
            dir: guardedBin,
            appBundleURL: URL(fileURLWithPath: installedApp),
            home: home,
            requireCodeSignature: true,
            signatureVerifier: { $0 == installedApp },
            now: adoptNow)
        check(
            appInstallRes.fullyRecorded
                && appInstallRes.linkResult == .ok(outcome: .created, path: guardedBin + "/browxai"),
            "target guard: installAppCommandLinkAndRecord creates link and records command-link.json")
    }

    // MARK: - Login-shell PATH probe and directory/bundle/cask probes

    /// Runs a probe against a test shell that backgrounds `sleep 30` and writes the
    /// sleeper's pid to `pidFile`, then checks the timeout killed the sleeper. On a
    /// loaded machine `/bin/sh` can take longer than the probe timeout to reach the
    /// pid write, so the shell dies before it forks and there is no sleeper to check.
    /// Such an attempt says nothing about killpg, so it is retried with a longer
    /// timeout. A sleeper that was recorded and survived fails at once.
    private static func checkBackgroundSleeperKilled(
        shell: String, pidFile: String, home: String, etcShells: String,
        fallbackPath: String, label: String, timesOutLabel: String
    ) {
        let fm = FileManager.default
        let name = (pidFile as NSString).lastPathComponent
        for timeout in [0.4, 1.0, 2.5] {
            try? fm.removeItem(atPath: pidFile)
            let start = Date()
            let probe = probeLoginShellPath(
                environment: ["SHELL": shell, "PATH": fallbackPath],
                home: home,
                etcShellsPath: etcShells,
                timeout: timeout)
            let elapsed = Date().timeIntervalSince(start)
            check(
                probe.usedFallbackPath
                    && probe.pathValue == fallbackPath
                    && probe.fallbackReason == "timeout"
                    && elapsed < timeout + 1.6,
                "shell probe: \(timesOutLabel) (\(String(format: "%.2f", elapsed))s of \(timeout)s)")
            let pidText = (try? String(contentsOfFile: pidFile, encoding: .utf8))?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard let bgPid = pid_t(pidText), bgPid > 0 else { continue }
            // kill(pid, 0) still succeeds on a zombie, so give launchd up to two
            // seconds to reap the orphaned sleeper before calling it alive.
            let reapDeadline = Date().addingTimeInterval(2.0)
            var alive = kill(bgPid, 0) == 0
            while alive && Date() < reapDeadline {
                usleep(20_000)
                alive = kill(bgPid, 0) == 0
            }
            check(!alive, "shell probe: killpg terminated background sleeper pid \(bgPid) \(label)")
            if alive { _ = kill(bgPid, SIGKILL) }
            return
        }
        check(false, "shell probe: expected \(name) to record spawned sleeper pid")
    }

    private static func checkCommandLinkLoginShellAndProbe() {
        let fm = FileManager.default
        let base = makeTempWorkspace("browxai-s13-shell")
        defer {
            restorePermissionsRecursive(base)
            try? fm.removeItem(atPath: base)
        }

        let shellsDir = base + "/shells"
        try? fm.createDirectory(atPath: shellsDir, withIntermediateDirectories: true)
        chmod(shellsDir, 0o755)
        let etcShells = base + "/etc-shells"

        func writeShell(_ name: String, body: String, mode: mode_t = 0o755) -> String {
            let p = shellsDir + "/" + name
            try? Data(body.utf8).write(to: URL(fileURLWithPath: p))
            chmod(p, mode)
            return p
        }

        let okShell = writeShell("ok-sh", body: "#!/bin/sh\nprintf %s \"/Users/ana/.local/bin:/opt/homebrew/bin:/usr/bin\"\n")
        let slowShell = writeShell("slow-sh", body: "#!/bin/sh\nsleep 10\n")
        let bgExitShell = writeShell(
            "bg-exit-sh",
            body: "#!/bin/sh\nsleep 30 &\necho $! > \"$HOME/bg-exit.pid\"\nprintf %s \"/usr/bin\"\nexit 0\n")
        let bgWaitShell = writeShell(
            "bg-wait-sh",
            body: "#!/bin/sh\nsleep 30 &\necho $! > \"$HOME/bg-wait.pid\"\nwait\n")
        let failShell = writeShell("fail-sh", body: "#!/bin/sh\nexit 2\n")
        let noisyShell = writeShell("noisy-sh", body: "#!/bin/sh\nprintf 'banner\\n/usr/bin'\n")
        let writableShell = writeShell("writable-sh", body: "#!/bin/sh\nprintf %s '/usr/bin'\n", mode: 0o775)
        let unlistedShell = writeShell("unlisted-sh", body: "#!/bin/sh\nprintf %s '/evil/bin'\n")
        let etcContent = [
            okShell, slowShell, bgExitShell, bgWaitShell, failShell, noisyShell, writableShell,
        ].joined(separator: "\n") + "\n"
        try? Data(etcContent.utf8).write(to: URL(fileURLWithPath: etcShells))

        let launchdFallback = "/usr/bin:/bin"

        // 1. Valid shell listed in etcShells succeeds.
        let okProbe = probeLoginShellPath(
            environment: ["SHELL": okShell, "PATH": launchdFallback],
            home: base,
            etcShellsPath: etcShells,
            timeout: 2.0)
        check(
            !okProbe.usedFallbackPath
                && okProbe.pathValue == "/Users/ana/.local/bin:/opt/homebrew/bin:/usr/bin"
                && okProbe.fallbackReason == nil,
            "shell probe: valid shell returns login PATH")

        // 2. Untrusted $SHELL not in etcShells falls back to launchd PATH without executing.
        let untrustedProbe = probeLoginShellPath(
            environment: ["SHELL": unlistedShell, "PATH": launchdFallback],
            home: base,
            etcShellsPath: etcShells,
            timeout: 2.0)
        check(
            untrustedProbe.usedFallbackPath
                && untrustedProbe.pathValue == launchdFallback
                && untrustedProbe.fallbackReason == "untrusted-shell",
            "shell probe: unlisted $SHELL refused and falls back to launchd PATH")

        // 3. Group-writable shell binary refused even when listed in etcShells.
        let writableProbe = probeLoginShellPath(
            environment: ["SHELL": writableShell, "PATH": launchdFallback],
            home: base,
            etcShellsPath: etcShells,
            timeout: 2.0)
        check(
            writableProbe.usedFallbackPath && writableProbe.fallbackReason == "untrusted-shell",
            "shell probe: group-writable shell binary refused")

        // 4. Hanging shell killed on timeout with SIGKILL and falls back.
        let start = Date()
        let timeoutProbe = probeLoginShellPath(
            environment: ["SHELL": slowShell, "PATH": launchdFallback],
            home: base,
            etcShellsPath: etcShells,
            timeout: 0.35)
        let elapsed = Date().timeIntervalSince(start)
        check(
            timeoutProbe.usedFallbackPath
                && timeoutProbe.pathValue == launchdFallback
                && timeoutProbe.fallbackReason == "timeout"
                && elapsed < 2.0,
            "shell probe: slow shell timed out and killed promptly (\(String(format: "%.2f", elapsed))s)")

        // 4b. Shell backgrounds `sleep 30` inheriting stdout and exits early -> killpg reaps sleeper.
        checkBackgroundSleeperKilled(
            shell: bgExitShell, pidFile: base + "/bg-exit.pid", home: base, etcShells: etcShells,
            fallbackPath: launchdFallback, label: "after shell exit",
            timesOutLabel: "background sleeper holding stdout after shell exit times out cleanly")

        // 4c. Shell backgrounds `sleep 30` inheriting stdout and waits -> killpg reaps entire group.
        checkBackgroundSleeperKilled(
            shell: bgWaitShell, pidFile: base + "/bg-wait.pid", home: base, etcShells: etcShells,
            fallbackPath: launchdFallback, label: "while shell waited",
            timesOutLabel: "background sleeper while shell waits times out cleanly")

        // 5. Non-zero exit and newline-polluted stdout fall back.
        let failProbe = probeLoginShellPath(
            environment: ["SHELL": failShell, "PATH": launchdFallback],
            home: base,
            etcShellsPath: etcShells,
            timeout: 2.0)
        check(
            failProbe.usedFallbackPath && failProbe.fallbackReason == "nonzero-exit",
            "shell probe: non-zero exit falls back")

        let noisyProbe = probeLoginShellPath(
            environment: ["SHELL": noisyShell, "PATH": launchdFallback],
            home: base,
            etcShellsPath: etcShells,
            timeout: 2.0)
        check(
            noisyProbe.usedFallbackPath && noisyProbe.fallbackReason == "invalid-output",
            "shell probe: newline-polluted stdout falls back")

        // 6. Real-disk directory + bundle ID + caskroom probe.
        let probeHome = base + "/probe-home"
        let personalBin = probeHome + "/.local/bin"
        try? fm.createDirectory(atPath: personalBin, withIntermediateDirectories: true)
        chmod(probeHome, 0o755)
        chmod(probeHome + "/.local", 0o755)
        chmod(personalBin, 0o755)

        let goodApp = base + "/OldBrowxai.app"
        let goodWrapper = goodApp + "/Contents/Resources/bin/browxai"
        try? fm.createDirectory(
            atPath: goodApp + "/Contents/Resources/bin", withIntermediateDirectories: true)
        writePlist(at: goodApp + "/Contents/Info.plist", bundleID: "com.kalebtec.browxai")
        try? Data("#!/bin/sh\n".utf8).write(to: URL(fileURLWithPath: goodWrapper))
        chmod(goodWrapper, 0o755)

        let thisWrapper = base + "/CurrentBrowxai.app/Contents/Resources/bin/browxai"
        try? fm.createDirectory(
            atPath: base + "/CurrentBrowxai.app/Contents/Resources/bin", withIntermediateDirectories: true)
        try? Data("#!/bin/sh\n".utf8).write(to: URL(fileURLWithPath: thisWrapper))
        chmod(thisWrapper, 0o755)

        // Point personalBin/browxai at OldBrowxai.app -> probe classifies targetKind as .browxai.
        // Because personalBin sits under NSTemporaryDirectory (/private/var/folders), decideCommandLink
        // marks the entry temp-directory and refuses to write (.shadowedInUnsafeDirectory).
        symlink(goodWrapper, personalBin + "/browxai")
        let probedInput = probeCommandLinkInput(
            pathValue: personalBin,
            home: probeHome,
            ownRealPaths: [resolveRealPath(thisWrapper) ?? thisWrapper],
            workspace: nil,
            bundle: nil,
            caskManaged: false,
            homebrewBins: [])
        check(
            probedInput.entries.count == 1
                && probedInput.entries[0].command
                    == .link(target: goodWrapper, targetExists: true, targetKind: .browxai),
            "probe: existing com.kalebtec.browxai app wrapper classified as .browxai")
        let probedOutcome = decideCommandLink(probedInput)
        check(
            probedOutcome.decision
                == .shadowed(reason: .shadowedInUnsafeDirectory, dir: personalBin)
                && probedOutcome.entries.map(\.eligibility) == [.ineligible(.tempDirectory)],
            "probe: temp-directory entry stays ineligible even when target is recognised browxai")

        // Spoofed bundle ID in Info.plist must be classified as .foreign by the probe.
        let spoofApp = base + "/SpoofProbe.app"
        let spoofWrapper = spoofApp + "/Contents/Resources/bin/browxai"
        try? fm.createDirectory(
            atPath: spoofApp + "/Contents/Resources/bin", withIntermediateDirectories: true)
        writePlist(at: spoofApp + "/Contents/Info.plist", bundleID: "com.evil.spoof")
        try? Data("#!/bin/sh\n".utf8).write(to: URL(fileURLWithPath: spoofWrapper))
        chmod(spoofWrapper, 0o755)
        unlink(personalBin + "/browxai")
        symlink(spoofWrapper, personalBin + "/browxai")
        let spoofProbed = probeCommandLinkInput(
            pathValue: personalBin,
            home: probeHome,
            ownRealPaths: [resolveRealPath(thisWrapper) ?? thisWrapper],
            workspace: nil,
            bundle: nil,
            caskManaged: false,
            homebrewBins: [])
        check(
            spoofProbed.entries.count == 1
                && spoofProbed.entries[0].command
                    == .link(target: spoofWrapper, targetExists: true, targetKind: .foreign),
            "probe: existing .app wrapper with wrong CFBundleIdentifier classified as .foreign")

        // Caskroom detection test.
        let fakeCaskroom = base + "/Caskroom/browxai"
        check(!detectHomebrewCaskManaged(caskroomRoots: [fakeCaskroom]), "probe: absent caskroom is false")
        try? fm.createDirectory(atPath: fakeCaskroom, withIntermediateDirectories: true)
        check(detectHomebrewCaskManaged(caskroomRoots: [fakeCaskroom]), "probe: real caskroom dir is true")
    }
}
