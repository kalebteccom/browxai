// Pure model for the capability and desktop app settings the companion window
// reads (RFC 0020). No AppKit and no writes.
//
// Two files feed it:
//   - the app-owned settings file (`daemon-settings.json` in the app's support
//     directory). The launcher turns it into the daemon's BROWX_CAPABILITIES,
//     BROWX_DESKTOP_APPS, BROWX_DESKTOP_APP and BROWX_DESKTOP_AX_TREE_APPS, so
//     it sets the ceiling.
//   - the workspace `config.json`, whose `user` and `project` capability lists can
//     only narrow that ceiling.
//
// The tables here copy TypeScript facts for display and validation only.
// Enforcement stays in the daemon. Each table is checked against a golden file
// under test/fixtures/app-settings/ by a TypeScript unit test (in CI) and by
// status-model-check.swift (local), so a copy cannot drift silently.

import Foundation

// MARK: - Capabilities

/// How the pane groups a capability and whether it offers a toggle for it.
enum CapabilityTier: String, CaseIterable, Equatable {
    /// On by default. Turning one off narrows every agent.
    case standardDefault = "default"
    /// Off by default, reach stays inside the browser and the workspace.
    case standard
    /// Off by default and loud-warned: reach beyond the page.
    case highReach
    /// Removes a check that asks the person. Offered in the pane, and turning one
    /// on asks the Mac's owner to authenticate before anything is saved.
    case humanGate
    /// Needs another env setting to work. Never offered in the pane.
    case needsSetup

    var offeredInPane: Bool { self != .needsSetup }

    /// Turning a capability of this tier on needs owner authentication
    /// (status-owner-auth-model.swift). Turning it off never does.
    var turningOnNeedsOwnerAuthentication: Bool { self == .humanGate }
}

/// Every capability in `ALL_CAPABILITIES` order (src/util/capabilities.ts), with its tier.
let capabilityTierTable: [(name: String, tier: CapabilityTier)] = [
    ("read", .standardDefault),
    ("navigation", .standardDefault),
    ("action", .standardDefault),
    ("human", .standardDefault),
    ("eval", .highReach),
    ("byob-attach", .highReach),
    ("file-io", .standard),
    ("network-body", .highReach),
    ("clipboard", .standard),
    ("secrets", .highReach),
    ("extensions", .highReach),
    ("stealth", .standard),
    ("captcha", .needsSetup),
    ("credentials", .needsSetup),
    ("device-emulation", .standard),
    ("diagnostics", .standard),
    ("canvas", .standard),
    ("replay", .standard),
    ("native-device", .highReach),
    ("native-desktop", .highReach),
    ("native-secrets", .needsSetup),
    ("self-approval", .humanGate),
    ("human-gate-override", .humanGate),
    ("operator-channel", .needsSetup),
    ("live-view", .needsSetup),
]

/// `DEFAULT_CAPABILITIES`: the set a server runs with when nothing sets BROWX_CAPABILITIES.
let defaultCapabilityNames: [String] = ["read", "navigation", "action", "human"]

/// `RETIRED_CAPABILITIES` keys. The daemon accepts and ignores them; the settings file refuses them.
let retiredCapabilityNames: [String] = ["unstable"]

func capabilityTier(_ name: String) -> CapabilityTier? {
    capabilityTierTable.first(where: { $0.name == name })?.tier
}

// MARK: - Bundle ids

/// Browxai's own app and its desktop helper. A desktop session never targets them
/// (`desktop-app-self` in desktop-app-policy.ts), so the pane refuses to list them.
let browxaiSelfBundleIds: [String] = [pinnedAppBundleID, desktopHelperExpectedBundleID]

/// The TypeScript `BUNDLE_ID` rule in desktop-identity.ts: at least two dot-separated
/// labels of ASCII letters, digits and dashes. The string is taken as it is; the
/// daemon trims surrounding space, the settings file must not carry any.
func isValidBundleId(_ raw: String) -> Bool {
    let labels = raw.split(separator: ".", omittingEmptySubsequences: false)
    guard labels.count >= 2 else { return false }
    for label in labels {
        if label.isEmpty { return false }
        for scalar in label.unicodeScalars {
            let v = scalar.value
            let ok = (v >= 0x30 && v <= 0x39) || (v >= 0x41 && v <= 0x5A) || (v >= 0x61 && v <= 0x7A) || v == 0x2D
            if !ok { return false }
        }
    }
    return true
}

/// Bundle ids compare without regard to case, as macOS and the daemon compare them.
func sameBundleId(_ a: String, _ b: String) -> Bool {
    a.lowercased() == b.lowercased()
}

func isBrowxaiSelfBundleId(_ id: String) -> Bool {
    browxaiSelfBundleIds.contains(where: { sameBundleId($0, id) })
}

/// The macOS high-reach table in desktop-high-reach.ts, in its category order.
let desktopHighReachMacos: [(category: String, ids: [String])] = [
    ("terminal", [
        "com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable",
        "net.kovidgoyal.kitty", "org.alacritty", "com.github.wez.wezterm",
    ]),
    ("script-editor", ["com.apple.ScriptEditor2", "com.apple.Automator", "com.apple.shortcuts"]),
    ("browser", [
        "com.apple.Safari", "com.google.Chrome", "org.mozilla.firefox",
        "com.microsoft.edgemac", "com.brave.Browser", "org.chromium.Chromium", "company.thebrowser.Browser",
    ]),
    ("password-manager", [
        "com.apple.keychainaccess", "com.apple.Passwords", "com.1password.1password", "com.bitwarden.desktop",
    ]),
    ("system-settings", ["com.apple.ActivityMonitor"]),
    ("installer", ["com.apple.installer", "com.apple.AppStore", "com.apple.DiskUtility"]),
    ("remote-access", [
        "com.apple.ScreenSharing", "com.apple.RemoteDesktop", "com.teamviewer.TeamViewer", "com.microsoft.rdc.macos",
    ]),
    ("security", ["com.apple.DirectoryUtility", "com.apple.Console"]),
    ("file-manager", ["com.apple.finder"]),
]

func desktopHighReachCategory(_ bundleId: String) -> String? {
    desktopHighReachMacos.first(where: { row in row.ids.contains(where: { sameBundleId($0, bundleId) }) })?.category
}

// MARK: - JSON helpers

/// JSON as the daemon's JSON.parse accepts it. JSONSerialization alone is looser
/// (it takes a trailing comma), so the bytes pass a strict RFC 8259 syntax check
/// first. That check also refuses a byte order mark, as JSON.parse does.
func parseJSONValue(_ data: Data) -> Any? {
    guard isStrictJSON(data) else { return nil }
    return try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
}

/// RFC 8259 syntax only: one value with optional whitespace around it. Nesting
/// deeper than `maxDepth` is refused.
func isStrictJSON(_ data: Data, maxDepth: Int = 256) -> Bool {
    let bytes = [UInt8](data)
    var i = 0
    func skipSpace() {
        while i < bytes.count, [0x20, 0x09, 0x0A, 0x0D].contains(bytes[i]) { i += 1 }
    }
    func literal(_ word: String) -> Bool {
        let w = Array(word.utf8)
        guard i + w.count <= bytes.count, Array(bytes[i..<(i + w.count)]) == w else { return false }
        i += w.count
        return true
    }
    func digits() -> Int {
        let start = i
        while i < bytes.count, bytes[i] >= 0x30, bytes[i] <= 0x39 { i += 1 }
        return i - start
    }
    func number() -> Bool {
        if bytes[i] == 0x2D { i += 1 }
        guard i < bytes.count else { return false }
        if bytes[i] == 0x30 { i += 1 } else if digits() == 0 { return false }
        if i < bytes.count, bytes[i] == 0x2E {
            i += 1
            if digits() == 0 { return false }
        }
        if i < bytes.count, bytes[i] == 0x65 || bytes[i] == 0x45 {
            i += 1
            if i < bytes.count, bytes[i] == 0x2B || bytes[i] == 0x2D { i += 1 }
            if digits() == 0 { return false }
        }
        return true
    }
    func string() -> Bool {
        i += 1
        while i < bytes.count {
            let b = bytes[i]
            if b == 0x22 { i += 1; return true }
            if b < 0x20 { return false }
            if b == 0x5C {
                i += 1
                guard i < bytes.count else { return false }
                let e = bytes[i]
                if e == 0x75 {
                    for k in 1...4 {
                        guard i + k < bytes.count, let _ = Int(String(UnicodeScalar(bytes[i + k])), radix: 16) else { return false }
                    }
                    i += 5
                    continue
                }
                guard [0x22, 0x5C, 0x2F, 0x62, 0x66, 0x6E, 0x72, 0x74].contains(e) else { return false }
            }
            i += 1
        }
        return false
    }
    func value(_ depth: Int) -> Bool {
        skipSpace()
        guard i < bytes.count, depth <= maxDepth else { return false }
        switch bytes[i] {
        case 0x7B, 0x5B:
            let close: UInt8 = bytes[i] == 0x7B ? 0x7D : 0x5D
            let isObject = close == 0x7D
            i += 1
            skipSpace()
            if i < bytes.count, bytes[i] == close { i += 1; return true }
            while true {
                if isObject {
                    skipSpace()
                    guard i < bytes.count, bytes[i] == 0x22, string() else { return false }
                    skipSpace()
                    guard i < bytes.count, bytes[i] == 0x3A else { return false }
                    i += 1
                }
                guard value(depth + 1) else { return false }
                skipSpace()
                guard i < bytes.count else { return false }
                if bytes[i] == close { i += 1; return true }
                guard bytes[i] == 0x2C else { return false }
                i += 1
            }
        case 0x22: return string()
        case 0x74: return literal("true")
        case 0x66: return literal("false")
        case 0x6E: return literal("null")
        default: return number()
        }
    }
    guard value(0) else { return false }
    skipSpace()
    return i == bytes.count
}

/// JSONSerialization hands back booleans as NSNumber; this tells them apart.
func isJSONBool(_ value: Any) -> Bool {
    guard let n = value as? NSNumber else { return false }
    return CFGetTypeID(n) == CFBooleanGetTypeID()
}

/// A JSON list of strings, or nil when the value is anything else.
private func jsonStringList(_ value: Any) -> [String]? {
    guard let list = value as? [Any] else { return nil }
    var out: [String] = []
    for item in list {
        guard !isJSONBool(item), !(item is NSNumber), let s = item as? String else { return nil }
        out.append(s)
    }
    return out
}

func jsonString(_ value: Any) -> String? {
    if isJSONBool(value) || value is NSNumber { return nil }
    return value as? String
}

// MARK: - The app-owned settings file

let daemonSettingsFileName = "daemon-settings.json"
/// Relative to the home directory. `Browxai` is the launcher's `appSupportDirName`.
let daemonSettingsRelativePath = "Library/Application Support/Browxai/" + daemonSettingsFileName
let daemonSettingsVersion = 1
let maxDesktopApps = 64

/// What the file asks the launcher to set. A nil field sets nothing.
struct DaemonSettings: Equatable {
    var capabilities: [String]?
    var desktopApps: [String]?
    var desktopApp: String?
    var axTreeApps: [String]?
}

enum DaemonSettingsError: Error, Equatable {
    case invalidJSON
    case rootNotObject
    case unknownKey(String)
    case unsupportedVersion
    case wrongType(String)
    case emptyCapabilities
    case unknownCapability(String)
    /// A capability the pane never offers: it needs another env setting the file
    /// cannot carry (operator-channel without its socket and token stops the daemon
    /// at start).
    case capabilityNotOffered(String)
    case retiredCapability(String)
    case duplicateCapability(String)
    case invalidBundleId(String)
    case duplicateApp(String)
    case selfApp(String)
    case tooManyApps(Int)
    case defaultNotListed(String)
    case noDefaultApp
    case axTreeAppNotListed(String)

    /// Stable code, as the golden file spells it.
    var code: String {
        switch self {
        case .invalidJSON: return "invalid-json"
        case .rootNotObject: return "root-not-object"
        case .unknownKey: return "unknown-key"
        case .unsupportedVersion: return "unsupported-version"
        case .wrongType: return "wrong-type"
        case .emptyCapabilities: return "empty-capabilities"
        case .unknownCapability: return "unknown-capability"
        case .capabilityNotOffered: return "capability-not-offered"
        case .retiredCapability: return "retired-capability"
        case .duplicateCapability: return "duplicate-capability"
        case .invalidBundleId: return "invalid-bundle-id"
        case .duplicateApp: return "duplicate-app"
        case .selfApp: return "self-app"
        case .tooManyApps: return "too-many-apps"
        case .defaultNotListed: return "default-not-listed"
        case .noDefaultApp: return "no-default-app"
        case .axTreeAppNotListed: return "ax-tree-app-not-listed"
        }
    }

    /// The key or value the error names, when it names one.
    var detail: String? {
        switch self {
        case .unknownKey(let s), .wrongType(let s), .unknownCapability(let s), .capabilityNotOffered(let s), .retiredCapability(let s),
            .duplicateCapability(let s), .invalidBundleId(let s), .duplicateApp(let s), .selfApp(let s),
            .defaultNotListed(let s), .axTreeAppNotListed(let s):
            return s
        case .tooManyApps(let n):
            return String(n)
        case .invalidJSON, .rootNotObject, .unsupportedVersion, .emptyCapabilities, .noDefaultApp:
            return nil
        }
    }

    var message: String {
        switch self {
        case .invalidJSON: return "The Browxai settings file is not valid JSON."
        case .rootNotObject: return "The Browxai settings file does not hold a JSON object."
        case .unknownKey(let k): return "The Browxai settings file has a key Browxai does not know: \(k)."
        case .unsupportedVersion: return "The Browxai settings file is from another version of Browxai."
        case .wrongType(let k): return "\(k) in the Browxai settings file has the wrong type."
        case .emptyCapabilities: return "The Browxai settings file turns every capability off."
        case .unknownCapability(let c): return "\(c) is not a capability."
        case .capabilityNotOffered(let c): return "\(c) is set in the environment only, never in the Browxai settings file."
        case .retiredCapability(let c): return "\(c) is a retired capability."
        case .duplicateCapability(let c): return "\(c) is listed twice."
        case .invalidBundleId(let id): return "\(id) is not a bundle id."
        case .duplicateApp(let id): return "\(id) is listed twice."
        case .selfApp: return "Browxai cannot control itself."
        case .tooManyApps(let n): return "\(n) apps are listed, and at most \(maxDesktopApps) are allowed."
        case .defaultNotListed(let id): return "The default app \(id) is not on the app list."
        case .noDefaultApp: return "Pick the app sessions open on by default."
        case .axTreeAppNotListed(let id): return "The web accessibility tree app \(id) is not on the app list."
        }
    }
}

/// Per-entry state of a desktop app list, in the editor's terms.
enum DesktopEntryValidation: Equatable {
    case valid
    case notBundleId
    case duplicate
    case selfApp
}

/// Validate each entry in order. A later entry equal to an earlier one, without
/// regard to case, is the duplicate.
func validateDesktopEntries(_ entries: [String]) -> [DesktopEntryValidation] {
    var seen: [String] = []
    return entries.map { entry in
        guard isValidBundleId(entry) else { return .notBundleId }
        if isBrowxaiSelfBundleId(entry) { return .selfApp }
        if seen.contains(where: { sameBundleId($0, entry) }) { return .duplicate }
        seen.append(entry)
        return .valid
    }
}

private let daemonSettingsKeys: Set<String> = [
    "version", "capabilities", "desktopApps", "desktopApp", "axTreeApps",
]

/// Parse and validate the settings file. The launcher runs the same check before it
/// uses the file, so the daemon never sees a value this refuses.
func parseDaemonSettings(_ data: Data) -> Result<DaemonSettings, DaemonSettingsError> {
    guard let value = parseJSONValue(data) else { return .failure(.invalidJSON) }
    guard let root = value as? [String: Any] else { return .failure(.rootNotObject) }
    if let unknown = root.keys.sorted().first(where: { !daemonSettingsKeys.contains($0) }) {
        return .failure(.unknownKey(unknown))
    }
    guard let version = root["version"] as? NSNumber, !isJSONBool(version),
        version.doubleValue == Double(daemonSettingsVersion)
    else { return .failure(.unsupportedVersion) }

    var settings = DaemonSettings()
    if let raw = root["capabilities"] {
        guard let list = jsonStringList(raw) else { return .failure(.wrongType("capabilities")) }
        if list.isEmpty { return .failure(.emptyCapabilities) }
        var seen = Set<String>()
        for name in list {
            if retiredCapabilityNames.contains(name) { return .failure(.retiredCapability(name)) }
            guard let tier = capabilityTier(name) else { return .failure(.unknownCapability(name)) }
            if !tier.offeredInPane { return .failure(.capabilityNotOffered(name)) }
            if !seen.insert(name).inserted { return .failure(.duplicateCapability(name)) }
        }
        settings.capabilities = list
    }
    if let raw = root["desktopApps"] {
        guard let list = jsonStringList(raw) else { return .failure(.wrongType("desktopApps")) }
        for (entry, state) in zip(list, validateDesktopEntries(list)) {
            switch state {
            case .valid: continue
            case .notBundleId: return .failure(.invalidBundleId(entry))
            case .selfApp: return .failure(.selfApp(entry))
            case .duplicate: return .failure(.duplicateApp(entry))
            }
        }
        if list.count > maxDesktopApps { return .failure(.tooManyApps(list.count)) }
        settings.desktopApps = list
    }
    if let raw = root["desktopApp"] {
        guard let app = jsonString(raw) else { return .failure(.wrongType("desktopApp")) }
        guard isValidBundleId(app) else { return .failure(.invalidBundleId(app)) }
        if isBrowxaiSelfBundleId(app) { return .failure(.selfApp(app)) }
        guard (settings.desktopApps ?? []).contains(where: { sameBundleId($0, app) }) else {
            return .failure(.defaultNotListed(app))
        }
        settings.desktopApp = app
    } else if (settings.desktopApps?.count ?? 0) > 1 {
        return .failure(.noDefaultApp)
    }
    if let raw = root["axTreeApps"] {
        guard let list = jsonStringList(raw) else { return .failure(.wrongType("axTreeApps")) }
        for (entry, state) in zip(list, validateDesktopEntries(list)) {
            switch state {
            case .valid: continue
            case .notBundleId: return .failure(.invalidBundleId(entry))
            case .selfApp: return .failure(.selfApp(entry))
            case .duplicate: return .failure(.duplicateApp(entry))
            }
        }
        for entry in list {
            guard (settings.desktopApps ?? []).contains(where: { sameBundleId($0, entry) }) else {
                return .failure(.axTreeAppNotListed(entry))
            }
        }
        settings.axTreeApps = list
    }
    return .success(settings)
}

// MARK: - The workspace config.json

/// The `capabilities` lists saved in `config.json`. Nil when the section or the key is absent.
struct SavedCapabilityLists: Equatable {
    var user: [String]?
    var project: [String]?

    /// The list the daemon merges: `project` wins over `user` when both are set.
    var winning: (scope: String, list: [String])? {
        if let p = project { return ("project", p) }
        if let u = user { return ("user", u) }
        return nil
    }
}

/// Why `config.json` is malformed, as `parsePersisted()` in config-store.ts decides.
/// The daemon will not start on such a file.
enum ConfigShapeError: Error, Equatable {
    case invalidJSON
    case rootNotObject
    case scopeNotObject(String)
    case listNotStrings(String)
    case badMode(String)

    var code: String {
        switch self {
        case .invalidJSON: return "invalid-json"
        case .rootNotObject: return "root-not-object"
        case .scopeNotObject: return "scope-not-object"
        case .listNotStrings: return "list-not-strings"
        case .badMode: return "bad-mode"
        }
    }

    var location: String? {
        switch self {
        case .scopeNotObject(let w), .listNotStrings(let w), .badMode(let w): return w
        case .invalidJSON, .rootNotObject: return nil
        }
    }
}

/// `LIST_KEYS` in config-store.ts.
let configListKeys: [String] = [
    "testAttributes", "capabilities", "confirmRequired", "allowedOrigins", "blockedOrigins",
    "hideOverlaySelectors", "plugins",
]

/// `TOOL_LIST_MODES`, `TOOL_PROFILES` and `CHROMIUM_SANDBOX_MODES`, in that key order.
let configModeKeys: [(key: String, modes: [String])] = [
    ("toolList", ["all", "enabled"]),
    ("toolProfile", ["full", "core"]),
    ("chromiumSandbox", ["auto", "on", "off"]),
]

/// The shape check `parsePersisted()` runs, in its order. Unknown keys at any level are ignored.
func parseSavedConfig(_ data: Data) -> Result<SavedCapabilityLists, ConfigShapeError> {
    guard let value = parseJSONValue(data) else { return .failure(.invalidJSON) }
    guard let root = value as? [String: Any] else { return .failure(.rootNotObject) }
    var out = SavedCapabilityLists()
    for scope in ["user", "project"] {
        guard let raw = root[scope] else { continue }
        guard let layer = raw as? [String: Any] else { return .failure(.scopeNotObject(scope)) }
        for key in configListKeys {
            if let v = layer[key], jsonStringList(v) == nil { return .failure(.listNotStrings("\(scope).\(key)")) }
        }
        for (key, modes) in configModeKeys {
            if let v = layer[key] {
                guard let s = jsonString(v), modes.contains(s) else { return .failure(.badMode("\(scope).\(key)")) }
            }
        }
        let list = layer["capabilities"].flatMap(jsonStringList)
        if scope == "user" { out.user = list } else { out.project = list }
    }
    return .success(out)
}

// MARK: - The daemon's live set

/// The live capability set from `browxai call get_config` (the document
/// shell-result.ts builds): `data.config.capabilities` of the resolved view.
/// Nil for anything else: an error, another scope, a cut document.
func parseLiveCapabilities(_ data: Data) -> [String]? {
    guard let root = parseJSONValue(data) as? [String: Any] else { return nil }
    if let isError = root["isError"], !(isJSONBool(isError) && (isError as? Bool) == false) { return nil }
    guard root["truncated"] == nil,
        let body = root["data"] as? [String: Any],
        let scope = body["scope"].flatMap(jsonString), scope == "resolved",
        let config = body["config"] as? [String: Any],
        let caps = config["capabilities"]
    else { return nil }
    return jsonStringList(caps)
}
