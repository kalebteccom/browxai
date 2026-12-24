// Local self-check for the Browxai.app first-run wizard model
// (status-wizard-model.swift), shared `findingsFrom` goldens, and shared setup-record
// merge + W1-W4 safe writer checks, part of status-model-check.swift.
// Not compiled into Browxai.app and not run in CI.

import Darwin
import Foundation

private final class WizardFakeOwnerAuth: OwnerAuthenticator {
    var nextResult: OwnerAuthenticationResult = .authenticated
    var calls: [String] = []

    func authenticate(reason: String, completion: @escaping (OwnerAuthenticationResult) -> Void) {
        calls.append(reason)
        completion(nextResult)
    }
}

extension StatusModelCheck {
    static func wizardRepoRoot() -> URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }

    static func wizardSnapshot(
        daemon: DaemonState = .running(pid: 42),
        loginItem: LoginItemState = .enabled,
        helper: HelperProbeState = .reachable(
            HelperHelloSummary(helperVersion: "1.0.0", accessibility: true, screenRecording: true, stopped: false))
    ) -> StatusSnapshot {
        StatusSnapshot(
            daemon: daemon,
            loginItem: loginItem,
            helper: helper,
            appVersion: "0.31.0",
            nodeVersion: "22.14.0",
            teamID: "TEAM123456",
            daemonSocketPath: "/tmp/browxai.sock"
        )
    }

    static func wizardHealthyFacts(desktopApps: Bool = false) -> AppWizardFacts {
        AppWizardFacts(
            snapshot: wizardSnapshot(),
            serviceAnswering: true,
            capabilitiesEffective: desktopApps ? defaultCapabilityNames + ["native-desktop"] : defaultCapabilityNames,
            connectedClients: ["claude-desktop"],
            staleClients: [],
            ownServerClients: [],
            commandOnPath: true,
            commandShadowed: false,
            commandLinkedByCask: false,
            commandTargetDescription: "in your personal bin folder",
            approvals: .ready,
            approvalsEverReady: true,
            wrapperPath: "/Applications/Browxai.app/Contents/Resources/bin/browxai"
        )
    }

    static func wizardFreshFacts() -> AppWizardFacts {
        AppWizardFacts(
            snapshot: wizardSnapshot(daemon: .stopped, loginItem: .notRegistered, helper: .notRunning),
            serviceAnswering: false,
            capabilitiesEffective: defaultCapabilityNames,
            connectedClients: [],
            staleClients: [],
            ownServerClients: [],
            commandOnPath: false,
            commandShadowed: false,
            commandLinkedByCask: false,
            commandTargetDescription: "in your personal bin folder",
            approvals: .waiting,
            approvalsEverReady: false,
            wrapperPath: "/Applications/Browxai.app/Contents/Resources/bin/browxai"
        )
    }

    static func checkWizardModel() {
        checkWizardSharedFindingsGoldens()
        checkWizardSharedRecordMergeAndWriter()
        checkWizardAutoOpenAndSteps()
        checkWizardWelcomeAndLanguage()
        checkWizardServiceAndClients()
        checkWizardConsentGateAndExample()
        checkWizardPermissionsAndCommand()
        checkWizardNavigationDraftsAndResume()
        checkWizardDoneAndRecordWrites()
        checkWizardS12IOAndSecurity()
        checkWizardS16Localization()
        checkWizardCopyHygiene()
    }

    // MARK: - 1. Shared findingsFrom goldens (IDs, severities, steps, ordering)

    static func checkWizardSharedFindingsGoldens() {
        let root = wizardRepoRoot()
        let registryPath = root.appendingPathComponent("src/doctor/findings.json").path
        let goldenPath = root.appendingPathComponent("test/fixtures/doctor/facts-to-findings.json").path
        guard let regData = FileManager.default.contents(atPath: registryPath),
            let regObj = try? JSONSerialization.jsonObject(with: regData) as? [String: Any],
            let regFindings = regObj["findings"] as? [[String: Any]],
            let goldenData = FileManager.default.contents(atPath: goldenPath),
            let goldenObj = try? JSONSerialization.jsonObject(with: goldenData) as? [String: Any],
            let cases = goldenObj["cases"] as? [[String: Any]]
        else {
            check(false, "wizard findings goldens: cannot load registry or facts-to-findings.json")
            return
        }

        var metaByCode: [String: (severity: String, step: String?, order: Int)] = [:]
        for (idx, item) in regFindings.enumerated() {
            if let code = item["code"] as? String, let sev = item["severity"] as? String {
                metaByCode[code] = (severity: sev, step: item["step"] as? String, order: idx)
            }
        }
        check(metaByCode.count == 36, "wizard findings goldens: 36 registry entries indexed")

        var seenCodes = Set<String>()
        for c in cases {
            let name = c["name"] as? String ?? "?"
            guard let surfaceRaw = c["surface"] as? String,
                let surface = DoctorFindingSurface(rawValue: surfaceRaw),
                let factsDict = c["facts"] as? [String: Any],
                let expectedCodes = c["expected"] as? [String],
                let platformRaw = factsDict["platform"] as? String,
                let platform = DoctorFindingPlatform(rawValue: platformRaw)
            else {
                check(false, "wizard findings goldens: malformed case \(name)")
                continue
            }

            var f = DoctorFacts(platform: platform)
            if let s = factsDict["install.kind"] as? String { f.installKind = DoctorInstallKind(rawValue: s) }
            if let n = factsDict["node.major"] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { f.nodeMajor = n.intValue }
            if let b = factsDict["install.cliBuilt"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.installCliBuilt = b.boolValue }
            if let b = factsDict["app.installed"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.appInstalled = b.boolValue }
            if let b = factsDict["app.signatureValid"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.appSignatureValid = b.boolValue }
            if let b = factsDict["app.inApplications"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.appInApplications = b.boolValue }
            if let b = factsDict["command.onPath"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.commandOnPath = b.boolValue }
            if let b = factsDict["command.shadowed"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.commandShadowed = b.boolValue }
            if let b = factsDict["service.registered"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.serviceRegistered = b.boolValue }
            if let b = factsDict["service.needsApproval"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.serviceNeedsApproval = b.boolValue }
            if let b = factsDict["service.running"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.serviceRunning = b.boolValue }
            if let b = factsDict["service.answering"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.serviceAnswering = b.boolValue }
            if let list = factsDict["capabilities.effective"] as? [String] { f.capabilitiesEffective = list }
            if let b = factsDict["helper.running"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.helperRunning = b.boolValue }
            if let b = factsDict["permission.accessibility"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.permissionAccessibility = b.boolValue }
            if let s = factsDict["permission.screenRecording"] as? String { f.permissionScreenRecording = DoctorScreenRecordingFact(rawValue: s) }
            if let s = factsDict["approvals.channel"] as? String { f.approvalsChannel = DoctorApprovalsChannelFact(rawValue: s) }
            if let b = factsDict["approvals.tokenValid"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.approvalsTokenValid = b.boolValue }
            if let b = factsDict["ownerAuth.available"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.ownerAuthAvailable = b.boolValue }
            if let list = factsDict["clients.connected"] as? [String] { f.clientsConnected = list }
            if let list = factsDict["clients.stale"] as? [String] { f.clientsStale = list }
            if let list = factsDict["clients.ownServer"] as? [String] { f.clientsOwnServer = list }
            if let n = factsDict["consent.recordedVersion"] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { f.consentRecordedVersion = n.intValue }
            if let n = factsDict["consent.currentVersion"] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { f.consentCurrentVersion = n.intValue }
            if let b = factsDict["settings.failedClosed"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.settingsFailedClosed = b.boolValue }
            if let b = factsDict["settings.savedListNarrows"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.settingsSavedListNarrows = b.boolValue }
            if let b = factsDict["browser.available"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.browserAvailable = b.boolValue }
            if let b = factsDict["workspace.writable"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.workspaceWritable = b.boolValue }
            if let n = factsDict["desktop.appsListed"] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { f.desktopAppsListed = n.intValue }
            if let b = factsDict["desktop.atspiReachable"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.desktopAtspiReachable = b.boolValue }
            if let b = factsDict["credentials.providerFound"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.credentialsProviderFound = b.boolValue }
            if let b = factsDict["windows.longPathsEnabled"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.windowsLongPathsEnabled = b.boolValue }
            if let b = factsDict["windows.workspacePathLong"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.windowsWorkspacePathLong = b.boolValue }
            if let b = factsDict["windows.powershellBlocksScripts"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.windowsPowershellBlocksScripts = b.boolValue }
            if let b = factsDict["windows.pathShimOnPath"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.windowsPathShimOnPath = b.boolValue }
            if let b = factsDict["windows.interactiveSession"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.windowsInteractiveSession = b.boolValue }
            if let b = factsDict["windows.onedriveWorkspace"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.windowsOnedriveWorkspace = b.boolValue }
            if let b = factsDict["windows.defenderQuarantineHint"] as? NSNumber, CFGetTypeID(b) == CFBooleanGetTypeID() { f.windowsDefenderQuarantineHint = b.boolValue }

            let specs = doctorFindingsFrom(facts: f, surface: surface)
            check(specs.map(\.code) == expectedCodes, "wizard findings goldens: \(name) codes match TS exactly")

            var previousOrder = -1
            for spec in specs {
                seenCodes.insert(spec.code)
                if let meta = metaByCode[spec.code] {
                    check(spec.severity.rawValue == meta.severity, "wizard findings goldens: \(name) \(spec.code) severity")
                    check(spec.step == meta.step, "wizard findings goldens: \(name) \(spec.code) step")
                    check(meta.order > previousOrder, "wizard findings goldens: \(name) \(spec.code) registry order")
                    previousOrder = meta.order
                } else {
                    check(false, "wizard findings goldens: unknown code \(spec.code)")
                }
            }
        }
        check(seenCodes.count == 36, "wizard findings goldens: all 36 codes verified with severity, step, and order")
    }

    // MARK: - 2. Shared setup-record merge goldens + W1-W4 safe writer checks

    static func checkWizardSharedRecordMergeAndWriter() {
        let root = wizardRepoRoot()
        let mergePath = root.appendingPathComponent("test/fixtures/setup-record/merge.json").path
        guard let mergeData = FileManager.default.contents(atPath: mergePath),
            case .object(let mergeDoc)? = parseSetupJSON(mergeData),
            case .array(let mergeCases)? = mergeDoc["cases"]
        else {
            check(false, "wizard record goldens: cannot load test/fixtures/setup-record/merge.json")
            return
        }
        check(mergeCases.count >= 15, "wizard record goldens: merge.json has at least 15 cases")

        // Execute every shared merge case and verify round-trip write via DarwinSetupRecordFileSystem.
        let fm = FileManager.default
        let tempBase = NSTemporaryDirectory() + "wizard-record-check-\(UUID().uuidString)"
        try? fm.createDirectory(atPath: tempBase, withIntermediateDirectories: true)
        guard let realBase = resolveRealPath(tempBase) else {
            check(false, "wizard record writer: cannot resolve temp dir")
            return
        }
        chmod(realBase, 0o700)
        defer { try? fm.removeItem(atPath: realBase) }

        let disk = DarwinSetupRecordFileSystem()
        let now = Date(timeIntervalSince1970: 1_796_558_400)

        for (index, item) in mergeCases.enumerated() {
            guard case .object(let c) = item,
                let name = goldenString(c["name"]),
                let update = goldenUpdate(c["update"]),
                let expected = goldenRecord(c["expected"])
            else {
                check(false, "wizard record goldens: malformed merge case \(index)")
                continue
            }
            let current: SetupRecord? = {
                if case .null? = c["current"] { return nil }
                return goldenRecord(c["current"])
            }()
            let merged = mergeSetupRecord(current, update)
            check(merged == expected, "wizard record goldens: mergeSetupRecord \(name)")

            // Exercise the real safe writer on disk for each golden merge case.
            let caseDir = realBase + "/case-\(index)"
            let caseFile = caseDir + "/" + setupRecordFileName
            if let existing = current {
                try? fm.createDirectory(atPath: caseDir, withIntermediateDirectories: true)
                chmod(caseDir, 0o700)
                let bytes = encodeSetupRecord(existing)
                check(disk.createFile(caseFile, data: bytes, mode: 0o600) == .created, "wizard disk golden: seed \(name)")
            }
            let written = writeSetupRecord(at: caseFile, update: update, now: now, fs: disk)
            check(written == .written(expected), "wizard disk golden: writeSetupRecord \(name)")
            check(readSetupRecord(at: caseFile, fs: disk) == .ok(expected), "wizard disk golden: read back \(name)")
            var st = stat()
            check(lstat(caseFile, &st) == 0 && (st.st_mode & 0o7777) == 0o600, "wizard disk golden: 0600 mode \(name)")
            check(st.st_nlink == 1, "wizard disk golden: st_nlink == 1 \(name)")
        }

        // W1-W4 explicit security checks: symlink, hardlink (st_nlink > 1), untrusted dir.
        let secDir = realBase + "/sec"
        try? fm.createDirectory(atPath: secDir, withIntermediateDirectories: true)
        chmod(secDir, 0o700)
        let secFile = secDir + "/" + setupRecordFileName
        let victim = realBase + "/victim.json"
        let victimData = Data(#"{"version":1}"#.utf8)
        check(disk.createFile(victim, data: victimData, mode: 0o600) == .created, "wizard writer W2: seed victim")

        // Symlink refusal
        check(Darwin.symlink(victim, secFile) == 0, "wizard writer W2: create symlink")
        check(
            writeSetupRecord(at: secFile, update: SetupRecordUpdate(by: .app, at: "2026-12-06T12:00:00Z", completedOnce: true), now: now, fs: disk)
                == .refused(.ignored(.symlink), detail: "it is a symbolic link"),
            "wizard writer W2: refuses symlink")
        check(fm.contents(atPath: victim) == victimData, "wizard writer W2: symlink target untouched")
        unlink(secFile)

        // Hardlink refusal (st_nlink > 1)
        check(Darwin.link(victim, secFile) == 0, "wizard writer W2: create hardlink")
        check(
            writeSetupRecord(at: secFile, update: SetupRecordUpdate(by: .app, at: "2026-12-06T12:00:00Z", completedOnce: true), now: now, fs: disk)
                == .refused(.ignored(.notRegular), detail: "it has multiple hard links"),
            "wizard writer W2: refuses hardlink (st_nlink > 1)")
        check(readSetupRecord(at: secFile, fs: disk).ignoredReason == .notRegular, "wizard reader W2: refuses hardlink")
        check(fm.contents(atPath: victim) == victimData, "wizard writer W2: hardlink target untouched")
        unlink(secFile)
    }

    // MARK: - 3. Launch auto-open rule & conditional steps

    static func checkWizardAutoOpenAndSteps() {
        let at = "2026-12-06T10:00:00Z"
        let completed = SetupRecord(completedOnce: SetupStamp(by: .app, at: at))
        let midDraft = SetupRecord(drafts: [.app: SetupDraft(step: .clients)])

        check(
            shouldAutoOpenAppWizard(record: nil, finishedLaterLastRun: false, approvalPromptActive: false),
            "wizard launch: fresh install auto-opens")
        check(
            shouldAutoOpenAppWizard(record: midDraft, finishedLaterLastRun: false, approvalPromptActive: false),
            "wizard launch: crash or quit mid-wizard without Finish later reopens")
        check(
            !shouldAutoOpenAppWizard(record: midDraft, finishedLaterLastRun: true, approvalPromptActive: false),
            "wizard launch: Finish later suppresses automatic reopen")
        check(
            !shouldAutoOpenAppWizard(record: completed, finishedLaterLastRun: false, approvalPromptActive: false),
            "wizard launch: completedOnce suppresses automatic reopen")
        check(
            !shouldAutoOpenAppWizard(
                record: nil, finishedLaterLastRun: false, legacyFlagOutcome: .finishRow, approvalPromptActive: false),
            "wizard launch: legacy finishRow suppresses automatic reopen")
        check(
            !shouldAutoOpenAppWizard(
                record: nil, finishedLaterLastRun: false, legacyFlagOutcome: .writeCompleted, approvalPromptActive: false),
            "wizard launch: legacy writeCompleted suppresses automatic reopen")
        check(
            !shouldAutoOpenAppWizard(record: nil, finishedLaterLastRun: false, approvalPromptActive: true),
            "wizard launch: never opens itself while an approval prompt is active")

        // Conditional steps & gap-free counts.
        let fresh = wizardFreshFacts()
        check(
            appWizardApplicableSteps(facts: fresh) == [.welcome, .service, .clients, .consent, .command, .done],
            "wizard steps: default (desktop off, no cask) has 6 steps, no permissions")

        var caskLinked = fresh
        caskLinked.commandLinkedByCask = true
        caskLinked.commandOnPath = true
        check(
            appWizardApplicableSteps(facts: caskLinked) == [.welcome, .service, .clients, .consent, .done],
            "wizard steps: cask-linked command.onPath skips command step cleanly (5 steps)")

        var caskNotYetLinked = fresh
        caskNotYetLinked.commandLinkedByCask = true
        caskNotYetLinked.commandOnPath = false
        check(
            appWizardApplicableSteps(facts: caskNotYetLinked) == [.welcome, .service, .clients, .consent, .command, .done],
            "wizard steps: cask flag does not hide command step when command.onPath is false")

        var desktopEffective = fresh
        desktopEffective.capabilitiesEffective = defaultCapabilityNames + ["native-desktop"]
        check(
            appWizardApplicableSteps(facts: desktopEffective)
                == [.welcome, .service, .clients, .consent, .permissions, .command, .done],
            "wizard steps: native-desktop in effective capabilities includes permissions (7 steps)")

        var desktopEffectiveCask = caskLinked
        desktopEffectiveCask.capabilitiesEffective = defaultCapabilityNames + ["native-desktop"]
        check(
            appWizardApplicableSteps(facts: desktopEffectiveCask)
                == [.welcome, .service, .clients, .consent, .permissions, .done],
            "wizard steps: native-desktop in effective capabilities + cask-linked has 6 steps")

        // An unapplied draft with desktopApps == true NEVER adds the permissions step or
        // fabricates effective native-desktop facts before the S4 gate and writer succeed.
        let draftRecord = SetupRecord(drafts: [.app: SetupDraft(step: .consent, desktopApps: true)])
        let resumedDraftOnly = openAppWizard(facts: fresh, record: draftRecord, mode: .firstLaunch)
        check(resumedDraftOnly.draft.desktopApps == true, "wizard steps: draft choice still restores in UI state")
        let vmDraftOnly = buildAppWizardViewModel(state: resumedDraftOnly, facts: fresh, record: draftRecord)
        check(
            !vmDraftOnly.steps.map(\.step).contains(.permissions),
            "wizard steps: draft desktopApps=true without effective native-desktop does NOT include permissions")
        let doctorFactsDraftOnly = appWizardDoctorFacts(facts: fresh, record: draftRecord)
        check(
            doctorFactsDraftOnly.capabilitiesEffective?.contains("native-desktop") == false,
            "wizard facts: appWizardDoctorFacts reads effective capabilities only, never draft")

        // Step reconciliation when active step disappears (effective native-desktop turned off).
        let onPerms = AppWizardSessionState(currentStep: .permissions, draft: AppWizardDraftState(desktopApps: false))
        let refreshed = wizardRefreshStep(state: onPerms, facts: fresh)
        check(refreshed.currentStep == .command, "wizard refresh: dropping permissions advances cleanly to command")
    }

    // MARK: - 4. Welcome step & language picker

    static func checkWizardWelcomeAndLanguage() {
        let at = "2026-12-06T10:00:00Z"
        let fresh = wizardFreshFacts()
        let state = openAppWizard(facts: fresh, record: nil, mode: .firstLaunch)
        let vm = buildAppWizardViewModel(state: state, facts: fresh, record: nil)

        check(vm.currentStep == .welcome, "wizard welcome: starts on step 1")
        check(vm.footer.positionText == "Step 1 of 6", "wizard welcome: footer says Step 1 of 6")
        check(!vm.footer.canGoBack && vm.footer.canGoNext && vm.footer.canFinishLater, "wizard welcome: footer buttons")
        check(!vm.footer.canSkip, "wizard welcome: welcome step is not skippable")
        if case .welcome(let w) = vm.content {
            check(w.updateDisclosure == onboardingUpdateCheckNote, "wizard welcome: includes RFC 0022 update disclosure")
            check(w.selectedLanguage == .system, "wizard welcome: follows system language when record has none")
            check(w.languageOptions == [.system, .english, .spanish], "wizard welcome: offers system, English, Español")
        } else {
            check(false, "wizard welcome: expected welcome content")
        }

        // Language picker writes `language` without clobbering CLI fields.
        let cliRecord = SetupRecord(
            deviceKind: SetupAnswer(value: .personal, stamp: SetupStamp(by: .cli, at: "2026-12-06T09:00:00Z")),
            drafts: [.cli: SetupDraft(step: .browser)]
        )
        let toEs = wizardSelectLanguage(state: state, choice: .spanish, at: at)
        let mergedEs = mergeSetupRecord(cliRecord, toEs.effect.recordUpdate!)
        check(mergedEs.language == SetupAnswer(value: .es, stamp: SetupStamp(by: .app, at: at)), "wizard welcome: selects es")
        check(mergedEs.deviceKind?.value == .personal && mergedEs.drafts?[.cli]?.step == .browser, "wizard welcome: preserves CLI fields")

        let vmEs = buildAppWizardViewModel(state: state, facts: fresh, record: mergedEs)
        if case .welcome(let w) = vmEs.content {
            check(w.selectedLanguage == .spanish, "wizard welcome: reflects recorded Spanish language")
        } else {
            check(false, "wizard welcome: expected welcome content for es")
        }

        let toSystem = wizardSelectLanguage(state: state, choice: .system, at: "2026-12-06T10:05:00Z")
        let mergedSys = mergeSetupRecord(mergedEs, toSystem.effect.recordUpdate!)
        check(mergedSys.language == nil, "wizard welcome: choosing system clears language")
    }

    // MARK: - 5. Service & Clients steps

    static func checkWizardServiceAndClients() {
        var facts = wizardFreshFacts()
        var state = AppWizardSessionState(currentStep: .service)

        // Stopped & unregistered -> Start, Next disabled, Skip enabled.
        let vmStopped = buildAppWizardViewModel(state: state, facts: facts, record: nil)
        check(vmStopped.footer.canGoBack && !vmStopped.footer.canGoNext && vmStopped.footer.canSkip, "wizard service: stopped requires action or skip")
        if case .service(let s) = vmStopped.content {
            check(s.actionTitle == "Start" && s.action == .daemonStart && !s.needsPolling, "wizard service: shows Start")
            check(s.findingCodes == ["service.not-registered"], "wizard service: backed by findingsFrom service.not-registered")
        } else {
            check(false, "wizard service: expected service content")
        }

        // Needs approval -> Open Login Items + polling + feedback.
        facts.snapshot = wizardSnapshot(daemon: .stopped, loginItem: .requiresApproval, helper: .notRunning)
        state.serviceFeedback = startAgentApprovalFeedback
        let vmApproval = buildAppWizardViewModel(state: state, facts: facts, record: nil)
        if case .service(let s) = vmApproval.content {
            check(s.statusLabel == "Needs your approval", "wizard service: requiresApproval status")
            check(s.actionTitle == "Open Login Items" && s.action == .openLoginItemsSettings, "wizard service: Open Login Items button")
            check(s.needsPolling, "wizard service: polls while waiting for Login Items approval")
            check(s.feedback == startAgentApprovalLine && s.feedbackAction == .openLoginItemsSettings, "wizard service: surfaces ActionFeedback")
            check(s.findingCodes == ["service.needs-approval"], "wizard service: findingsFrom service.needs-approval")
        } else {
            check(false, "wizard service: expected approval service content")
        }

        // Running but not answering -> Restart + polling.
        facts.snapshot = wizardSnapshot(daemon: .running(pid: 88), loginItem: .enabled)
        facts.serviceAnswering = false
        let vmSilent = buildAppWizardViewModel(state: state, facts: facts, record: nil)
        if case .service(let s) = vmSilent.content {
            check(s.action == .daemonRestart && s.needsPolling, "wizard service: running but silent offers Restart + polling")
            check(s.findingCodes == ["service.not-answering"], "wizard service: findingsFrom service.not-answering")
        } else {
            check(false, "wizard service: expected silent service content")
        }
        check(!vmSilent.footer.canGoNext, "wizard service: not answering keeps Next disabled")

        // Running & answering -> done, Next enabled.
        facts.serviceAnswering = true
        let vmReady = buildAppWizardViewModel(state: state, facts: facts, record: nil)
        check(vmReady.footer.canGoNext && !vmReady.footer.canSkip, "wizard service: running+answering enables Next")
        if case .service(let s) = vmReady.content {
            check(s.state == .ok && s.findingCodes.isEmpty && !s.needsPolling, "wizard service: ok state")
        } else {
            check(false, "wizard service: expected ok service content")
        }

        // Clients step: detected first, neutral wording on first run, short command snippets when command.onPath.
        var clientFacts = wizardFreshFacts()
        clientFacts.cliClientDetections = [
            McpClientDetection(client: .claudeCode, binaryPath: nil, configuredCommand: nil),
            McpClientDetection(client: .codex, binaryPath: "/opt/homebrew/bin/codex", configuredCommand: nil),
        ]
        clientFacts.jsonClientDetections = [
            McpJsonDetection(client: .claudeDesktop, installed: true, file: .absent),
            McpJsonDetection(client: .cursor, installed: false, file: .absent),
        ]
        clientFacts.commandOnPath = true
        let clientsState = AppWizardSessionState(
            currentStep: .clients,
            draft: AppWizardDraftState(selectedClients: ["claude-desktop"], desktopApps: nil)
        )
        let vmClients = buildAppWizardViewModel(state: clientsState, facts: clientFacts, record: nil)
        check(vmClients.footer.canGoBack && vmClients.footer.canGoNext && vmClients.footer.canSkip, "wizard clients: optional step navigation")
        if case .clients(let c) = vmClients.content {
            check(c.optional, "wizard clients: marked optional")
            // Detected cards (codex + claude-desktop) come BEFORE undetected ("Not found") cards!
            let firstTwo = Array(c.cards.prefix(2).map(\.id))
            let lastTwo = Array(c.cards.suffix(2).map(\.id))
            check(firstTwo == ["cli-codex", "json-claude-desktop"], "wizard clients: detected clients sorted first, got \(firstTwo)")
            check(lastTwo == ["cli-claude", "json-cursor"], "wizard clients: undetected clients sorted after, got \(lastTwo)")
            check(c.cards[0].headline == "Not added yet" && c.cards[0].state == .off, "wizard clients: first-run neutral wording")
            check(c.usesShortCommand, "wizard clients: uses short command when command.onPath is true")
            check(c.terminalSnippets.allSatisfy { $0.text.contains("browxai bridge") && !$0.text.contains("/Applications") }, "wizard clients: short browxai bridge snippet")
            check(c.selectedClientIDs == ["claude-desktop"], "wizard clients: reflects draft selection")
        } else {
            check(false, "wizard clients: expected clients content")
        }

        // When command.onPath is false, terminal snippets fall back to wrapper path with bridge.
        clientFacts.commandOnPath = false
        let vmClientsNoPath = buildAppWizardViewModel(state: clientsState, facts: clientFacts, record: nil)
        if case .clients(let c) = vmClientsNoPath.content {
            check(!c.usesShortCommand, "wizard clients: wrapper snippet when command.onPath is false")
            check(c.terminalSnippets.allSatisfy { $0.text.contains("bridge") && $0.text.contains("Browxai.app") }, "wizard clients: wrapper bridge snippet")
        } else {
            check(false, "wizard clients: expected clients content without path")
        }
    }

    // MARK: - 6. Consent step: RFC 0023 S4 gate & "Show an example"

    static func checkWizardConsentGateAndExample() {
        let utc = TimeZone(identifier: "UTC")!
        let at = "2026-12-06T10:00:00Z"

        // 6a. Turning native-desktop ON routes through evaluateSettingsBytesGate -> .sheet gate.
        let turnOn = evaluateWizardDesktopAppsToggle(currentSettingsData: nil, enableDesktopApps: true)
        check(turnOn.expectedBeforeBytes == nil && turnOn.proposedAfterBytes != nil, "wizard gate: proposal carries expectedBeforeBytes and proposedAfterBytes")
        check(turnOn.decision.invalidCode == nil, "wizard gate: turning native-desktop on is valid")
        check(turnOn.decision.gate == .sheet, "wizard gate: turning native-desktop on requires .sheet (RFC 0023 S4)")
        check(turnOn.decision.wideningChanges.map(\.id) == ["capabilities.enabled"], "wizard gate: widens capabilities.enabled")
        check(turnOn.proposedSettings?.capabilities?.contains("native-desktop") == true, "wizard gate: adds native-desktop")

        // Turning native-desktop OFF is narrowing -> .none gate, and expectedBeforeBytes matches input exactly.
        let turnOff = evaluateWizardDesktopAppsToggle(currentSettingsData: turnOn.proposedAfterBytes, enableDesktopApps: false)
        check(turnOff.expectedBeforeBytes == turnOn.proposedAfterBytes && turnOff.proposedAfterBytes != nil, "wizard gate: turnOff preserves exact expectedBeforeBytes")
        check(turnOff.decision.invalidCode == nil && turnOff.decision.gate == .none && turnOff.decision.wideningChanges.isEmpty, "wizard gate: turning native-desktop off narrows (.none)")
        check(turnOff.proposedSettings?.capabilities?.contains("native-desktop") == false, "wizard gate: removes native-desktop")

        // Malformed settings bytes fail closed to .owner + invalidCode; runner refuses without writing.
        let brokenBytes = Data("not json".utf8)
        let broken = evaluateWizardDesktopAppsToggle(currentSettingsData: brokenBytes, enableDesktopApps: true)
        check(broken.decision.gate == .owner && broken.decision.invalidCode == "invalid-json", "wizard gate: malformed settings fails closed to .owner")

        let fakeAuth = WizardFakeOwnerAuth()
        var gateOutcome: CapabilityChangeGateOutcome? = nil
        runWizardDesktopAppsToggleGate(
            currentSettingsData: brokenBytes,
            enableDesktopApps: true,
            confirm: { _ in check(false, "wizard gate: must not show confirm sheet on invalid settings"); return true },
            authenticator: fakeAuth
        ) { outcome, _ in gateOutcome = outcome }
        if case .refused? = gateOutcome {
            check(fakeAuth.calls.isEmpty, "wizard gate: invalid settings refused before auth")
        } else {
            check(false, "wizard gate: invalid settings must refuse")
        }

        // Sheet cancellation stops before any write or auth.
        gateOutcome = nil
        runWizardDesktopAppsToggleGate(
            currentSettingsData: nil,
            enableDesktopApps: true,
            confirm: { proposal in
                check(proposal.decision.gate == .sheet, "wizard gate: confirmation receives S4 decision")
                return false
            },
            authenticator: fakeAuth
        ) { outcome, _ in gateOutcome = outcome }
        check(gateOutcome == .cancelled && fakeAuth.calls.isEmpty, "wizard gate: cancelling sheet stops cleanly")

        // Confirming .sheet succeeds without owner auth.
        gateOutcome = nil
        runWizardDesktopAppsToggleGate(
            currentSettingsData: nil,
            enableDesktopApps: true,
            confirm: { _ in true },
            authenticator: fakeAuth
        ) { outcome, _ in gateOutcome = outcome }
        check(gateOutcome == .proceed(authenticated: false) && fakeAuth.calls.isEmpty, "wizard gate: confirmed .sheet proceeds")

        // If settings already contain a v1 migrated high-reach app or owner-gated widening, owner auth MUST run.
        // Test with an owner-gated v2 file where `beforeData` has default capabilities and `after` adds `native-desktop`
        // while `beforeData` is invalid/empty vs an existing file containing `self-approval` (which is kept, not widened)
        // vs a file with unconfirmed high-reach `desktopAlwaysAllow` where S4 requires `.owner`:
        let v1HighReach = Data(#"{"version":1,"capabilities":["read","navigation","action","human"],"desktopApps":["com.apple.Terminal"]}"#.utf8)
        let v1Proposal = evaluateWizardDesktopAppsToggle(currentSettingsData: v1HighReach, enableDesktopApps: true)
        check(v1Proposal.decision.gate == .sheet && v1Proposal.decision.invalidCode == nil, "wizard gate: v1 file preserves desktopApps cleanly")

        // Verify owner auth is NEVER bypassed when a SettingsGateDecision requires `.owner`
        // (e.g. a file with `desktopAlwaysAllow` promoting a migrated high-reach entry vs absent `beforeData`).
        let highReachConfirmed = Data(
            #"{"version":2,"capabilities":["read","navigation","action","human"],"desktopAlwaysAllow":[{"id":"com.apple.Terminal","added":"2026-12-06T10:00:00Z","via":"settings"}]}"#
                .utf8)
        // Comparing against `nil` beforeData (or empty defaults) triggers `.owner` via `desktop.apps`.
        let ownerDecision = evaluateSettingsBytesGate(beforeData: nil, afterData: highReachConfirmed)
        check(ownerDecision.gate == .owner && ownerDecision.needsOwnerAuthentication, "wizard gate: S4 owner gate verified")

        // 6b. Consent Continue routes strictly through the S4 gate/write outcome:
        // wizardGoNext on .consent NEVER bypasses the gate when consent is unrecorded or switch differs.
        let healthyNoDesktop = wizardHealthyFacts(desktopApps: false)
        let pendingConsentState = AppWizardSessionState(
            currentStep: .consent,
            draft: AppWizardDraftState(selectedClients: [], desktopApps: true)
        )
        let bypassAttempt = wizardGoNext(state: pendingConsentState, facts: healthyNoDesktop, record: nil, at: at)
        check(
            bypassAttempt.state == pendingConsentState && bypassAttempt.effect == AppWizardRecordEffect(),
            "wizard consent gate: wizardGoNext cannot bypass S4 gate on consent")

        // (a) Cancelled sheet: stays on consent with friendly feedback, records no consent,
        // does NOT show permissions step, and Done stays "Almost there" with no completedOnce.
        let cancelledConsent = wizardConfirmConsent(
            state: pendingConsentState,
            facts: healthyNoDesktop,
            record: nil,
            desktopApps: true,
            outcome: .cancelled(message: "You cancelled turning on desktop apps. Nothing was changed."),
            at: at
        )
        check(cancelledConsent.state.currentStep == .consent, "wizard consent cancel: stays on consent step")
        check(cancelledConsent.effect == AppWizardRecordEffect(), "wizard consent cancel: writes no consent record")
        let vmCancelled = buildAppWizardViewModel(state: cancelledConsent.state, facts: healthyNoDesktop, record: nil, timeZone: utc)
        check(!vmCancelled.steps.map(\.step).contains(.permissions), "wizard consent cancel: permissions step NOT shown")
        if case .consent(let c) = vmCancelled.content {
            check(c.feedback == "You cancelled turning on desktop apps. Nothing was changed.", "wizard consent cancel: surfaces friendly message")
        } else {
            check(false, "wizard consent cancel: expected consent content")
        }
        let vmDoneAfterCancel = buildAppWizardViewModel(
            state: AppWizardSessionState(currentStep: .done, draft: cancelledConsent.state.draft),
            facts: healthyNoDesktop,
            record: nil,
            timeZone: utc
        )
        check(vmDoneAfterCancel.currentStepTitle == "Almost there" && !vmDoneAfterCancel.allRequiredStepsDone, "wizard consent cancel: Done stays Almost there")
        let finishAfterCancel = wizardFinish(
            state: AppWizardSessionState(currentStep: .done, draft: cancelledConsent.state.draft),
            facts: healthyNoDesktop,
            record: nil,
            at: at
        )
        check(finishAfterCancel.effect.recordUpdate?.completedOnce == false, "wizard consent cancel: never writes completedOnce")

        // (b) Settings write failure: stays on consent with friendly feedback, records no consent,
        // does NOT show permissions step, and Done stays "Almost there" with no completedOnce.
        let failedConsent = wizardConfirmConsent(
            state: pendingConsentState,
            facts: healthyNoDesktop,
            record: nil,
            desktopApps: true,
            outcome: .failed(message: "Could not save settings. Nothing was changed."),
            at: at
        )
        check(failedConsent.state.currentStep == .consent, "wizard consent fail: stays on consent step")
        check(failedConsent.effect == AppWizardRecordEffect(), "wizard consent fail: writes no consent record")
        let vmFailed = buildAppWizardViewModel(state: failedConsent.state, facts: healthyNoDesktop, record: nil, timeZone: utc)
        check(!vmFailed.steps.map(\.step).contains(.permissions), "wizard consent fail: permissions step NOT shown")
        if case .consent(let c) = vmFailed.content {
            check(c.feedback == "Could not save settings. Nothing was changed.", "wizard consent fail: surfaces friendly message")
        } else {
            check(false, "wizard consent fail: expected consent content")
        }
        let vmDoneAfterFail = buildAppWizardViewModel(
            state: AppWizardSessionState(currentStep: .done, draft: failedConsent.state.draft),
            facts: healthyNoDesktop,
            record: nil,
            timeZone: utc
        )
        check(vmDoneAfterFail.currentStepTitle == "Almost there" && !vmDoneAfterFail.allRequiredStepsDone, "wizard consent fail: Done stays Almost there")
        let finishAfterFail = wizardFinish(
            state: AppWizardSessionState(currentStep: .done, draft: failedConsent.state.draft),
            facts: healthyNoDesktop,
            record: nil,
            at: at
        )
        check(finishAfterFail.effect.recordUpdate?.completedOnce == false, "wizard consent fail: never writes completedOnce")

        // (c) Resumed draft with desktopApps == true while native-desktop is NOT in effective capabilities:
        // does NOT show permissions step, and Done stays "Almost there" with no completedOnce.
        let resumedDraftRecord = SetupRecord(drafts: [.app: SetupDraft(step: .consent, desktopApps: true)])
        let resumedDraftState = openAppWizard(facts: healthyNoDesktop, record: resumedDraftRecord, mode: .resume, timeZone: utc)
        check(resumedDraftState.currentStep == .consent && resumedDraftState.draft.desktopApps == true, "wizard resumed draft: opens at consent with draft switch")
        let vmResumedDraft = buildAppWizardViewModel(state: resumedDraftState, facts: healthyNoDesktop, record: resumedDraftRecord, timeZone: utc)
        check(!vmResumedDraft.steps.map(\.step).contains(.permissions), "wizard resumed draft: permissions step NOT shown without effective native-desktop")
        let vmDoneResumedDraft = buildAppWizardViewModel(
            state: AppWizardSessionState(currentStep: .done, draft: resumedDraftState.draft),
            facts: healthyNoDesktop,
            record: resumedDraftRecord,
            timeZone: utc
        )
        check(vmDoneResumedDraft.currentStepTitle == "Almost there" && !vmDoneResumedDraft.allRequiredStepsDone, "wizard resumed draft: Done stays Almost there without recorded consent")
        let finishResumedDraft = wizardFinish(
            state: AppWizardSessionState(currentStep: .done, draft: resumedDraftState.draft),
            facts: healthyNoDesktop,
            record: resumedDraftRecord,
            at: at
        )
        check(finishResumedDraft.effect.recordUpdate?.completedOnce == false, "wizard resumed draft: never writes completedOnce")

        // (d) Gate + settings write succeeded and facts reloaded with effective native-desktop:
        // wizardConfirmConsent(.proceed) records consent and advances to .permissions!
        let healthyWithDesktop = wizardHealthyFacts(desktopApps: true)
        let proceededDesktop = wizardConfirmConsent(
            state: pendingConsentState,
            facts: healthyWithDesktop,
            record: nil,
            desktopApps: true,
            outcome: .proceed(
                expectedBeforeBytes: turnOn.expectedBeforeBytes,
                proposedAfterBytes: turnOn.proposedAfterBytes),
            at: at
        )
        check(proceededDesktop.state.currentStep == .permissions, "wizard consent proceed: advances to permissions once effective native-desktop is active")
        check(proceededDesktop.state.consentFeedback == nil, "wizard consent proceed: clears feedback")
        check(proceededDesktop.effect.recordUpdate?.consent?.desktopApps == true, "wizard consent proceed: records consent.desktopApps")

        // 6c. Consent step view model + "Show an example" (side-effect-free, uses status-prompt-model.swift).
        let fresh = wizardFreshFacts()
        let consentState = AppWizardSessionState(currentStep: .consent)
        var savingState = consentState
        savingState.pendingAction = .capabilityWrite
        savingState.recordFailure = "not saved"
        let vmSaving = buildAppWizardViewModel(state: savingState, facts: fresh, record: nil, timeZone: utc)
        check(
            !vmSaving.footer.canGoNext && !vmSaving.footer.canGoBack && !vmSaving.footer.canSkip,
            "wizard consent: navigation waits while the change is saved")
        check(vmSaving.recordFailure == "not saved", "wizard: a failed progress save is shown")
        if case .consent(let c) = vmSaving.content {
            check(c.isSaving && c.feedback == "Saving your choice...", "wizard consent: the change says it is being saved")
        } else {
            check(false, "wizard consent: the change says it is being saved")
        }
        let vmBeforeExample = buildAppWizardViewModel(state: consentState, facts: fresh, record: nil, timeZone: utc)
        if case .consent(let c) = vmBeforeExample.content {
            check(c.defaultCapabilities == defaultCapabilityNames, "wizard consent: default capabilities listed")
            check(c.approvalsSummaryLines.count == 2, "wizard consent: two lines on approvals")
            check(!c.showingExamplePrompt && c.examplePrompt == nil, "wizard consent: example hidden by default")
            check(!c.desktopAppsEnabled, "wizard consent: desktop apps off by default")
            check(c.desktopAppsGateDecision.gate == .none, "wizard consent: off->off needs no gate")
        } else {
            check(false, "wizard consent: expected consent content")
        }

        // Toggle "Show an example" ON: pure UI transition, zero record updates, marked "Example".
        let showEx = wizardSetShowingExample(state: consentState, showing: true)
        check(showEx.effect == AppWizardRecordEffect(), "wizard example: showing example writes nothing and closes nothing")
        let vmWithExample = buildAppWizardViewModel(state: showEx.state, facts: fresh, record: nil, timeZone: utc)
        if case .consent(let c) = vmWithExample.content, let ex = c.examplePrompt {
            check(c.showingExamplePrompt, "wizard example: showingExamplePrompt is true")
            check(ex.badge == "Example", "wizard example: marked Example")
            check(ex.sendsNothing && ex.recordsNothing, "wizard example: sends nothing and records nothing")
            check(ex.content.kind == .approval, "wizard example: built as approval PromptContent")
            check(ex.content.buttons == ["Deny", "Allow"], "wizard example: Deny first, Allow second (status-prompt-model)")
            check(ex.content.needsOwnerAuthentication, "wizard example: desktop app example shows owner auth requirement")
            check(ex.content.informative.contains("Notes"), "wizard example: sample text rendered through buildApprovalPrompt")
        } else {
            check(false, "wizard example: expected examplePrompt when showingExamplePrompt is true")
        }

        let hideEx = wizardSetShowingExample(state: showEx.state, showing: false)
        check(hideEx.effect == AppWizardRecordEffect() && !hideEx.state.showingExamplePrompt, "wizard example: hiding example is side-effect-free")

        // Cross-surface consent label from CLI record.
        let cliConsent = SetupRecord(
            consent: SetupConsent(defaultsVersion: 1, desktopApps: false, stamp: SetupStamp(by: .cli, at: at)))
        let vmCliConsent = buildAppWizardViewModel(state: consentState, facts: fresh, record: cliConsent, timeZone: utc)
        if case .consent(let c) = vmCliConsent.content {
            check(c.recordedStatusLabel == "Done in the command line on 6 December", "wizard consent: shows CLI source")
            check(c.canChangeRecorded, "wizard consent: offers Change when already recorded")
        } else {
            check(false, "wizard consent: expected CLI consent content")
        }
    }

    // MARK: - 7. Permissions & Command steps

    static func checkWizardPermissionsAndCommand() {
        // Helper not running -> both rows offer Start helper.
        var facts = wizardHealthyFacts(desktopApps: true)
        facts.snapshot = wizardSnapshot(helper: .notRunning)
        let permState = AppWizardSessionState(currentStep: .permissions)
        let vmDown = buildAppWizardViewModel(state: permState, facts: facts, record: nil)
        var permFailed = permState
        permFailed.permissionsFeedback = "Cannot start helper: missing"
        if case .permissions(let p) = buildAppWizardViewModel(state: permFailed, facts: facts, record: nil).content {
            check(p.feedback == "Cannot start helper: missing", "wizard permissions: a failed action shows its result")
        } else {
            check(false, "wizard permissions: a failed action shows its result")
        }
        if case .permissions(let p) = vmDown.content {
            check(p.rows.count == 2 && p.rows.map(\.kind) == [.accessibility, .screenRecording], "wizard permissions: one row per permission")
            check(p.rows.allSatisfy { $0.status == .helperNotRunning && $0.action == .startHelper }, "wizard permissions: Start helper when down")
            check(p.helperPromptSummary.contains("Browxai Desktop Helper"), "wizard permissions: names Browxai Desktop Helper once")
            check(p.needsPolling, "wizard permissions: polls while incomplete")
        } else {
            check(false, "wizard permissions: expected permissions content")
        }
        check(!vmDown.footer.canGoNext && vmDown.footer.canSkip, "wizard permissions: required step blocks Next until granted")

        // Accessibility denied + Screen Recording not asked -> Open Settings for Accessibility, Allow for Screen Recording.
        facts.snapshot = wizardSnapshot(
            helper: .reachable(HelperHelloSummary(helperVersion: "1.0.0", accessibility: false, screenRecording: false, stopped: false)))
        facts.accessibilityDenied = true
        facts.screenRecordingDenied = false
        let vmMixed = buildAppWizardViewModel(state: permState, facts: facts, record: nil)
        if case .permissions(let p) = vmMixed.content {
            check(p.rows[0].status == .denied && p.rows[0].action == .openSettings(.accessibility) && p.rows[0].actionTitle == "Open Settings", "wizard permissions: denied Accessibility offers Open Settings")
            check(p.rows[1].status == .notAsked && p.rows[1].action == .request(.screenRecording) && p.rows[1].actionTitle == "Allow", "wizard permissions: unasked Screen Recording offers Allow")
            check(p.rows[1].relaunchHint == nil, "wizard permissions: no relaunch hint before grant")
        } else {
            check(false, "wizard permissions: expected mixed permissions content")
        }

        // Screen Recording granted but helper needs relaunch -> Restart helper + relaunch hint!
        facts.snapshot = wizardSnapshot(
            helper: .reachable(HelperHelloSummary(helperVersion: "1.0.0", accessibility: true, screenRecording: false, stopped: false)))
        facts.screenRecordingNeedsRelaunch = true
        let vmRelaunch = buildAppWizardViewModel(state: permState, facts: facts, record: nil)
        if case .permissions(let p) = vmRelaunch.content {
            check(p.rows[0].status == .granted && p.rows[0].action == nil, "wizard permissions: Accessibility granted")
            check(p.rows[1].status == .needsRelaunch && p.rows[1].action == .restartHelper, "wizard permissions: Screen Recording needs relaunch")
            check(p.rows[1].relaunchHint != nil && p.rows[1].relaunchHint!.contains("Restart"), "wizard permissions: Screen Recording shows relaunch hint")
            check(p.needsPolling, "wizard permissions: still polls until relaunched")
        } else {
            check(false, "wizard permissions: expected relaunch permissions content")
        }
        check(!vmRelaunch.footer.canGoNext, "wizard permissions: relaunch pending still blocks Next")

        // Both granted -> done, Next enabled, polling stops.
        facts.snapshot = wizardSnapshot(
            helper: .reachable(HelperHelloSummary(helperVersion: "1.0.0", accessibility: true, screenRecording: true, stopped: false)))
        facts.screenRecordingNeedsRelaunch = false
        let vmGranted = buildAppWizardViewModel(state: permState, facts: facts, record: nil)
        check(vmGranted.footer.canGoNext && !vmGranted.footer.canSkip, "wizard permissions: both granted enables Next")
        if case .permissions(let p) = vmGranted.content {
            check(p.rows.allSatisfy { $0.status == .granted } && !p.needsPolling, "wizard permissions: polling stops when granted")
        } else {
            check(false, "wizard permissions: expected granted permissions content")
        }

        // Command step: notLinked -> Install, shadowed -> no Install, linked -> done.
        var cmdFacts = wizardFreshFacts()
        cmdFacts.commandTargetDescription = "in your Homebrew folder"
        let cmdState = AppWizardSessionState(currentStep: .command, commandFeedback: "Ready to install")
        let vmCmd = buildAppWizardViewModel(state: cmdState, facts: cmdFacts, record: nil)
        if case .command(let c) = vmCmd.content {
            check(c.headline == "Use browxai in Terminal", "wizard command: headline")
            check(c.targetDescription == "in your Homebrew folder", "wizard command: target directory in words")
            check(c.status == .notLinked && c.actionTitle == "Install" && c.actionEnabled, "wizard command: Install offered")
            check(c.resultMessage == "Ready to install", "wizard command: feedback preserved")
        } else {
            check(false, "wizard command: expected command content")
        }

        cmdFacts.commandShadowed = true
        let vmShadowed = buildAppWizardViewModel(state: cmdState, facts: cmdFacts, record: nil)
        if case .command(let c) = vmShadowed.content {
            check(c.status == .shadowed && c.actionTitle == nil && !c.actionEnabled, "wizard command: shadowed hides Install")
        } else {
            check(false, "wizard command: expected shadowed command content")
        }
    }

    // MARK: - 8. Navigation, Back preserving drafts, Finish later, Resume

    static func checkWizardNavigationDraftsAndResume() {
        let at1 = "2026-12-06T10:00:00Z"
        let at2 = "2026-12-06T10:01:00Z"
        let at3 = "2026-12-06T10:02:00Z"
        let at4 = "2026-12-06T10:03:00Z"

        var facts = wizardHealthyFacts(desktopApps: false)
        facts.connectedClients = []
        facts.commandOnPath = false

        var state = openAppWizard(facts: facts, record: nil, mode: .firstLaunch)
        var record: SetupRecord? = nil

        // Step 1 (welcome) -> Step 2 (service) -> Step 3 (clients)
        var t = wizardGoNext(state: state, facts: facts, record: record, at: at1)
        state = t.state
        record = mergeSetupRecord(record, t.effect.recordUpdate!)
        check(state.currentStep == .service, "wizard nav: welcome -> service")

        t = wizardGoNext(state: state, facts: facts, record: record, at: at1)
        state = t.state
        record = mergeSetupRecord(record, t.effect.recordUpdate!)
        check(state.currentStep == .clients, "wizard nav: service (done) -> clients")

        // Select clients in draft (including an invalid id that must be dropped safely).
        t = wizardUpdateSelectedClients(state: state, selectedClients: ["claude-desktop", "../bad", "cursor", "claude-desktop"], at: at2)
        state = t.state
        record = mergeSetupRecord(record, t.effect.recordUpdate!)
        check(state.draft.selectedClients == ["claude-desktop", "cursor"], "wizard draft: stores valid unique client ids")

        // Advance to consent, toggle desktopApps in draft -> permissions step appears.
        t = wizardGoNext(state: state, facts: facts, record: record, at: at2)
        state = t.state
        record = mergeSetupRecord(record, t.effect.recordUpdate!)
        check(state.currentStep == .consent, "wizard nav: clients -> consent")

        t = wizardSetDraftDesktopApps(state: state, enabled: true, at: at2)
        state = t.state
        record = mergeSetupRecord(record, t.effect.recordUpdate!)
        check(state.draft.desktopApps == true, "wizard draft: desktopApps saved")
        check(!appWizardApplicableSteps(facts: facts).contains(.permissions), "wizard draft: unapplied draft does NOT add permissions before effective write")

        // Go Back from consent -> clients -> service -> welcome: drafts MUST stay intact!
        t = wizardGoBack(state: state, facts: facts, record: record, at: at3)
        state = t.state
        check(state.currentStep == .clients && state.draft.selectedClients == ["claude-desktop", "cursor"] && state.draft.desktopApps == true, "wizard back: consent -> clients keeps drafts")

        t = wizardGoBack(state: state, facts: facts, record: record, at: at3)
        state = t.state
        check(state.currentStep == .service && state.draft.selectedClients == ["claude-desktop", "cursor"] && state.draft.desktopApps == true, "wizard back: clients -> service keeps drafts")

        t = wizardGoBack(state: state, facts: facts, record: record, at: at3)
        state = t.state
        check(state.currentStep == .welcome && state.draft.selectedClients == ["claude-desktop", "cursor"] && state.draft.desktopApps == true, "wizard back: service -> welcome keeps drafts")

        // Back on step 1 is a no-op.
        let backAtStart = wizardGoBack(state: state, facts: facts, record: record, at: at3)
        check(backAtStart.state == state && backAtStart.effect == AppWizardRecordEffect(), "wizard back: no-op on step 1")

        // Finish later on any step saves draft + sets finishLaterFlag + closes without completedOnce.
        let paused = wizardFinishLater(state: AppWizardSessionState(currentStep: .clients, draft: state.draft), at: at4)
        let savedRecord = mergeSetupRecord(record, paused.effect.recordUpdate!)
        check(paused.effect.setFinishLaterFlag == true && paused.effect.shouldClose, "wizard finishLater: flags dismissal and closes")
        check(savedRecord.completedOnce == nil, "wizard finishLater: never writes completedOnce")
        check(savedRecord.drafts?[.app] == SetupDraft(step: .clients, selectedClients: ["claude-desktop", "cursor"], desktopApps: true), "wizard finishLater: persists draft")
        check(!shouldAutoOpenAppWizard(record: savedRecord, finishedLaterLastRun: true, approvalPromptActive: false), "wizard finishLater: prevents auto-reopen at launch")

        // Resume when earlier steps were finished elsewhere (e.g. CLI connected client while saved draft was on service):
        var progressedFacts = wizardHealthyFacts(desktopApps: false)
        progressedFacts.connectedClients = ["claude-desktop"]
        let savedEarly = SetupRecord(drafts: [.app: SetupDraft(step: .service, selectedClients: ["cursor"])])
        let resumed = openAppWizard(facts: progressedFacts, record: savedEarly, mode: .firstLaunch)
        check(resumed.currentStep == .consent, "wizard resume: jumps to first incomplete step (consent)")
        check(resumed.resumeNotice == "Picked up at step 4. Steps 1 to 3 are done.", "wizard resume: explains skipped completed steps, got \(String(describing: resumed.resumeNotice))")
        check(resumed.draft.selectedClients == ["cursor"], "wizard resume: restores unapplied draft choices")
        // Back still reaches step 3 (clients)!
        let backFromResumed = wizardGoBack(state: resumed, facts: progressedFacts, record: savedEarly, at: at4)
        check(backFromResumed.state.currentStep == .clients, "wizard resume: Back still reaches earlier completed steps")
    }

    // MARK: - 9. Done title ("You're all set" vs "Almost there"), Review setup, and completedOnce writes

    static func checkWizardDoneAndRecordWrites() {
        let at1 = "2026-12-06T10:00:00Z"
        let at2 = "2026-12-06T10:05:00Z"

        // Case A: Required steps (service + consent) done, optional steps (clients + command) NOT done -> "You're all set"!
        var requiredOnlyFacts = wizardHealthyFacts(desktopApps: false)
        requiredOnlyFacts.connectedClients = []
        requiredOnlyFacts.commandOnPath = false

        var record: SetupRecord? = SetupRecord(
            drafts: [.cli: SetupDraft(step: .browser)]
        )
        let consentState = AppWizardSessionState(currentStep: .consent)
        let confirmed = wizardConfirmConsent(
            state: consentState, facts: requiredOnlyFacts, record: record, desktopApps: false,
            outcome: .proceed(), at: at1)
        record = mergeSetupRecord(record, confirmed.effect.recordUpdate!)
        check(confirmed.state.currentStep == .command, "wizard done: consent (desktop off) -> command")
        check(record?.consent == SetupConsent(defaultsVersion: 1, desktopApps: false, stamp: SetupStamp(by: .app, at: at1)), "wizard done: consent written")

        let toDone = wizardGoNext(state: confirmed.state, facts: requiredOnlyFacts, record: record, at: at1)
        check(toDone.state.currentStep == .done, "wizard done: command (optional) -> done")

        let vmAllSet = buildAppWizardViewModel(state: toDone.state, facts: requiredOnlyFacts, record: record)
        check(vmAllSet.allRequiredStepsDone, "wizard done: all required steps done")
        check(vmAllSet.currentStepTitle == "You're all set", "wizard done: title is You're all set")
        if case .done(let d) = vmAllSet.content {
            check(d.allRequiredStepsDone && d.title == "You're all set" && d.openItems.isEmpty, "wizard done: zero open items")
            check(d.shouldWriteCompletedOnce && d.reviewSetupTitle == "Review setup" && d.finishButtonTitle == "Finish", "wizard done: ready to write completedOnce")
        } else {
            check(false, "wizard done: expected done content")
        }

        // Finishing on "You're all set" writes completedOnce, removes app draft, preserves CLI draft!
        let finished = wizardFinish(state: toDone.state, facts: requiredOnlyFacts, record: record, at: at2)
        let finalRecord = mergeSetupRecord(record, finished.effect.recordUpdate!)
        check(finished.effect.shouldClose && finished.effect.setFinishLaterFlag == false, "wizard finish: closes and clears finishLater flag")
        check(finalRecord.completedOnce == SetupStamp(by: .app, at: at2), "wizard finish: writes completedOnce when all required steps done")
        check(finalRecord.drafts?[.app] == nil && finalRecord.drafts?[.cli] == SetupDraft(step: .browser), "wizard finish: clears app draft, preserves CLI draft")

        // "Review setup" returns to step 1 (Welcome)!
        let reviewed = wizardReviewSetup(state: toDone.state, at: at2)
        check(reviewed.state.currentStep == .welcome, "wizard done: Review setup navigates back to step 1")

        // Case B: Skipping a required step (service stopped) -> Done shows "Almost there" with open item + action button, NEVER writes completedOnce!
        var brokenFacts = wizardFreshFacts()
        let skippedService = wizardSkipCurrentStep(
            state: AppWizardSessionState(currentStep: .service),
            facts: brokenFacts,
            record: nil,
            at: at1
        )
        var partialRecord = mergeSetupRecord(nil, skippedService.effect.recordUpdate!)
        check(partialRecord.skipped?[.service] == SetupStamp(by: .app, at: at1), "wizard skip: records skipped service")

        let vmAlmost = buildAppWizardViewModel(
            state: AppWizardSessionState(currentStep: .done),
            facts: brokenFacts,
            record: partialRecord
        )
        check(!vmAlmost.allRequiredStepsDone, "wizard almost: required steps open")
        check(vmAlmost.currentStepTitle == "Almost there", "wizard almost: title is Almost there")
        if case .done(let d) = vmAlmost.content {
            check(!d.allRequiredStepsDone && d.title == "Almost there" && !d.shouldWriteCompletedOnce, "wizard almost: does not claim all set")
            check(d.openItems.contains { $0.step == .service && $0.findingCode == "service.not-registered" && $0.appFix == .serviceTurnOn && $0.actionTitle == "Turn on" }, "wizard almost: lists service finding with fix button")
            check(d.openItems.contains { $0.step == .consent && $0.findingCode == "consent.pending" && $0.appFix == .reviewConsent }, "wizard almost: lists consent finding with fix button")
        } else {
            check(false, "wizard almost: expected Almost there done content")
        }

        let closedAlmost = wizardFinish(
            state: AppWizardSessionState(currentStep: .done),
            facts: brokenFacts,
            record: partialRecord,
            at: at2
        )
        partialRecord = mergeSetupRecord(partialRecord, closedAlmost.effect.recordUpdate!)
        check(partialRecord.completedOnce == nil, "wizard almost: closing Almost there NEVER writes completedOnce")
        check(closedAlmost.effect.setFinishLaterFlag == true && closedAlmost.effect.shouldClose, "wizard almost: closes with finishLater flag")

        // Case C: Live fact-driven completion (reality wins even after completedOnce!).
        var stoppedAfterComplete = requiredOnlyFacts
        stoppedAfterComplete.snapshot = wizardSnapshot(daemon: .stopped, loginItem: .enabled)
        let vmRegressed = buildAppWizardViewModel(
            state: AppWizardSessionState(currentStep: .done),
            facts: stoppedAfterComplete,
            record: finalRecord
        )
        check(vmRegressed.currentStepTitle == "Almost there" && !vmRegressed.allRequiredStepsDone, "wizard reality: stopped service reverts Done to Almost there even with completedOnce")

        // Case D: Desktop apps enabled with missing Screen Recording -> Done shows "Almost there" with permission item!
        brokenFacts = wizardHealthyFacts(desktopApps: true)
        brokenFacts.snapshot = wizardSnapshot(
            helper: .reachable(HelperHelloSummary(helperVersion: "1.0.0", accessibility: true, screenRecording: false, stopped: false)))
        let vmDeskOpen = buildAppWizardViewModel(
            state: AppWizardSessionState(currentStep: .done),
            facts: brokenFacts,
            record: finalRecord
        )
        check(vmDeskOpen.currentStepTitle == "Almost there", "wizard desktop: missing Screen Recording keeps Done at Almost there")
        if case .done(let d) = vmDeskOpen.content {
            check(d.openItems.map(\.findingCode) == ["permission.screen-recording-missing"], "wizard desktop: lists missing Screen Recording finding")
        } else {
            check(false, "wizard desktop: expected done content")
        }

        // Jump from open item back to step works.
        let jumped = wizardJumpToStep(
            state: AppWizardSessionState(currentStep: .done),
            step: .permissions,
            facts: brokenFacts,
            at: at2
        )
        check(jumped.state.currentStep == .permissions, "wizard jump: jumps from Done open item to permissions")
    }

    // MARK: - 10. S12 Compare-before-write, isolated Example sheet, requestPermissions(kind:), and relaunch hint

    static func checkWizardS12IOAndSecurity() {
        let fm = FileManager.default
        let tempBase = NSTemporaryDirectory() + "wizard-s12-check-\(UUID().uuidString)"
        try? fm.createDirectory(atPath: tempBase, withIntermediateDirectories: true)
        guard let realBase = resolveRealPath(tempBase) else {
            check(false, "wizard s12: cannot resolve temp base")
            return
        }
        chmod(realBase, 0o700)
        defer { try? fm.removeItem(atPath: realBase) }

        let now = Date(timeIntervalSince1970: 1_796_558_400)

        // 10a. Compare-before-write succeeds when absent + expectedBeforeBytes == nil.
        let homeA = realBase + "/home-a"
        let supportParentA = homeA + "/Library/Application Support"
        try? fm.createDirectory(atPath: supportParentA, withIntermediateDirectories: true)
        chmod(homeA, 0o700)
        chmod(homeA + "/Library", 0o700)
        chmod(supportParentA, 0o700)

        let propOn = evaluateWizardDesktopAppsToggle(currentSettingsData: nil, enableDesktopApps: true)
        let writeOn = writeWizardDesktopAppsProposal(propOn, home: homeA, now: now)
        check(
            writeOn == .proceed(expectedBeforeBytes: nil, proposedAfterBytes: propOn.proposedAfterBytes),
            "wizard s12 writer: creates daemon-settings.json when absent and expectedBeforeBytes is nil")
        let diskBytesAfterOn = fm.contents(atPath: daemonSettingsPath(home: homeA))
        check(diskBytesAfterOn == propOn.proposedAfterBytes, "wizard s12 writer: wrote exact proposedAfterBytes")

        // 10b. Compare-before-write REFUSES FAIL-CLOSED on concurrent modification (TOCTOU)!
        let propOff = evaluateWizardDesktopAppsToggle(currentSettingsData: diskBytesAfterOn, enableDesktopApps: false)
        // Simulate another process editing daemon-settings.json underneath between gate evaluation and write.
        let concurrentEdit = Data(#"{"version":2,"capabilities":["read","navigation","action","human","native-desktop"]}"#.utf8)
        let settingsFilePath = daemonSettingsPath(home: homeA)
        try? concurrentEdit.write(to: URL(fileURLWithPath: settingsFilePath))
        chmod(settingsFilePath, 0o600)

        let racedWrite = writeWizardDesktopAppsChecked(
            expectedBeforeBytes: propOff.expectedBeforeBytes,
            proposedAfterBytes: propOff.proposedAfterBytes,
            home: homeA,
            now: now
        )
        if case .failed(let message) = racedWrite {
            check(message.contains("Nothing was changed."), "wizard s12 writer: TOCTOU refusal names Nothing was changed")
        } else {
            check(false, "wizard s12 writer: MUST refuse fail-closed when on-disk bytes changed underneath")
        }
        check(
            fm.contents(atPath: settingsFilePath) == concurrentEdit,
            "wizard s12 writer: concurrent on-disk bytes remain untouched after TOCTOU refusal")

        // 10c. Re-evaluating against fresh bytes succeeds cleanly.
        let freshPropOff = evaluateWizardDesktopAppsToggle(currentSettingsData: concurrentEdit, enableDesktopApps: false)
        let writeOff = writeWizardDesktopAppsProposal(freshPropOff, home: homeA, now: now)
        check(
            writeOff == .proceed(expectedBeforeBytes: concurrentEdit, proposedAfterBytes: freshPropOff.proposedAfterBytes),
            "wizard s12 writer: succeeds when re-evaluated against current on-disk bytes")
        check(
            fm.contents(atPath: settingsFilePath) == freshPropOff.proposedAfterBytes,
            "wizard s12 writer: updated bytes match proposedAfterBytes")

        // 10d. TOCTOU refusal when file was created underneath while expectedBeforeBytes was nil.
        let createdUnderneath = writeWizardDesktopAppsChecked(
            expectedBeforeBytes: nil,
            proposedAfterBytes: propOn.proposedAfterBytes,
            home: homeA,
            now: now
        )
        if case .failed(let msg) = createdUnderneath {
            check(msg.contains("Nothing was changed."), "wizard s12 writer: refuses nil expected when file exists")
        } else {
            check(false, "wizard s12 writer: must refuse nil expected when file already exists")
        }

        // 10e. TOCTOU refusal when file was deleted underneath while expectedBeforeBytes was non-nil.
        unlink(settingsFilePath)
        let deletedUnderneath = writeWizardDesktopAppsChecked(
            expectedBeforeBytes: concurrentEdit,
            proposedAfterBytes: freshPropOff.proposedAfterBytes,
            home: homeA,
            now: now
        )
        if case .failed(let msg) = deletedUnderneath {
            check(msg.contains("Nothing was changed."), "wizard s12 writer: refuses non-nil expected when file disappeared")
        } else {
            check(false, "wizard s12 writer: must refuse non-nil expected when file disappeared")
        }

        // 10f. Fail-closed on invalid/nil proposedAfterBytes and on symlink at daemon-settings.json.
        let nilProposed = writeWizardDesktopAppsChecked(
            expectedBeforeBytes: nil, proposedAfterBytes: nil, home: homeA, now: now)
        if case .failed = nilProposed {
            check(true, "wizard s12 writer: refuses nil proposedAfterBytes")
        } else {
            check(false, "wizard s12 writer: must refuse nil proposedAfterBytes")
        }
        let badJsonProposed = writeWizardDesktopAppsChecked(
            expectedBeforeBytes: nil, proposedAfterBytes: Data("not json".utf8), home: homeA, now: now)
        if case .failed = badJsonProposed {
            check(true, "wizard s12 writer: refuses invalid proposedAfterBytes")
        } else {
            check(false, "wizard s12 writer: must refuse invalid proposedAfterBytes")
        }
        let victimPath = realBase + "/victim-settings.json"
        let victimBytes = Data(#"{"version":2}"#.utf8)
        try? victimBytes.write(to: URL(fileURLWithPath: victimPath))
        check(Darwin.symlink(victimPath, settingsFilePath) == 0, "wizard s12 writer: plant symlink")
        let symWrite = writeWizardDesktopAppsChecked(
            expectedBeforeBytes: nil, proposedAfterBytes: propOn.proposedAfterBytes, home: homeA, now: now)
        if case .failed = symWrite {
            check(fm.contents(atPath: victimPath) == victimBytes, "wizard s12 writer: refuses symlink without touching target")
        } else {
            check(false, "wizard s12 writer: must refuse symlink at daemon-settings.json")
        }
        unlink(settingsFilePath)

        // 10g. Standalone Example prompt sheet model (zero side effects, isolated from live prompt coordinator).
        let exampleModel = buildWizardExampleSheetModel(strings: .englishFallback)
        check(exampleModel.badge == "Example", "wizard s12 example: carries Example badge")
        check(exampleModel.sendsNothing && exampleModel.recordsNothing, "wizard s12 example: sends nothing and records nothing")
        check(exampleModel.sampleButtons == ["Deny", "Allow"], "wizard s12 example: shows Deny and Allow sample buttons")
        check(exampleModel.dismissTitle == "Close example", "wizard s12 example: has Close example dismiss button")
        check(exampleModel.body.contains("Notes"), "wizard s12 example: includes sample approval details")

        // 10h. Helper requestPermissions(kind:) wire builder + protocol parser round-trip.
        let bothLine = helperRequestPermissionsLine(kind: nil)
        let axLine = helperRequestPermissionsLine(kind: "accessibility")
        let srLine = helperRequestPermissionsLine(kind: "screenRecording")
        check(bothLine != nil && !bothLine!.contains("\"kind\""), "wizard s12 rpc: nil kind omits kind key")
        check(axLine != nil && axLine!.contains("\"kind\":\"accessibility\""), "wizard s12 rpc: accessibility kind encoded")
        check(srLine != nil && srLine!.contains("\"kind\":\"screenRecording\""), "wizard s12 rpc: screenRecording kind encoded")
        check(helperRequestPermissionsLine(kind: "camera") == nil, "wizard s12 rpc: invalid kind rejected fail-closed")
        check(helperRequestPermissionsLine(kind: "") == nil, "wizard s12 rpc: empty kind rejected fail-closed")

        for (label, line, expected) in [
            ("both", bothLine!, Optional<DesktopPermissionKind>.none),
            ("ax", axLine!, Optional<DesktopPermissionKind>.some(.accessibility)),
            ("sr", srLine!, Optional<DesktopPermissionKind>.some(.screenRecording)),
        ] {
            if let obj = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
                let params = obj["params"] as? [String: Any]
            {
                do {
                    let parsed = try parseRequestPermissionsKind(params)
                    check(parsed == expected, "wizard s12 rpc round-trip: \(label)")
                } catch {
                    check(false, "wizard s12 rpc round-trip threw for \(label): \(error)")
                }
            } else {
                check(false, "wizard s12 rpc round-trip JSON parse failed for \(label)")
            }
        }

        // 10i. Permission tracker and Screen Recording relaunch hint visibility.
        var tracker = AppWizardPermissionTracker()
        check(!tracker.accessibilityDenied(granted: false), "wizard s12 perms: Accessibility starts unasked")
        check(!tracker.screenRecordingDenied(granted: false), "wizard s12 perms: Screen Recording starts unasked")
        check(!tracker.screenRecordingNeedsRelaunch(granted: false), "wizard s12 perms: no relaunch hint initially")

        tracker.noteRequested(.accessibility, grantedNow: false)
        check(tracker.accessibilityDenied(granted: false), "wizard s12 perms: ungranted Accessibility request marks denied -> Open Settings")
        tracker.noteRequested(.screenRecording, grantedNow: false)
        check(tracker.screenRecordingDenied(granted: false), "wizard s12 perms: ungranted Screen Recording request marks denied")
        check(!tracker.screenRecordingNeedsRelaunch(granted: false), "wizard s12 perms: relaunch hint waits until System Settings opened")

        tracker.noteOpenedSettings(.screenRecording)
        check(tracker.screenRecordingNeedsRelaunch(granted: false), "wizard s12 perms: opening Screen Recording Settings surfaces relaunch hint")
        check(!tracker.screenRecordingDenied(granted: false), "wizard s12 perms: relaunch state supersedes denied state")

        var permFacts = wizardHealthyFacts(desktopApps: true)
        permFacts.snapshot = wizardSnapshot(
            helper: .reachable(HelperHelloSummary(helperVersion: "0.1.0", accessibility: true, screenRecording: false, stopped: false)))
        permFacts.screenRecordingNeedsRelaunch = tracker.screenRecordingNeedsRelaunch(granted: false)
        let vmRelaunch = buildAppWizardViewModel(
            state: AppWizardSessionState(currentStep: .permissions), facts: permFacts, record: nil)
        if case .permissions(let p) = vmRelaunch.content {
            check(
                p.rows[1].status == .needsRelaunch && p.rows[1].action == .restartHelper
                    && p.rows[1].relaunchHint?.contains("Restart Browxai Desktop Helper") == true,
                "wizard s12 perms: Screen Recording row renders relaunch hint and Restart helper action")
        } else {
            check(false, "wizard s12 perms: expected permissions content")
        }

        tracker.noteHelperRestarted(screenRecordingGrantedNow: false)
        check(!tracker.screenRecordingNeedsRelaunch(granted: false) && tracker.screenRecordingDenied(granted: false), "wizard s12 perms: restart without grant returns to Open Settings")
        tracker.noteOpenedSettings(.screenRecording)
        tracker.noteHelperRestarted(screenRecordingGrantedNow: true)
        check(!tracker.screenRecordingNeedsRelaunch(granted: true) && !tracker.screenRecordingDenied(granted: true), "wizard s12 perms: restart with grant clears all flags")

        // 10j. Command-link install result wording (hash -r hint, recordResult refusal, no internal paths).
        let replacedMsg = formatWizardCommandLinkInstallResult(
            CommandLinkInstallResult(
                targetRefusal: nil,
                linkResult: .ok(outcome: .replaced, path: "/Users/ana/.local/bin/browxai"),
                recordResult: .written(
                    CommandLinkRecord(
                        linkPath: "/Users/ana/.local/bin/browxai",
                        target: "/Applications/Browxai.app/Contents/Resources/bin/browxai",
                        createdBy: .app,
                        updatedAt: "2026-12-06T10:00:00Z"))
            ),
            decision: .replace(dir: "/Users/ana/.local/bin", oldTarget: "/Users/ana/.browxai-runtime/bin/browxai"),
            home: "/Users/ana"
        )
        check(replacedMsg.contains("hash -r") && !replacedMsg.contains("/Users/"), "wizard s12 cmd: replace includes hash -r and no internal path")

        let recordFailMsg = formatWizardCommandLinkInstallResult(
            CommandLinkInstallResult(
                targetRefusal: nil,
                linkResult: .ok(outcome: .created, path: "/Users/ana/.local/bin/browxai"),
                recordResult: .refused(code: "untrusted-directory")
            ),
            decision: .link(reason: .linkHomeDirectory, dir: "/Users/ana/.local/bin"),
            home: "/Users/ana"
        )
        check(
            recordFailMsg.contains("uninstall record") && !recordFailMsg.contains("/Users/"),
            "wizard s12 cmd: surfaces recordResult refusal cleanly")

        let unsignedMsg = formatWizardCommandLinkInstallResult(
            CommandLinkInstallResult(targetRefusal: .signatureInvalid, linkResult: nil, recordResult: nil),
            decision: .link(reason: .linkHomeDirectory, dir: "/Users/ana/.local/bin"),
            home: "/Users/ana"
        )
        check(unsignedMsg.contains("signed Browxai.app"), "wizard s12 cmd: surfaces targetRefusal cleanly")

        // 10k. Daemon MCP initialize response parser.
        check(
            parseDaemonInitializeResponse(Data(#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05"}}"#.utf8)),
            "wizard s12 probe: accepts valid MCP initialize result")
        check(
            !parseDaemonInitializeResponse(Data(#"{"jsonrpc":"2.0","id":1,"error":{"code":-32600,"message":"bad"}}"#.utf8)),
            "wizard s12 probe: rejects JSON-RPC error")
        check(!parseDaemonInitializeResponse(Data("not json".utf8)), "wizard s12 probe: rejects malformed JSON")

        // 10l. Review Fix 1: inherited BROWX_CAPABILITIES=read narrowing preserved (reuses capabilityToggleNextList).
        let inheritedReadProp = evaluateWizardDesktopAppsToggle(
            currentSettingsData: nil,
            enableDesktopApps: true,
            inheritedCapabilities: ["read"]
        )
        check(
            inheritedReadProp.proposedSettings?.capabilities == ["read", "native-desktop"],
            "wizard s12 fix1: BROWX_CAPABILITIES=read + desktop on writes [read, native-desktop] only, got \(String(describing: inheritedReadProp.proposedSettings?.capabilities))")
        check(
            inheritedReadProp.decision.gate == .sheet
                && inheritedReadProp.decision.wideningChanges.map(\.id) == ["capabilities.enabled"],
            "wizard s12 fix1: gate reflects real diff on narrowed list")

        // Inherited human-gate (`self-approval`) is NOT copied into daemon-settings.json by toggling desktop apps.
        let inheritedGateProp = evaluateWizardDesktopAppsToggle(
            currentSettingsData: nil,
            enableDesktopApps: true,
            inheritedCapabilities: ["read", "self-approval"]
        )
        check(
            inheritedGateProp.proposedSettings?.capabilities == ["read", "native-desktop"],
            "wizard s12 fix1: inherited self-approval not copied into daemon-settings.json, got \(String(describing: inheritedGateProp.proposedSettings?.capabilities))")

        // Parity with Capabilities pane's prepareCapabilityChange on the same files.
        let inheritedFiles = CapabilityPaneFiles(
            settings: .absent,
            workspace: nil,
            config: nil,
            inheritedCapabilities: ["read"],
            configReadonly: false,
            live: .stopped
        )
        if case .success(let panePrepared) = prepareCapabilityChange(
            .toggle("native-desktop", on: true), files: inheritedFiles, busy: false, home: homeA
        ), case .turnOn(_, _, let paneSettings, _) = panePrepared.write {
            check(
                paneSettings?.capabilities == inheritedReadProp.proposedSettings?.capabilities,
                "wizard s12 fix1: wizard and Capabilities pane produce identical capability list")
        } else {
            check(false, "wizard s12 fix1: expected prepareCapabilityChange to succeed for inherited read")
        }

        // 10m. Review Fix 2a: two-step write updates user.capabilities in config.json + daemon-settings.json.
        let homeTwoStep = realBase + "/home-twostep"
        let supportParentTwoStep = homeTwoStep + "/Library/Application Support"
        let wsDir = homeTwoStep + "/.browxai"
        try? fm.createDirectory(atPath: supportParentTwoStep, withIntermediateDirectories: true)
        try? fm.createDirectory(atPath: wsDir, withIntermediateDirectories: true)
        chmod(homeTwoStep, 0o700)
        chmod(homeTwoStep + "/Library", 0o700)
        chmod(supportParentTwoStep, 0o700)
        chmod(wsDir, 0o700)
        let configPath = wsDir + "/config.json"
        let narrowUserConfig = Data(#"{"user":{"capabilities":["read","navigation","action","human"]}}"#.utf8)
        try? narrowUserConfig.write(to: URL(fileURLWithPath: configPath))
        let twoStepEnv: [String: String] = ["BROWX_WORKSPACE": wsDir]
        let filesBeforeTwoStep = readCapabilityPaneFiles(environment: twoStepEnv, home: homeTwoStep, live: .stopped)
        check(
            !wizardEffectiveDesktopAppsEnabled(from: filesBeforeTwoStep, home: homeTwoStep),
            "wizard s12 fix2a: effective native-desktop starts off when user.capabilities omits it")

        if case .success(let twoStepPlan) = prepareWizardDesktopAppsTwoStep(
            files: filesBeforeTwoStep, enableDesktopApps: true, home: homeTwoStep
        ) {
            check(twoStepPlan.savedListStep?.writes == true, "wizard s12 fix2a: step (i) updates user.capabilities")
            check(twoStepPlan.needsSettingsWrite, "wizard s12 fix2a: step (ii) writes daemon-settings.json")
            let twoStepOutcome = executeWizardDesktopAppsTwoStep(
                plan: twoStepPlan,
                home: homeTwoStep,
                now: now,
                restart: { "" },
                reread: { readCapabilityPaneFiles(environment: twoStepEnv, home: homeTwoStep, live: .stopped) }
            )
            if case .proceed = twoStepOutcome {
                let filesAfterTwoStep = readCapabilityPaneFiles(environment: twoStepEnv, home: homeTwoStep, live: .stopped)
                check(
                    wizardEffectiveDesktopAppsEnabled(from: filesAfterTwoStep, home: homeTwoStep),
                    "wizard s12 fix2a: effective set gains native-desktop after two-step write")
                var updatedFacts = wizardHealthyFacts(desktopApps: false)
                updatedFacts.capabilitiesEffective = wizardEffectiveCapabilities(from: filesAfterTwoStep, home: homeTwoStep)
                let confirm = wizardConfirmConsent(
                    state: AppWizardSessionState(currentStep: .consent, draft: AppWizardDraftState(desktopApps: true)),
                    facts: updatedFacts,
                    record: nil,
                    desktopApps: true,
                    outcome: twoStepOutcome,
                    at: "2026-12-06T10:00:00Z"
                )
                check(
                    confirm.state.currentStep == .permissions && confirm.effect.recordUpdate?.consent?.desktopApps == true,
                    "wizard s12 fix2a: records consent and advances to permissions once effective set includes native-desktop")
            } else {
                check(false, "wizard s12 fix2a: expected two-step write to proceed, got \(twoStepOutcome)")
            }
        } else {
            check(false, "wizard s12 fix2a: expected prepareWizardDesktopAppsTwoStep to succeed")
        }

        // Case (ii): daemon-settings.json ALREADY has native-desktop while user.capabilities lacks it.
        // Only step (i) writes config.json, effective set gains native-desktop, and wizard advances!
        try? narrowUserConfig.write(to: URL(fileURLWithPath: configPath))
        let filesAlreadyInSettings = readCapabilityPaneFiles(environment: twoStepEnv, home: homeTwoStep, live: .stopped)
        check(
            !wizardEffectiveDesktopAppsEnabled(from: filesAlreadyInSettings, home: homeTwoStep),
            "wizard s12 fix2a-ii: effective native-desktop off when only daemon-settings.json has it")
        if case .success(let stepOneOnlyPlan) = prepareWizardDesktopAppsTwoStep(
            files: filesAlreadyInSettings, enableDesktopApps: true, home: homeTwoStep
        ) {
            check(stepOneOnlyPlan.savedListStep?.writes == true && !stepOneOnlyPlan.needsSettingsWrite, "wizard s12 fix2a-ii: writes config.json only when settings already include native-desktop")
            let outcome = executeWizardDesktopAppsTwoStep(
                plan: stepOneOnlyPlan,
                home: homeTwoStep,
                now: now,
                restart: { "" },
                reread: { readCapabilityPaneFiles(environment: twoStepEnv, home: homeTwoStep, live: .stopped) }
            )
            if case .proceed = outcome {
                let after = readCapabilityPaneFiles(environment: twoStepEnv, home: homeTwoStep, live: .stopped)
                check(wizardEffectiveDesktopAppsEnabled(from: after, home: homeTwoStep), "wizard s12 fix2a-ii: effective set gains native-desktop")
            } else {
                check(false, "wizard s12 fix2a-ii: expected step-1-only write to proceed, got \(outcome)")
            }
        } else {
            check(false, "wizard s12 fix2a-ii: expected step-1-only plan to succeed")
        }

        // 10n. Review Fix 2b: blocked or ineffective toggle stays on consent, records no consent, does NOT advance.
        // (i) project.capabilities omits native-desktop -> refused before write.
        let homeBlocked = realBase + "/home-blocked"
        let blockedWs = homeBlocked + "/.browxai"
        try? fm.createDirectory(atPath: blockedWs, withIntermediateDirectories: true)
        let projectNarrow = Data(#"{"project":{"capabilities":["read","navigation","action","human"]}}"#.utf8)
        try? projectNarrow.write(to: URL(fileURLWithPath: blockedWs + "/config.json"))
        let projectFiles = readCapabilityPaneFiles(environment: ["BROWX_WORKSPACE": blockedWs], home: homeBlocked, live: .stopped)
        if case .failure(let refusal) = prepareWizardDesktopAppsTwoStep(
            files: projectFiles, enableDesktopApps: true, home: homeBlocked
        ) {
            check(!refusal.message.isEmpty, "wizard s12 fix2b-project: refuses when project.capabilities omits native-desktop")
        } else {
            check(false, "wizard s12 fix2b-project: must refuse when project.capabilities omits native-desktop")
        }

        // (ii) BROWX_CONFIG_READONLY=1 with user.capabilities omitting native-desktop -> refused before write.
        try? narrowUserConfig.write(to: URL(fileURLWithPath: blockedWs + "/config.json"))
        let readonlyFiles = readCapabilityPaneFiles(
            environment: ["BROWX_WORKSPACE": blockedWs, "BROWX_CONFIG_READONLY": "1"],
            home: homeBlocked,
            live: .stopped
        )
        if case .failure = prepareWizardDesktopAppsTwoStep(
            files: readonlyFiles, enableDesktopApps: true, home: homeBlocked
        ) {
            check(true, "wizard s12 fix2b-readonly: refuses when BROWX_CONFIG_READONLY blocks config.json update")
        } else {
            check(false, "wizard s12 fix2b-readonly: must refuse under BROWX_CONFIG_READONLY")
        }

        // (iii) File already holds native-desktop while live daemon lacks it (no config narrowing) -> refused!
        let filesAlreadyCeilingLiveOff = CapabilityPaneFiles(
            settings: .bytes(Data(#"{"version":1,"capabilities":["read","navigation","action","human","native-desktop"]}"#.utf8)),
            workspace: nil,
            config: nil,
            inheritedCapabilities: nil,
            configReadonly: false,
            live: .known(["read", "navigation", "action", "human"])
        )
        if case .failure = prepareWizardDesktopAppsTwoStep(
            files: filesAlreadyCeilingLiveOff, enableDesktopApps: true, home: homeBlocked
        ) {
            check(true, "wizard s12 fix2b-liveoff: refuses cleanly when file has native-desktop but live daemon does not")
        } else {
            check(false, "wizard s12 fix2b-liveoff: must refuse instead of silently recording consent")
        }

        // (iv) Post-write reread still reports effective set without native-desktop -> returns .failed,
        // stays on .consent, writes no consent record, does NOT advance to .permissions.
        let homeIneffective = realBase + "/home-ineffective"
        let supportParentIneffective = homeIneffective + "/Library/Application Support"
        try? fm.createDirectory(atPath: supportParentIneffective, withIntermediateDirectories: true)
        chmod(homeIneffective, 0o700)
        chmod(homeIneffective + "/Library", 0o700)
        chmod(supportParentIneffective, 0o700)
        let filesClean = readCapabilityPaneFiles(environment: [:], home: homeIneffective, live: .stopped)
        if case .success(let planIneffective) = prepareWizardDesktopAppsTwoStep(
            files: filesClean, enableDesktopApps: true, home: homeIneffective
        ) {
            let stillOffLive = CapabilityPaneFiles(
                settings: .bytes(planIneffective.proposal.proposedAfterBytes!),
                workspace: nil,
                config: nil,
                inheritedCapabilities: nil,
                configReadonly: false,
                live: .known(["read", "navigation", "action", "human"])
            )
            let outcomeIneffective = executeWizardDesktopAppsTwoStep(
                plan: planIneffective,
                home: homeIneffective,
                now: now,
                restart: { "" },
                reread: { stillOffLive }
            )
            if case .failed(let msg) = outcomeIneffective {
                check(msg.contains("still off"), "wizard s12 fix2b-reread: surfaces friendly message when effective set lacks native-desktop")
                let stay = wizardConfirmConsent(
                    state: AppWizardSessionState(currentStep: .consent, draft: AppWizardDraftState(desktopApps: true)),
                    facts: wizardHealthyFacts(desktopApps: false),
                    record: nil,
                    desktopApps: true,
                    outcome: outcomeIneffective,
                    at: "2026-12-06T10:00:00Z"
                )
                check(
                    stay.state.currentStep == .consent && stay.effect == AppWizardRecordEffect(),
                    "wizard s12 fix2b-reread: stays on consent with no consent recorded and no advance to permissions")
            } else {
                check(false, "wizard s12 fix2b-reread: must fail when effective set still lacks native-desktop")
            }
        } else {
            check(false, "wizard s12 fix2b-reread: expected plan to prepare cleanly")
        }

        // 10o. Review Fix 3: unmanaged helper restart clears Stop marker before returning.
        let markerDir = realBase + "/helper-marker"
        try? fm.createDirectory(atPath: markerDir, withIntermediateDirectories: true)
        let markerPath = markerDir + "/desktop-helper.stopped"
        var startedCalled = false
        let unmanagedMsg = restartDesktopHelperWithSeams(
            stopMarkerPath: markerPath,
            writeStopMarker: { writeDesktopHelperStopMarker(at: $0) },
            clearStopMarker: { clearDesktopHelperStopMarker(at: $0) },
            waitForStop: { false },
            startHelper: {
                startedCalled = true
                return "Helper started"
            }
        )
        check(!startedCalled, "wizard s12 fix3: unmanaged helper restart does not launch a second copy")
        check(!desktopHelperStopMarkerPresent(at: markerPath), "wizard s12 fix3: clears Stop marker on disk when unmanaged helper stays running")
        check(unmanagedMsg.contains("outside the app"), "wizard s12 fix3: returns friendly unmanaged-helper message")

        var managedStartCalled = false
        let managedMsg = restartDesktopHelperWithSeams(
            stopMarkerPath: markerPath,
            writeStopMarker: { writeDesktopHelperStopMarker(at: $0) },
            clearStopMarker: { clearDesktopHelperStopMarker(at: $0) },
            waitForStop: { true },
            startHelper: {
                managedStartCalled = true
                _ = clearDesktopHelperStopMarker(at: markerPath)
                return "Helper started"
            }
        )
        check(managedStartCalled && managedMsg == "Helper started", "wizard s12 fix3: managed helper restart proceeds to startHelper")

        // 10p. Review Fix 4: localized Spanish Example sheet and confirmation/refusal strings (zero English leakage).
        let esStringsPath = wizardRepoRoot().appendingPathComponent("macos/launcher/es.lproj/Localizable.strings").path
        if let rawEs = NSDictionary(contentsOfFile: esStringsPath) as? [String: String] {
            let esStrings = AppStrings.fromTable(rawEs)
            let esExample = buildWizardExampleSheetModel(strings: esStrings)
            check(esExample.badge == "Ejemplo", "wizard s12 fix4: Spanish Example badge, got \(esExample.badge)")
            check(esExample.windowTitle == "Ejemplo de aviso de aprobación", "wizard s12 fix4: Spanish window title")
            check(esExample.dismissTitle == "Cerrar ejemplo", "wizard s12 fix4: Spanish dismiss title")
            check(esExample.note == "Solo es un ejemplo. No se envía ni se guarda nada.", "wizard s12 fix4: Spanish note")
            check(esExample.sampleButtons == ["Rechazar", "Permitir"], "wizard s12 fix4: Spanish sample buttons")
            let esConfirm = wizardDesktopAppsConfirmationCopy(propOn, strings: esStrings)
            check(esConfirm.title == "¿Activar apps de escritorio?" && esConfirm.cancelTitle == "Cancelar", "wizard s12 fix4: Spanish confirm dialog copy")
            let esUnmanaged = restartDesktopHelperWithSeams(
                stopMarkerPath: markerPath,
                writeStopMarker: { writeDesktopHelperStopMarker(at: $0) },
                clearStopMarker: { clearDesktopHelperStopMarker(at: $0) },
                waitForStop: { false },
                startHelper: { "" },
                strings: esStrings
            )
            check(esUnmanaged.contains("fuera de la app") && !desktopHelperStopMarkerPresent(at: markerPath), "wizard s12 fix4: Spanish unmanaged restart message + cleared marker")
        } else {
            check(false, "wizard s12 fix4: could not load \(esStringsPath)")
        }
    }

    // MARK: - 11. S16 EN/ES localization across all wizard steps, command link, first-run, and Health

    static func checkWizardS16Localization() {
        let enTable = readStringsTable("macos/launcher/en.lproj/Localizable.strings")
        let esTable = readStringsTable("macos/launcher/es.lproj/Localizable.strings")
        let enStrings = AppStrings.fromTable(enTable)
        let esStrings = AppStrings.fromTable(esTable)
        let utc = TimeZone(identifier: "UTC")!

        // Language picker autonyms + localized "Follow system".
        check(
            AppWizardLanguageChoice.allCases.map { $0.label(strings: enStrings) } == ["Follow system", "English", "Español"],
            "wizard s16: EN language options")
        check(
            AppWizardLanguageChoice.allCases.map { $0.label(strings: esStrings) } == ["Seguir el sistema", "English", "Español"],
            "wizard s16: ES language options")

        // AppStrings.forLocaleCode resolves "en", "es", nil, and falls back safely for unknown codes.
        check(
            AppStrings.forLocaleCode("en").text("wizard.footer.continue") == "Continue",
            "wizard s16: forLocaleCode(en) resolves English")
        check(
            AppStrings.forLocaleCode("invalid").text("wizard.footer.continue") == "Continue",
            "wizard s16: forLocaleCode(unknown) falls back safely")

        var esCollected: [String] = []
        let fresh = wizardFreshFacts()
        let healthyDesktop = wizardHealthyFacts(desktopApps: true)
        let cliConsentRecord = SetupRecord(
            consent: SetupConsent(
                defaultsVersion: 1, desktopApps: true, stamp: SetupStamp(by: .cli, at: "2026-12-06T10:00:00Z"))
        )

        // Welcome step (ES)
        let esWelcome = buildAppWizardViewModel(
            state: AppWizardSessionState(currentStep: .welcome),
            facts: fresh,
            record: nil,
            timeZone: utc,
            strings: esStrings
        )
        check(esWelcome.currentStepTitle == "Bienvenida", "wizard s16: ES welcome step title")
        check(esWelcome.footer.positionText == "Paso 1 de 6", "wizard s16: ES footer position")
        check(esWelcome.footer.nextTitle == "Comenzar", "wizard s16: ES Get started button")
        check(esWelcome.footer.finishLaterTitle == "Terminar después", "wizard s16: ES Finish later button")
        if case .welcome(let w) = esWelcome.content {
            check(w.title == "Te damos la bienvenida a Browxai", "wizard s16: ES welcome title")
            check(w.summary.contains("herramientas de IA"), "wizard s16: ES welcome summary")
            check(w.updateDisclosure.contains("GitHub") && w.updateDisclosure.contains("Ajustes"), "wizard s16: ES update disclosure")
            esCollected += [w.title, w.summary, w.updateDisclosure]
        } else {
            check(false, "wizard s16: expected welcome content")
        }

        // Service step in all 4 states (ES)
        let esServiceStopped = buildAppWizardViewModel(
            state: AppWizardSessionState(currentStep: .service),
            facts: fresh,
            record: nil,
            timeZone: utc,
            strings: esStrings
        )
        check(esServiceStopped.footer.backTitle == "Atrás", "wizard s16: ES Back button")
        check(esServiceStopped.footer.skipTitle == "Omitir por ahora", "wizard s16: ES Skip button")
        check(esServiceStopped.footer.nextTitle == "Continuar", "wizard s16: ES Continue button")
        if case .service(let s) = esServiceStopped.content {
            check(s.title == "Servicio", "wizard s16: ES service title")
            check(s.statusLabel == "Detenido" && s.actionTitle == "Iniciar", "wizard s16: ES service stopped")
            esCollected += [s.title, s.statusLabel, s.detail ?? "", s.actionTitle ?? ""]
        }
        var approvalFacts = fresh
        approvalFacts.snapshot = wizardSnapshot(daemon: .stopped, loginItem: .requiresApproval, helper: .notRunning)
        if case .service(let s) = buildAppWizardViewModel(
            state: AppWizardSessionState(currentStep: .service), facts: approvalFacts, record: nil, timeZone: utc, strings: esStrings
        ).content {
            check(s.statusLabel == "Necesita tu aprobación" && s.actionTitle == "Abrir Ítems de inicio", "wizard s16: ES service approval")
            esCollected += [s.statusLabel, s.detail ?? "", s.actionTitle ?? ""]
        }
        var unresponsiveFacts = healthyDesktop
        unresponsiveFacts.serviceAnswering = false
        if case .service(let s) = buildAppWizardViewModel(
            state: AppWizardSessionState(currentStep: .service), facts: unresponsiveFacts, record: nil, timeZone: utc, strings: esStrings
        ).content {
            check(s.statusLabel == "No responde" && s.actionTitle == "Reiniciar", "wizard s16: ES service not responding")
            esCollected += [s.statusLabel, s.detail ?? "", s.actionTitle ?? ""]
        }
        if case .service(let s) = buildAppWizardViewModel(
            state: AppWizardSessionState(currentStep: .service), facts: healthyDesktop, record: nil, timeZone: utc, strings: esStrings
        ).content {
            check(s.statusLabel == "En marcha", "wizard s16: ES service running")
            esCollected += [s.statusLabel, s.detail ?? ""]
        }

        // Clients step (ES)
        if case .clients(let c) = buildAppWizardViewModel(
            state: AppWizardSessionState(currentStep: .clients), facts: healthyDesktop, record: nil, timeZone: utc, strings: esStrings
        ).content {
            check(c.title == "Conecta tu herramienta de IA", "wizard s16: ES clients title")
            check(c.terminalSnippets.allSatisfy { $0.subtitle == "Ejecuta esto una vez en Terminal." }, "wizard s16: ES snippet subtitle")
            esCollected += [c.title] + c.terminalSnippets.map(\.subtitle)
        }

        // Consent step with recorded CLI consent + Example prompt (ES)
        if case .consent(let c) = buildAppWizardViewModel(
            state: AppWizardSessionState(currentStep: .consent, showingExamplePrompt: true),
            facts: healthyDesktop,
            record: cliConsentRecord,
            timeZone: utc,
            strings: esStrings
        ).content {
            check(c.title == "Lo que pueden hacer los agentes", "wizard s16: ES consent title")
            check(c.recordedStatusLabel == "Hecho en la línea de comandos el 6 de diciembre", "wizard s16: ES recorded CLI consent date")
            check(c.approvalsSummaryLines.count == 2, "wizard s16: ES approvals summary lines")
            check(c.examplePrompt?.badge == "Ejemplo", "wizard s16: ES example badge")
            check(c.examplePrompt?.content.informative.contains("Notas") == true, "wizard s16: ES localized example sample app")
            esCollected += [c.title, c.defaultsSummary, c.recordedStatusLabel ?? ""] + c.approvalsSummaryLines
        }

        // Permissions step across helper states (ES)
        var permFacts = healthyDesktop
        permFacts.snapshot = wizardSnapshot(
            daemon: .running(pid: 42), loginItem: .enabled,
            helper: .reachable(HelperHelloSummary(helperVersion: "1.0.0", accessibility: false, screenRecording: false, stopped: false)))
        permFacts.accessibilityDenied = true
        permFacts.screenRecordingNeedsRelaunch = true
        if case .permissions(let p) = buildAppWizardViewModel(
            state: AppWizardSessionState(currentStep: .permissions), facts: permFacts, record: nil, timeZone: utc, strings: esStrings
        ).content {
            check(p.title == "Permisos de escritorio", "wizard s16: ES permissions title")
            check(p.rows.count == 2, "wizard s16: ES permissions rows count")
            check(p.rows[0].title == "Accesibilidad" && p.rows[0].actionTitle == "Abrir Ajustes", "wizard s16: ES Accessibility denied row")
            check(p.rows[1].title == "Grabación de pantalla" && p.rows[1].actionTitle == "Reiniciar asistente", "wizard s16: ES Screen Recording relaunch row")
            esCollected += [p.title, p.helperPromptSummary] + p.rows.flatMap { [$0.title, $0.statusLabel, $0.relaunchHint ?? "", $0.actionTitle ?? ""] }
        }

        // Command step + all 6 CommandLinkStepModel decisions (ES)
        let cmdHome = "/Users/ana"
        let cmdDecisions: [CommandLinkDecision] = [
            .alreadyLinked(dir: "/Users/ana/.local/bin"),
            .caskManaged,
            .link(reason: .linkHomeDirectory, dir: "/Users/ana/.local/bin"),
            .replace(dir: "/opt/homebrew/bin", oldTarget: "/old/Browxai.app/Contents/Resources/bin/browxai"),
            .shadowed(reason: .shadowedByFile, dir: "/usr/local/bin"),
            .noSafeDirectory(fallback: "/Users/ana/.local/bin", exportLine: commandLinkFallbackExportLine),
        ]
        for decision in cmdDecisions {
            let outcome = CommandLinkOutcome(decision: decision, entries: [])
            let stepModel = buildCommandLinkStepModel(outcome: outcome, home: cmdHome, usedFallbackPath: true, strings: esStrings)
            check(stepModel.title == "Usa browxai en Terminal", "wizard s16: ES command step title")
            esCollected += [stepModel.title, stepModel.summary, stepModel.detail ?? "", stepModel.primaryButtonTitle ?? "", stepModel.confirmationTitle ?? "", stepModel.confirmationBody ?? ""]
        }

        // Resume banner (ES)
        let savedEarly = SetupRecord(
            drafts: [.app: SetupDraft(step: .welcome)]
        )
        var progressed = healthyDesktop
        progressed.connectedClients = ["claude-desktop"]
        progressed.capabilitiesEffective = defaultCapabilityNames
        let esResumed = openAppWizard(facts: progressed, record: savedEarly, mode: .firstLaunch, timeZone: utc, strings: esStrings)
        check(
            esResumed.resumeNotice == "Retomado en el paso 4. Los pasos 1 a 3 están hechos.",
            "wizard s16: ES resume banner, got \(esResumed.resumeNotice ?? "nil")")
        esCollected.append(esResumed.resumeNotice ?? "")

        // Done step: Almost there + All set (ES)
        if case .done(let d) = buildAppWizardViewModel(
            state: AppWizardSessionState(currentStep: .done), facts: fresh, record: nil, timeZone: utc, strings: esStrings
        ).content {
            check(d.title == "Ya casi está" && d.finishButtonTitle == "Cerrar", "wizard s16: ES Almost there")
            check(d.reviewSetupTitle == "Revisar configuración", "wizard s16: ES Review setup")
            check(!d.openItems.isEmpty, "wizard s16: ES open items populated")
            esCollected += [d.title, d.subtitle, d.reviewSetupTitle, d.finishButtonTitle]
                + d.openItems.flatMap { [$0.title, $0.body, $0.actionTitle] }
        }
        let allDoneRecord = SetupRecord(
            consent: SetupConsent(
                defaultsVersion: 1, desktopApps: true, stamp: SetupStamp(by: .app, at: "2026-12-06T10:00:00Z"))
        )
        if case .done(let d) = buildAppWizardViewModel(
            state: AppWizardSessionState(currentStep: .done), facts: healthyDesktop, record: allDoneRecord, timeZone: utc, strings: esStrings
        ).content {
            check(d.title == "Todo listo" && d.finishButtonTitle == "Finalizar", "wizard s16: ES All set")
            esCollected += [d.title, d.subtitle, d.finishButtonTitle]
        }

        // First-run state + Health finding copy + Health fix titles (ES)
        let frFacts = FirstRunFacts(
            snapshot: fresh.snapshot, serviceAnswering: false, desktopAppsEnabled: false,
            connectedClients: [], commandOnPath: false, approvals: .waiting, approvalsEverReady: false)
        let esFirstRun = buildFirstRunState(facts: frFacts, record: nil, timeZone: utc, strings: esStrings)
        check(esFirstRun.headline == "Termina de configurar Browxai", "wizard s16: ES first-run headline")
        check(esFirstRun.progressLine == "Terminar configuración (paso 2 de 5)", "wizard s16: ES first-run progress line")
        check(esFirstRun.approvalsTitle == "Aprobaciones: listas al iniciar Browxai", "wizard s16: ES first-run approvals line")
        esCollected += [esFirstRun.headline ?? "", esFirstRun.progressLine ?? "", esFirstRun.approvalsTitle]
            + esFirstRun.steps.flatMap { [$0.title, $0.label] }

        for spec in doctorFindingSpecs {
            let esCopy = healthFindingCopy(for: spec.code, strings: esStrings)
            let enCopy = healthFindingCopy(for: spec.code, strings: enStrings)
            check(esCopy.title != spec.titleKey && esCopy.body != spec.bodyKey, "wizard s16: ES doctor finding \(spec.code) resolves")
            check(enCopy.title != spec.titleKey && enCopy.body != spec.bodyKey, "wizard s16: EN doctor finding \(spec.code) resolves")
            esCollected += [esCopy.title, esCopy.body]
        }
        for action in DoctorAppFixAction.allCases {
            let esFix = healthAppFixTitle(action, strings: esStrings)
            check(!esFix.isEmpty && !esFix.hasPrefix("health.fix."), "wizard s16: ES fix title for \(action.rawValue)")
            esCollected.append(esFix)
        }
        let esOverviewSetup = overviewHealthSummary(phase: .firstRun, findings: [], strings: esStrings)
        let esOverviewGood = overviewHealthSummary(phase: .setUp, findings: [], strings: esStrings)
        check(esOverviewSetup.text == "Terminar configuración" && esOverviewGood.text == "Todo en orden", "wizard s16: ES overview summaries")
        esCollected += [esOverviewSetup.text, esOverviewGood.text]

        // Verify zero raw keys, zero unfilled placeholders, zero em/en dashes across all ES strings.
        let emDash = "\u{2014}"
        let enDash = "\u{2013}"
        for text in esCollected where !text.isEmpty {
            check(!text.contains("{") && !text.contains("}"), "wizard s16: no unfilled placeholder in ES '\(text)'")
            check(!text.hasPrefix("wizard.") && !text.hasPrefix("first-run.") && !text.hasPrefix("health.") && !text.hasPrefix("doctor."),
                  "wizard s16: no raw catalog key in ES '\(text)'")
            check(!text.contains(emDash) && !text.contains(enDash), "wizard s16: no em/en dash in ES '\(text)'")
        }
    }

    // MARK: - 10. Copy hygiene across all wizard strings

    static func checkWizardCopyHygiene() {
        let emDash = "\u{2014}"
        let enDash = "\u{2013}"
        let facts = wizardFreshFacts()
        var texts: [String] = []
        for step in AppWizardStep.allCases {
            var f = facts
            if step == .permissions { f.capabilitiesEffective = defaultCapabilityNames + ["native-desktop"] }
            let st = AppWizardSessionState(currentStep: step, showingExamplePrompt: step == .consent)
            let vm = buildAppWizardViewModel(state: st, facts: f, record: nil)
            texts.append(vm.currentStepTitle)
            texts.append(vm.footer.positionText)
            texts.append(vm.footer.backTitle)
            texts.append(vm.footer.nextTitle)
            texts.append(vm.footer.skipTitle)
            texts.append(vm.footer.finishLaterTitle)
            switch vm.content {
            case .welcome(let w):
                texts += [w.title, w.summary, w.updateDisclosure] + w.languageOptions.map(\.label)
            case .service(let s):
                texts += [s.title, s.statusLabel]
                if let d = s.detail { texts.append(d) }
                if let a = s.actionTitle { texts.append(a) }
            case .clients(let c):
                texts.append(c.title)
            case .consent(let c):
                texts += [c.title, c.defaultsSummary] + c.approvalsSummaryLines
                if let ex = c.examplePrompt {
                    texts += [ex.badge, ex.note, ex.content.title, ex.content.informative] + ex.content.buttons
                }
            case .permissions(let p):
                texts += [p.title, p.helperPromptSummary] + p.rows.flatMap { [$0.title, $0.statusLabel] }
            case .command(let c):
                texts += [c.title, c.headline, c.statusLabel]
                if let t = c.targetDescription { texts.append(t) }
            case .done(let d):
                texts += [d.title, d.subtitle, d.reviewSetupTitle, d.finishButtonTitle]
                texts += d.openItems.flatMap { [$0.title, $0.body, $0.actionTitle] }
            }
        }
        let contrastCloser = "rather" + " than"
        for text in texts {
            check(!text.contains(emDash) && !text.contains(enDash), "wizard copy: no em/en dash in '\(text)'")
            check(!text.contains("/Users/") && !text.contains("BROWX_"), "wizard copy: no internal path or env var in '\(text)'")
            check(!text.lowercased().contains(contrastCloser), "wizard copy: no banned contrast closer in '\(text)'")
        }
    }
}
