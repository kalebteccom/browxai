// Runs a confirmed Capabilities pane change end to end: the writes in their
// fixed order (status-capability-toggle-model.swift), the daemon restart, and
// for a switch the live re-probe its result line depends on. Blocking: call off
// the main thread. The restart, the live probe and the re-read are injected, so
// status-model-check.swift drives the whole run against a temp home with fakes
// for the daemon and launchctl.

import Foundation

/// Run the writes of `write` in order. Turning a capability on runs step (i),
/// then step (ii) only when step (i) did not refuse.
func performCapabilityWriteSteps(
    _ write: CapabilityPaneWrite, home: String = NSHomeDirectory(), now: Date = Date()
) -> CapabilityWriteSteps {
    switch write {
    case .settingsFile(let settings, let expected):
        return CapabilityWriteSteps(savedList: nil, settings: writeDaemonSettings(settings, expected: expected, home: home, now: now))
    case .removeSavedList(let workspace, let ceiling, let configReadonly, let expected):
        return CapabilityWriteSteps(
            savedList: repairSavedCapabilities(
                workspace: workspace, ceiling: ceiling, mode: .removeList, configReadonly: configReadonly,
                expected: expected, home: home, now: now),
            settings: nil)
    case .turnOn(let name, let savedList, let settings, let expected):
        var steps = CapabilityWriteSteps()
        switch savedList {
        case .addName(let workspace, let configReadonly, let bytes):
            // Exactly this one name: the ceiling handed to addMissing is [name].
            let result = repairSavedCapabilities(
                workspace: workspace, ceiling: [name], mode: .addMissing, configReadonly: configReadonly,
                expected: bytes, home: home, now: now)
            steps.savedList = result
            if case .refused = result { return steps }
        case .keep(let workspace, let shown):
            if let workspace = workspace {
                let label = abbreviateHomePath(workspace + "/config.json", homeDirectory: home)
                if readCapabilityFile(path: workspace + "/config.json", home: home) != shown {
                    steps.savedList = .refused(savedListChangedMessage(configLabel: label))
                    steps.savedListCheckFailed = true
                    return steps
                }
            }
        }
        if let settings = settings {
            steps.settings = writeDaemonSettings(settings, expected: expected, home: home, now: now)
        }
        return steps
    }
}

/// Run one confirmed change and say how it ended. `restart` runs only when a
/// file changed and the change restarts the daemon. `probeLive` and `reread` run
/// only for a switch, after a restart that reported success: the line follows
/// the live set the daemon reports then, never the write alone.
func runConfirmedCapabilityChange(
    _ prepared: PreparedCapabilityChange, home: String = NSHomeDirectory(), now: Date = Date(),
    restart: () -> String,
    probeLive: () -> LiveCapabilities,
    reread: (LiveCapabilities) -> CapabilityPaneFiles
) -> CapabilityChangeReport {
    let steps = performCapabilityWriteSteps(prepared.write, home: home, now: now)
    let combined = steps.combined
    guard let target = prepared.target else {
        let restartLine = capabilityWriteNeedsRestart(combined, prepared: prepared) ? restart() : nil
        let line = capabilityWriteMessage(combined, write: prepared.write, restartLine: restartLine)
        let warns: Bool = {
            if case .refused = combined { return true }
            return restartLine.map { $0 != daemonRestartedLine } ?? false
        }()
        return CapabilityChangeReport(line: line, warns: warns)
    }
    if let failure = capabilitySwitchWriteFailure(target, steps: steps) { return failure }
    guard steps.wroteSomething else {
        return CapabilityChangeReport(line: capabilityWriteMessage(.unchanged, write: prepared.write), warns: false)
    }
    guard prepared.restartsDaemon else {
        return CapabilityChangeReport(line: capabilityWriteMessage(combined, write: prepared.write), warns: false)
    }
    let restartLine = restart()
    guard restartLine == daemonRestartedLine else {
        return CapabilityChangeReport(
            line: capabilityWriteMessage(combined, write: prepared.write, restartLine: restartLine), warns: true)
    }
    let live = probeLive()
    return capabilitySwitchResult(target, live: live, files: reread(live), home: home)
}
