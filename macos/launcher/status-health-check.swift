// Local self-check for the Health pane pure model (status-health-model.swift), part
// of status-model-check.swift. Not compiled into Browxai.app and not run in CI.
//
// Runs every golden case in test/fixtures/doctor/facts-to-findings.json through
// Swift `doctorFindingsFrom(facts:surface:)` so Swift and TypeScript detectors stay
// 100% aligned, then checks HealthModel mapping from StatusSnapshot + FirstRunState,
// Overview summary states, and Copy report redaction invariants.

import Foundation

extension StatusModelCheck {
    private static func strictJSONBool(_ value: Any?) -> Bool? {
        guard let num = value as? NSNumber, CFGetTypeID(num) == CFBooleanGetTypeID() else {
            return nil
        }
        return num.boolValue
    }

    private static func strictJSONInt(_ value: Any?) -> Int? {
        guard let num = value as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() else {
            return nil
        }
        return num.intValue
    }

    private static func parseGoldenDoctorFacts(
        _ dict: [String: Any], caseName: String
    ) -> DoctorFacts? {
        guard let platformRaw = dict["platform"] as? String,
            let platform = DoctorFindingPlatform(rawValue: platformRaw)
        else {
            check(false, "health goldens: \(caseName) invalid platform")
            return nil
        }

        let knownKeys: Set<String> = [
            "platform",
            "install.kind",
            "node.major",
            "install.cliBuilt",
            "app.installed",
            "app.signatureValid",
            "app.inApplications",
            "command.onPath",
            "command.shadowed",
            "service.registered",
            "service.needsApproval",
            "service.running",
            "service.answering",
            "capabilities.effective",
            "helper.running",
            "permission.accessibility",
            "permission.screenRecording",
            "approvals.channel",
            "approvals.tokenValid",
            "ownerAuth.available",
            "clients.connected",
            "clients.stale",
            "clients.ownServer",
            "consent.recordedVersion",
            "consent.currentVersion",
            "settings.failedClosed",
            "settings.savedListNarrows",
            "browser.available",
            "workspace.writable",
            "desktop.appsListed",
            "desktop.atspiReachable",
            "credentials.providerFound",
            "windows.longPathsEnabled",
            "windows.workspacePathLong",
            "windows.powershellBlocksScripts",
            "windows.pathShimOnPath",
            "windows.interactiveSession",
            "windows.onedriveWorkspace",
            "windows.defenderQuarantineHint",
        ]
        for key in dict.keys {
            check(knownKeys.contains(key), "health goldens: \(caseName) unknown fact key \(key)")
        }

        var f = DoctorFacts(platform: platform)
        if let raw = dict["install.kind"] as? String {
            f.installKind = DoctorInstallKind(rawValue: raw)
            check(f.installKind != nil, "health goldens: \(caseName) install.kind \(raw)")
        }
        if let raw = dict["node.major"] {
            f.nodeMajor = strictJSONInt(raw)
            check(f.nodeMajor != nil, "health goldens: \(caseName) node.major")
        }
        if let raw = dict["install.cliBuilt"] {
            f.installCliBuilt = strictJSONBool(raw)
            check(f.installCliBuilt != nil, "health goldens: \(caseName) install.cliBuilt")
        }
        if let raw = dict["app.installed"] {
            f.appInstalled = strictJSONBool(raw)
            check(f.appInstalled != nil, "health goldens: \(caseName) app.installed")
        }
        if let raw = dict["app.signatureValid"] {
            f.appSignatureValid = strictJSONBool(raw)
            check(f.appSignatureValid != nil, "health goldens: \(caseName) app.signatureValid")
        }
        if let raw = dict["app.inApplications"] {
            f.appInApplications = strictJSONBool(raw)
            check(f.appInApplications != nil, "health goldens: \(caseName) app.inApplications")
        }
        if let raw = dict["command.onPath"] {
            f.commandOnPath = strictJSONBool(raw)
            check(f.commandOnPath != nil, "health goldens: \(caseName) command.onPath")
        }
        if let raw = dict["command.shadowed"] {
            f.commandShadowed = strictJSONBool(raw)
            check(f.commandShadowed != nil, "health goldens: \(caseName) command.shadowed")
        }
        if let raw = dict["service.registered"] {
            f.serviceRegistered = strictJSONBool(raw)
            check(f.serviceRegistered != nil, "health goldens: \(caseName) service.registered")
        }
        if let raw = dict["service.needsApproval"] {
            f.serviceNeedsApproval = strictJSONBool(raw)
            check(f.serviceNeedsApproval != nil, "health goldens: \(caseName) service.needsApproval")
        }
        if let raw = dict["service.running"] {
            f.serviceRunning = strictJSONBool(raw)
            check(f.serviceRunning != nil, "health goldens: \(caseName) service.running")
        }
        if let raw = dict["service.answering"] {
            f.serviceAnswering = strictJSONBool(raw)
            check(f.serviceAnswering != nil, "health goldens: \(caseName) service.answering")
        }
        if let raw = dict["capabilities.effective"] {
            f.capabilitiesEffective = raw as? [String]
            check(f.capabilitiesEffective != nil, "health goldens: \(caseName) capabilities.effective")
        }
        if let raw = dict["helper.running"] {
            f.helperRunning = strictJSONBool(raw)
            check(f.helperRunning != nil, "health goldens: \(caseName) helper.running")
        }
        if let raw = dict["permission.accessibility"] {
            f.permissionAccessibility = strictJSONBool(raw)
            check(f.permissionAccessibility != nil, "health goldens: \(caseName) permission.accessibility")
        }
        if let raw = dict["permission.screenRecording"] as? String {
            f.permissionScreenRecording = DoctorScreenRecordingFact(rawValue: raw)
            check(
                f.permissionScreenRecording != nil,
                "health goldens: \(caseName) permission.screenRecording \(raw)")
        }
        if let raw = dict["approvals.channel"] as? String {
            f.approvalsChannel = DoctorApprovalsChannelFact(rawValue: raw)
            check(f.approvalsChannel != nil, "health goldens: \(caseName) approvals.channel \(raw)")
        }
        if let raw = dict["approvals.tokenValid"] {
            f.approvalsTokenValid = strictJSONBool(raw)
            check(f.approvalsTokenValid != nil, "health goldens: \(caseName) approvals.tokenValid")
        }
        if let raw = dict["ownerAuth.available"] {
            f.ownerAuthAvailable = strictJSONBool(raw)
            check(f.ownerAuthAvailable != nil, "health goldens: \(caseName) ownerAuth.available")
        }
        if let raw = dict["clients.connected"] {
            f.clientsConnected = raw as? [String]
            check(f.clientsConnected != nil, "health goldens: \(caseName) clients.connected")
        }
        if let raw = dict["clients.stale"] {
            f.clientsStale = raw as? [String]
            check(f.clientsStale != nil, "health goldens: \(caseName) clients.stale")
        }
        if let raw = dict["clients.ownServer"] {
            f.clientsOwnServer = raw as? [String]
            check(f.clientsOwnServer != nil, "health goldens: \(caseName) clients.ownServer")
        }
        if let raw = dict["consent.recordedVersion"] {
            if raw is NSNull {
                f.consentRecordedVersion = nil
            } else {
                f.consentRecordedVersion = strictJSONInt(raw)
                check(f.consentRecordedVersion != nil, "health goldens: \(caseName) consent.recordedVersion")
            }
        }
        if let raw = dict["consent.currentVersion"] {
            f.consentCurrentVersion = strictJSONInt(raw)
            check(f.consentCurrentVersion != nil, "health goldens: \(caseName) consent.currentVersion")
        }
        if let raw = dict["settings.failedClosed"] {
            f.settingsFailedClosed = strictJSONBool(raw)
            check(f.settingsFailedClosed != nil, "health goldens: \(caseName) settings.failedClosed")
        }
        if let raw = dict["settings.savedListNarrows"] {
            f.settingsSavedListNarrows = strictJSONBool(raw)
            check(
                f.settingsSavedListNarrows != nil,
                "health goldens: \(caseName) settings.savedListNarrows")
        }
        if let raw = dict["browser.available"] {
            f.browserAvailable = strictJSONBool(raw)
            check(f.browserAvailable != nil, "health goldens: \(caseName) browser.available")
        }
        if let raw = dict["workspace.writable"] {
            f.workspaceWritable = strictJSONBool(raw)
            check(f.workspaceWritable != nil, "health goldens: \(caseName) workspace.writable")
        }
        if let raw = dict["desktop.appsListed"] {
            f.desktopAppsListed = strictJSONInt(raw)
            check(f.desktopAppsListed != nil, "health goldens: \(caseName) desktop.appsListed")
        }
        if let raw = dict["desktop.atspiReachable"] {
            f.desktopAtspiReachable = strictJSONBool(raw)
            check(f.desktopAtspiReachable != nil, "health goldens: \(caseName) desktop.atspiReachable")
        }
        if let raw = dict["credentials.providerFound"] {
            f.credentialsProviderFound = strictJSONBool(raw)
            check(
                f.credentialsProviderFound != nil,
                "health goldens: \(caseName) credentials.providerFound")
        }
        if let raw = dict["windows.longPathsEnabled"] {
            f.windowsLongPathsEnabled = strictJSONBool(raw)
            check(f.windowsLongPathsEnabled != nil, "health goldens: \(caseName) windows.longPathsEnabled")
        }
        if let raw = dict["windows.workspacePathLong"] {
            f.windowsWorkspacePathLong = strictJSONBool(raw)
            check(f.windowsWorkspacePathLong != nil, "health goldens: \(caseName) windows.workspacePathLong")
        }
        if let raw = dict["windows.powershellBlocksScripts"] {
            f.windowsPowershellBlocksScripts = strictJSONBool(raw)
            check(f.windowsPowershellBlocksScripts != nil, "health goldens: \(caseName) windows.powershellBlocksScripts")
        }
        if let raw = dict["windows.pathShimOnPath"] {
            f.windowsPathShimOnPath = strictJSONBool(raw)
            check(f.windowsPathShimOnPath != nil, "health goldens: \(caseName) windows.pathShimOnPath")
        }
        if let raw = dict["windows.interactiveSession"] {
            f.windowsInteractiveSession = strictJSONBool(raw)
            check(f.windowsInteractiveSession != nil, "health goldens: \(caseName) windows.interactiveSession")
        }
        if let raw = dict["windows.onedriveWorkspace"] {
            f.windowsOnedriveWorkspace = strictJSONBool(raw)
            check(f.windowsOnedriveWorkspace != nil, "health goldens: \(caseName) windows.onedriveWorkspace")
        }
        if let raw = dict["windows.defenderQuarantineHint"] {
            f.windowsDefenderQuarantineHint = strictJSONBool(raw)
            check(f.windowsDefenderQuarantineHint != nil, "health goldens: \(caseName) windows.defenderQuarantineHint")
        }
        return f
    }

    static func checkHealthModel() {
        checkHealthDetectorsAgainstGoldens()
        checkHealthCopyAndActions()
        checkHealthMappingAndOverview()
        checkHealthCopyReportRedaction()
    }

    static func checkHealthDetectorsAgainstGoldens() {
        // Every registry detector is implemented, and no extra dead detector exists.
        let registryDetectors = Set(doctorFindingSpecs.map(\.detect))
        check(
            registryDetectors == doctorDetectorIDs,
            "health detectors: Swift implements the exact 36 registry detectors")
        check(
            !evaluateDoctorDetector("nonexistent-detector", facts: DoctorFacts()),
            "health detectors: unknown detector returns false")

        let golden = doctorJSON("test/fixtures/doctor/facts-to-findings.json")
        check(golden["version"] as? Int == 1, "health goldens: fixture version is 1")
        let cases = golden["cases"] as? [[String: Any]] ?? []
        check(cases.count >= 25, "health goldens: expected at least 25 golden cases, got \(cases.count)")

        var raisedCodes = Set<String>()
        for c in cases {
            let name = c["name"] as? String ?? "?"
            guard let surfaceRaw = c["surface"] as? String,
                let surface = DoctorFindingSurface(rawValue: surfaceRaw),
                let factsDict = c["facts"] as? [String: Any],
                let expected = c["expected"] as? [String],
                let facts = parseGoldenDoctorFacts(factsDict, caseName: name)
            else {
                check(false, "health goldens: malformed case \(name)")
                continue
            }

            let gotSpecs = doctorFindingsFrom(facts: facts, surface: surface)
            let gotCodes = gotSpecs.map(\.code)
            check(
                gotCodes == expected,
                "health goldens: \(name) (\(surfaceRaw)): expected \(expected), got \(gotCodes)")
            // Purity check: evaluating again yields the exact same specs.
            check(
                doctorFindingsFrom(facts: facts, surface: surface) == gotSpecs,
                "health goldens: \(name) is deterministic")

            for code in gotCodes { raisedCodes.insert(code) }
        }

        let allCodes = Set(doctorFindingSpecs.map(\.code))
        check(
            raisedCodes == allCodes,
            "health goldens: Swift detectors raised all 36 registry codes across the shared fixture")
    }

    static func checkHealthCopyAndActions() {
        let emDash = "\u{2014}"
        let enDash = "\u{2013}"
        for spec in doctorFindingSpecs {
            let copy = healthFindingCopy(for: spec.code)
            check(!copy.title.isEmpty && copy.title != "Browxai needs attention", "health copy: \(spec.code) has dedicated title")
            check(!copy.body.isEmpty, "health copy: \(spec.code) has body")
            for text in [copy.title, copy.body] {
                check(!text.contains(emDash) && !text.contains(enDash), "health copy: \(spec.code) has no em/en dashes")
                check(!text.contains("/Users") && !text.contains("~/") && !text.contains(".app/Contents"), "health copy: \(spec.code) has no paths")
                check(!text.contains("BROWX_"), "health copy: \(spec.code) has no env var names")
            }
        }
        for action in DoctorAppFixAction.allCases {
            let title = healthAppFixTitle(action)
            check(!title.isEmpty, "health fix title: \(action.rawValue) is non-empty")
            check(!title.contains(emDash) && !title.contains(enDash), "health fix title: \(action.rawValue) has no em/en dashes")
        }
    }

    static func checkHealthMappingAndOverview() {
        let at = "2026-12-06T10:00:00Z"
        let consentRecord = SetupRecord(
            consent: SetupConsent(defaultsVersion: 1, desktopApps: false, stamp: SetupStamp(by: .app, at: at)))
        var completedRecord = consentRecord
        completedRecord.completedOnce = SetupStamp(by: .app, at: at)

        func snap(
            daemon: DaemonState = .running(pid: 42),
            loginItem: LoginItemState = .enabled,
            helper: HelperProbeState = .reachable(
                HelperHelloSummary(helperVersion: "1.0.0", accessibility: true, screenRecording: true, stopped: false)),
            appVersion: String = "0.30.0",
            teamID: String? = "TEAM123456",
            socketPath: String = "/Users/alice/Library/Application Support/Browxai/run/browxai.sock"
        ) -> StatusSnapshot {
            StatusSnapshot(
                daemon: daemon, loginItem: loginItem, helper: helper,
                appVersion: appVersion, nodeVersion: "22.14.0", teamID: teamID,
                daemonSocketPath: socketPath)
        }

        // 1. Fresh install: zero scary errors, Overview says "Finish setting up".
        let freshFacts = FirstRunFacts(
            snapshot: snap(daemon: .stopped, loginItem: .notRegistered, helper: .notRunning),
            connectedClients: [],
            commandOnPath: false
        )
        let freshState = buildFirstRunState(facts: freshFacts, record: nil)
        let freshHealth = buildHealthModel(
            firstRunFacts: freshFacts, firstRunState: freshState, record: nil,
            macOSVersion: "15.2", architecture: "arm64")
        check(freshHealth.phase == .firstRun, "health fresh: phase is firstRun")
        check(
            freshHealth.specs.map(\.code) == [
                "command.not-on-path",
                "service.not-registered",
                "client.none-connected",
                "consent.pending",
            ],
            "health fresh: matches expected fresh-install codes, got \(freshHealth.specs.map(\.code))")
        check(
            freshHealth.findings.allSatisfy { $0.displayState == .setupStep },
            "health fresh: all step-mapped findings soften to setupStep")
        check(
            freshHealth.findings.map(\.appFix) == [
                .installCommandLineTool, .serviceTurnOn, .connectClient, .reviewConsent,
            ],
            "health fresh: every finding carries one clear appFix")
        check(freshHealth.problemCount == 0, "health fresh: zero counted problems")
        check(
            freshHealth.overviewSummary == OverviewHealthSummary(
                text: "Finish setting up", tone: .neutral, problemCount: 0, target: .setup),
            "health fresh: Overview says Finish setting up neutrally")

        // 2. Fresh install WITH a real non-step failure: not hidden by first-run softening.
        var freshBroken = freshFacts
        freshBroken.approvals = .off(.failed(code: "socket"))
        let freshBrokenExtra = HealthExtraFacts(appSignatureValid: false)
        let freshBrokenState = buildFirstRunState(facts: freshBroken, record: nil)
        let freshBrokenHealth = buildHealthModel(
            firstRunFacts: freshBroken, firstRunState: freshBrokenState, record: nil,
            extra: freshBrokenExtra, macOSVersion: "15.2", architecture: "arm64")
        check(
            freshBrokenHealth.findings.prefix(2).map(\.code) == [
                "install.app-signature-invalid", "approvals.channel-failed",
            ],
            "health fresh broken: real non-step failures sort worst-first above setup steps")
        check(
            freshBrokenHealth.findings[0].displayState == .blocking
                && freshBrokenHealth.findings[1].displayState == .attention,
            "health fresh broken: real failures keep blocking/attention severity")
        check(freshBrokenHealth.problemCount == 2, "health fresh broken: counts only real failures")
        check(
            freshBrokenHealth.overviewSummary == OverviewHealthSummary(
                text: "2 things need attention", tone: .attention, problemCount: 2, target: .health),
            "health fresh broken: Overview surfaces real failures")

        // 3. Healthy after setup: all clear.
        var healthyFacts = FirstRunFacts(
            snapshot: snap(),
            serviceAnswering: true,
            desktopAppsEnabled: false,
            connectedClients: ["claude-desktop"],
            commandOnPath: true
        )
        healthyFacts.approvals = .ready
        let healthyState = buildFirstRunState(facts: healthyFacts, record: completedRecord)
        let healthyModel = buildHealthModel(
            firstRunFacts: healthyFacts, firstRunState: healthyState, record: completedRecord,
            macOSVersion: "15.2", architecture: "arm64")
        check(healthyModel.specs.isEmpty && healthyModel.findings.isEmpty, "health setUp healthy: no findings")
        check(healthyModel.problemCount == 0, "health setUp healthy: zero problems")
        check(
            healthyModel.overviewSummary == OverviewHealthSummary(
                text: "All good", tone: .healthy, problemCount: 0, target: .health),
            "health setUp healthy: Overview says All good")
        // Passing only FirstRunState (record omitted) still respects completed consent.
        let healthyFromStateOnly = buildHealthModel(
            firstRunFacts: healthyFacts, firstRunState: healthyState, record: nil,
            macOSVersion: "15.2", architecture: "arm64")
        check(
            healthyFromStateOnly.findings.isEmpty && healthyFromStateOnly.overviewSummary.text == "All good",
            "health setUp healthy: works when consent state comes from FirstRunState alone")

        // 4. After setup, 1 blocking finding.
        var oneProblemFacts = healthyFacts
        oneProblemFacts.snapshot = snap(daemon: .stopped, loginItem: .enabled)
        let oneState = buildFirstRunState(facts: oneProblemFacts, record: completedRecord)
        let oneModel = buildHealthModel(
            firstRunFacts: oneProblemFacts, firstRunState: oneState, record: completedRecord,
            macOSVersion: "15.2", architecture: "arm64",
            detailValues: ["launchState": "not running", "secret": "never-shown"])
        check(oneModel.findings.map(\.code) == ["service.not-running"], "health 1 finding: service.not-running")
        check(
            oneModel.findings.first?.appFix == .serviceStart
                && oneModel.findings.first?.fixButtonTitle == "Start"
                && oneModel.findings.first?.displayState == .blocking,
            "health 1 finding: Start fix and blocking state")
        check(
            oneModel.findings.first?.details == ["Code: service.not-running", "launchState: not running"],
            "health 1 finding: Details includes only code and declared detail keys")
        check(
            oneModel.overviewSummary == OverviewHealthSummary(
                text: "1 thing needs attention", tone: .attention, problemCount: 1, target: .health),
            "health 1 finding: Overview says 1 thing needs attention")

        // 5. After setup, N findings across severities (blocking + attention + info).
        var manyFacts = healthyFacts
        manyFacts.snapshot = snap(daemon: .stopped, loginItem: .enabled)
        manyFacts.commandOnPath = false
        manyFacts.connectedClients = []
        manyFacts.approvals = .off(.anotherInstance)
        let manyState = buildFirstRunState(facts: manyFacts, record: completedRecord)
        let manyModel = buildHealthModel(
            firstRunFacts: manyFacts, firstRunState: manyState, record: completedRecord,
            extra: HealthExtraFacts(workspaceWritable: false),
            macOSVersion: "15.2", architecture: "arm64")
        check(
            manyModel.findings.map(\.code) == [
                "service.not-running",
                "workspace.not-writable",
                "command.not-on-path",
                "approvals.another-copy",
                "client.none-connected",
            ],
            "health N findings: worst-first ordering, got \(manyModel.findings.map(\.code))")
        check(manyModel.problemCount == 4, "health N findings: info excluded from problemCount")
        check(
            manyModel.overviewSummary == OverviewHealthSummary(
                text: "4 things need attention", tone: .attention, problemCount: 4, target: .health),
            "health N findings: Overview reports 4 things need attention")

        // 6. Info-only finding after setup stays calm ("All good").
        var infoOnlyFacts = healthyFacts
        infoOnlyFacts.connectedClients = []
        let infoOnlyState = buildFirstRunState(facts: infoOnlyFacts, record: completedRecord)
        let infoOnlyModel = buildHealthModel(
            firstRunFacts: infoOnlyFacts, firstRunState: infoOnlyState, record: completedRecord,
            macOSVersion: "15.2", architecture: "arm64")
        check(
            infoOnlyModel.findings.map(\.code) == ["client.none-connected"]
                && infoOnlyModel.findings.first?.displayState == .info,
            "health info-only: client.none-connected at info")
        check(
            infoOnlyModel.overviewSummary == OverviewHealthSummary(
                text: "All good", tone: .healthy, problemCount: 0, target: .health),
            "health info-only: Overview stays All good when only info findings exist")

        // 7. Service login-item approval & silent service & desktop helper states.
        var approvalFacts = healthyFacts
        approvalFacts.snapshot = snap(daemon: .stopped, loginItem: .requiresApproval)
        let approvalModel = buildHealthModel(
            firstRunFacts: approvalFacts,
            firstRunState: buildFirstRunState(facts: approvalFacts, record: completedRecord),
            record: completedRecord)
        check(
            approvalModel.findings.map(\.code) == ["service.needs-approval"]
                && approvalModel.findings.first?.appFix == .openLoginItems,
            "health service: requiresApproval maps to service.needs-approval + openLoginItems")

        var silentFacts = healthyFacts
        silentFacts.serviceAnswering = false
        let silentModel = buildHealthModel(
            firstRunFacts: silentFacts,
            firstRunState: buildFirstRunState(facts: silentFacts, record: completedRecord),
            record: completedRecord)
        check(
            silentModel.findings.map(\.code) == ["service.not-answering"]
                && silentModel.findings.first?.appFix == .serviceRestart,
            "health service: running + not answering maps to service.not-answering + serviceRestart")

        var deskFacts = healthyFacts
        deskFacts.desktopAppsEnabled = true
        deskFacts.snapshot = snap(
            helper: .reachable(
                HelperHelloSummary(helperVersion: "1.0.0", accessibility: false, screenRecording: false, stopped: false)))
        let deskModel = buildHealthModel(
            firstRunFacts: deskFacts,
            firstRunState: buildFirstRunState(facts: deskFacts, record: completedRecord),
            record: completedRecord,
            extra: HealthExtraFacts(screenRecordingNeedsRelaunch: true, desktopAppsListed: 0))
        check(
            deskModel.findings.map(\.code) == [
                "permission.accessibility-missing",
                "permission.screen-recording-relaunch",
                "desktop.no-apps-listed",
            ],
            "health desktop: accessibility missing, screen recording relaunch, no apps listed")
        check(
            deskModel.findings.map(\.appFix) == [.requestAccessibility, .helperRestart, .openDesktopApps],
            "health desktop: expected fix actions")

        // Desktop apps off suppresses helper/permission findings.
        var deskOffFacts = deskFacts
        deskOffFacts.desktopAppsEnabled = false
        let deskOffModel = buildHealthModel(
            firstRunFacts: deskOffFacts,
            firstRunState: buildFirstRunState(facts: deskOffFacts, record: completedRecord),
            record: completedRecord,
            extra: HealthExtraFacts(desktopAppsListed: 0))
        check(deskOffModel.findings.isEmpty, "health desktop off: helper/permission/apps findings suppressed")
    }

    static func checkHealthCopyReportRedaction() {
        let at = "2026-12-06T10:00:00Z"
        var completedRecord = SetupRecord(
            consent: SetupConsent(defaultsVersion: 1, desktopApps: true, stamp: SetupStamp(by: .app, at: at)))
        completedRecord.completedOnce = SetupStamp(by: .app, at: at)

        let sensitiveSnapshot = StatusSnapshot(
            daemon: .stopped,
            loginItem: .enabled,
            helper: .notRunning,
            appVersion: "0.30.0",
            nodeVersion: "22.14.0",
            teamID: "SECRET_TEAM_TOKEN_999",
            daemonSocketPath: "/Users/alice/Library/Application Support/Browxai/run/browxai.sock"
        )
        var sensitiveFacts = FirstRunFacts(
            snapshot: sensitiveSnapshot,
            serviceAnswering: false,
            desktopAppsEnabled: true,
            connectedClients: ["/Users/alice/.config/claude.json", "Private Banking App"],
            commandOnPath: false
        )
        sensitiveFacts.approvals = .off(.failed(code: "tok_secret_value_abc"))
        let sensitiveExtra = HealthExtraFacts(
            capabilitiesEffective: ["read", "native-desktop", "secret_token=xyz123"],
            approvalsTokenValid: false,
            staleClients: ["~/Library/Application Support/Claude/claude_desktop_config.json"],
            ownServerClients: ["/Applications/Browxai.app/Contents/Resources/bin/browxai"],
            workspaceWritable: false,
            desktopAppsListed: 0
        )
        let sensitiveDetails: [String: String] = [
            "socketPath": "/Users/alice/Library/Application Support/Browxai/run/browxai.sock",
            "path": "/Users/alice/PrivateProject/workspace",
            "configPath": "~/Library/Application Support/Claude/claude_desktop_config.json",
            "reason": "bearer_secret_98765",
            "appPath": "/Users/alice/Downloads/Browxai.app",
        ]
        let state = buildFirstRunState(facts: sensitiveFacts, record: completedRecord)
        let model = buildHealthModel(
            firstRunFacts: sensitiveFacts,
            firstRunState: state,
            record: completedRecord,
            extra: sensitiveExtra,
            macOSVersion: "15.2.1",
            architecture: "arm64",
            detailValues: sensitiveDetails
        )

        let report = healthCopyReport(model)
        check(report == model.copyReport, "copy report: helper returns model.copyReport")
        check(report.contains("browxai-health-report: v1"), "copy report: has header")
        check(report.contains("app: 0.30.0"), "copy report: has sanitized app version")
        check(report.contains("macos: 15.2.1"), "copy report: has sanitized macOS version")
        check(report.contains("arch: arm64"), "copy report: has sanitized arch")
        check(report.contains("phase: set-up"), "copy report: has phase")
        check(report.contains("clients.connectedCount: 2"), "copy report: has connected client count only")
        check(report.contains("clients.staleCount: 1"), "copy report: has stale client count only")
        check(report.contains("clients.ownServerCount: 1"), "copy report: has ownServer client count only")
        check(report.contains("  - service.not-running (blocking)"), "copy report: includes finding code + severity")
        check(report.contains("  - workspace.not-writable (blocking)"), "copy report: includes workspace code")
        check(report.contains("  - approvals.token-unreadable (attention)"), "copy report: includes token finding code")

        // Strict redaction invariants: zero paths, zero user names, zero .app, zero titles, zero secrets.
        let forbiddenSubstrings = [
            "/Users",
            "~/",
            ".app",
            "/Applications",
            "/tmp",
            "alice",
            "SECRET_TEAM_TOKEN_999",
            "tok_secret_value_abc",
            "secret_token=xyz123",
            "bearer_secret_98765",
            "Private Banking App",
            "claude_desktop_config.json",
            "PrivateProject",
            "browxai.sock",
            "\u{2014}",
            "\u{2013}",
        ]
        for forbidden in forbiddenSubstrings {
            check(!report.contains(forbidden), "copy report redaction: must never contain \(forbidden)")
        }
        // Never leak finding titles or bodies in the copy report.
        for finding in model.findings {
            check(!report.contains(finding.title), "copy report redaction: must not contain title '\(finding.title)'")
            check(!report.contains(finding.body), "copy report redaction: must not contain body for \(finding.code)")
        }

        // Hostile environment strings (paths/secrets injected as version/arch) sanitize to "unknown".
        let hostileReport = healthCopyReport(
            facts: DoctorFacts(platform: .macos),
            specs: [],
            phase: .firstRun,
            environment: HealthEnvironment(
                appVersion: "/Users/alice/Browxai.app",
                macOSVersion: "~/secret/token=abc",
                architecture: "/bin/sh -c evil"
            )
        )
        check(hostileReport.contains("app: unknown"), "copy report sanitize: path appVersion becomes unknown")
        check(hostileReport.contains("macos: unknown"), "copy report sanitize: path macOSVersion becomes unknown")
        check(hostileReport.contains("arch: unknown"), "copy report sanitize: hostile arch becomes unknown")
        check(hostileReport.contains("phase: first-run"), "copy report sanitize: first-run phase")
        check(hostileReport.contains("findings: none"), "copy report sanitize: empty findings says none")
        check(
            !hostileReport.contains("/Users") && !hostileReport.contains("~/")
                && !hostileReport.contains(".app") && !hostileReport.contains("token=abc")
                && !hostileReport.contains("/bin/sh"),
            "copy report sanitize: hostile environment values stripped completely")
    }
}
