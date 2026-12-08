// Pure model for the launcher handoff (RFC 0020 option B): how `browxai-launcher
// run` turns the app-owned settings file into the daemon's environment. No file
// access; main.swift reads the file with `readDaemonSettings` and calls in here.
//
// Rules this file encodes:
// - Only four variables change: BROWX_CAPABILITIES, BROWX_DESKTOP_APPS,
//   BROWX_DESKTOP_APP and BROWX_DESKTOP_AX_TREE_APPS. Everything else the
//   launcher passes stays as it was.
// - A key the file sets replaces the inherited variable (section 9 Q3). A key the
//   file leaves out passes the inherited variable on. The desktop list, its
//   default and its web accessibility tree list travel together: a file that
//   sets `desktopApps` owns all three.
// - A file that is invalid or unreadable fails closed (Q4): the default
//   capability set and no desktop app, whatever was inherited.
// - A capability `parseDaemonSettings` refuses never reaches the daemon, so the
//   needs-setup capabilities (credentials, captcha, native-secrets,
//   operator-channel, live-view) stay environment-only. The check runs again here
//   on the parsed list. self-approval and human-gate-override pass: the pane
//   writes them only after owner authentication, and a same-user write to the
//   file is outside the boundary, as for every input the launcher reads.

import Foundation

let capabilitiesEnvKey = "BROWX_CAPABILITIES"
let desktopAppsEnvKey = "BROWX_DESKTOP_APPS"
let desktopAppEnvKey = "BROWX_DESKTOP_APP"
let desktopAxTreeAppsEnvKey = "BROWX_DESKTOP_AX_TREE_APPS"

/// What the launcher does with the settings file at one daemon start.
enum DaemonSettingsHandoff: Equatable {
    /// No file: the inherited environment passes on unchanged.
    case noFile
    case apply(DaemonSettings)
    /// Invalid or unreadable: start with the default set and no desktop app.
    /// `code` is a stable reason for the log, never a value from the file.
    case failClosed(code: String)
}

func daemonSettingsHandoff(_ state: DaemonSettingsState) -> DaemonSettingsHandoff {
    switch state {
    case .absent: return .noFile
    case .unreadable: return .failClosed(code: "unreadable")
    case .invalid(let error): return .failClosed(code: error.code)
    case .valid(let settings):
        // Parsed settings only hold offered names and valid ids. Checked again so
        // a future parser change cannot widen what the daemon receives.
        if let caps = settings.capabilities,
            caps.isEmpty || caps.contains(where: { capabilityTier($0)?.offeredInPane != true })
        {
            return .failClosed(code: "capability-not-offered")
        }
        if let apps = settings.desktopApps,
            apps.count > maxDesktopApps || validateDesktopEntries(apps).contains(where: { $0 != .valid })
        {
            return .failClosed(code: "invalid-bundle-id")
        }
        if let app = settings.desktopApp,
            !(settings.desktopApps ?? []).contains(where: { sameBundleId($0, app) })
        {
            return .failClosed(code: "default-not-listed")
        }
        if let treeApps = settings.axTreeApps {
            if validateDesktopEntries(treeApps).contains(where: { $0 != .valid }) {
                return .failClosed(code: "invalid-bundle-id")
            }
            let listed = settings.desktopApps ?? []
            if treeApps.contains(where: { entry in !listed.contains(where: { sameBundleId($0, entry) }) }) {
                return .failClosed(code: "ax-tree-app-not-listed")
            }
        }
        return .apply(settings)
    }
}

/// The daemon's environment after the handoff. `environment` is what the launcher
/// would pass without a settings file.
func applyDaemonSettingsHandoff(_ handoff: DaemonSettingsHandoff, to environment: [String: String]) -> [String: String] {
    var out = environment
    switch handoff {
    case .noFile:
        break
    case .apply(let settings):
        if let caps = settings.capabilities {
            out[capabilitiesEnvKey] = caps.joined(separator: ",")
        }
        if let apps = settings.desktopApps {
            out.removeValue(forKey: desktopAppEnvKey)
            out.removeValue(forKey: desktopAxTreeAppsEnvKey)
            if apps.isEmpty {
                out.removeValue(forKey: desktopAppsEnvKey)
            } else {
                out[desktopAppsEnvKey] = apps.joined(separator: ",")
                if let app = settings.desktopApp { out[desktopAppEnvKey] = app }
                if let treeApps = settings.axTreeApps, !treeApps.isEmpty {
                    out[desktopAxTreeAppsEnvKey] = treeApps.joined(separator: ",")
                }
            }
        } else if settings.axTreeApps != nil {
            out.removeValue(forKey: desktopAxTreeAppsEnvKey)
        }
    case .failClosed:
        out[capabilitiesEnvKey] = defaultCapabilityNames.joined(separator: ",")
        out.removeValue(forKey: desktopAppsEnvKey)
        out.removeValue(forKey: desktopAppEnvKey)
        out.removeValue(forKey: desktopAxTreeAppsEnvKey)
    }
    return out
}

/// The line the launcher writes to its log, or nil when nothing needs saying. It
/// names the reason code and the file, never a capability or bundle id from it.
func daemonSettingsHandoffLogLine(_ handoff: DaemonSettingsHandoff) -> String? {
    switch handoff {
    case .noFile, .apply: return nil
    case .failClosed(let code):
        return "the settings file ~/\(daemonSettingsRelativePath) cannot be used (\(code)). "
            + "The daemon starts with the default capabilities and no desktop app until it is fixed."
    }
}
