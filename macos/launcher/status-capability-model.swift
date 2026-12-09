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

/// Browxai's own app and its desktop helper. Pinned to test/fixtures/app-settings/bundle-ids.json.
let browxaiSelfBundleIds: [String] = [pinnedAppBundleID, desktopHelperExpectedBundleID]

/// One entry in the built-in macOS Permaban seed (RFC 0025 section 2.1).
/// Pinned to test/fixtures/desktop-permabans/seed.json.
struct BuiltInPermabanEntry: Equatable {
    let key: String
    /// Matches the key itself and every id starting with `key + "."`, without case.
    let family: Bool
    /// Browxai's own process family: refused as `self-app` (`desktop-app-self`).
    let isSelf: Bool
    let name: String?
}

/// Built-in macOS block list in seed.json order. Compiled in, never removable.
let desktopBuiltInPermabanMacos: [BuiltInPermabanEntry] = [
    BuiltInPermabanEntry(key: "com.kalebtec.browxai", family: true, isSelf: true, name: "Browxai"),
    BuiltInPermabanEntry(key: "com.apple.systempreferences", family: false, isSelf: false, name: "System Settings"),
    BuiltInPermabanEntry(key: "com.apple.settings", family: true, isSelf: false, name: "System Settings"),
    BuiltInPermabanEntry(key: "com.apple.preference", family: true, isSelf: false, name: "System Settings"),
    BuiltInPermabanEntry(key: "com.apple.SecurityAgent", family: false, isSelf: false, name: nil),
    BuiltInPermabanEntry(key: "com.apple.LocalAuthentication.UIAgent", family: false, isSelf: false, name: nil),
    BuiltInPermabanEntry(key: "com.apple.UserNotificationCenter", family: false, isSelf: false, name: nil),
    BuiltInPermabanEntry(key: "com.apple.CoreServicesUIAgent", family: false, isSelf: false, name: nil),
    BuiltInPermabanEntry(key: "com.apple.loginwindow", family: false, isSelf: false, name: nil),
]

/// Maximum length of a desktop app identity in the settings file (RFC 0025 section 3.2).
let maxDesktopIdLength = 1024

/// The TypeScript `BUNDLE_ID` rule in desktop-identity.ts: at least two dot-separated
/// labels of ASCII letters, digits and dashes, at most `maxDesktopIdLength` characters.
/// The string is taken as it is; the daemon trims surrounding space, the settings file
/// must not carry any.
func isValidBundleId(_ raw: String) -> Bool {
    guard !raw.isEmpty, raw.count <= maxDesktopIdLength else { return false }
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

/// The built-in macOS Permaban seed entry `id` matches, or nil.
/// SECURITY: Family entries match `root` or `root + "."` (case-insensitive),
/// never a bare prefix like `com.kalebtec.browxaiX`.
func builtInPermabanMatch(_ id: String) -> BuiltInPermabanEntry? {
    let lower = id.lowercased()
    return desktopBuiltInPermabanMacos.first { entry in
        let root = entry.key.lowercased()
        return lower == root || (entry.family && lower.hasPrefix(root + "."))
    }
}

/// True for any bundle id in Browxai's own family (`com.kalebtec.browxai` and children).
func isBrowxaiSelfBundleId(_ id: String) -> Bool {
    builtInPermabanMatch(id)?.isSelf == true
}

/// True for any bundle id on the built-in macOS Permaban seed, Browxai's family included.
func isBuiltInPermabanned(_ id: String) -> Bool {
    builtInPermabanMatch(id) != nil
}

/// The macOS high-reach table in desktop-high-reach.ts, in its category order.
let desktopHighReachMacos: [(category: String, ids: [String])] = [
    ("terminal", [
        "com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "dev.warp.Warp-Preview",
        "net.kovidgoyal.kitty", "org.alacritty", "com.github.wez.wezterm",
        "com.mitchellh.ghostty", "co.zeit.hyper", "org.tabby",
    ]),
    ("script-editor", [
        "com.apple.ScriptEditor2", "com.apple.Automator", "com.apple.shortcuts",
        "com.microsoft.VSCode", "com.microsoft.VSCodeInsiders", "com.todesktop.230313mzl4w4u92",
        "dev.zed.Zed", "dev.zed.Zed-Preview", "com.apple.dt.Xcode",
    ]),
    ("browser", [
        "com.apple.Safari", "com.google.Chrome", "com.google.Chrome.beta", "com.google.Chrome.dev",
        "com.google.Chrome.canary", "org.mozilla.firefox", "org.mozilla.firefoxdeveloperedition",
        "org.mozilla.nightly", "org.torproject.torbrowser", "com.microsoft.edgemac",
        "com.microsoft.edgemac.Beta", "com.microsoft.edgemac.Dev", "com.microsoft.edgemac.Canary",
        "com.brave.Browser", "com.brave.Browser.beta", "com.brave.Browser.nightly",
        "org.chromium.Chromium", "company.thebrowser.Browser", "com.vivaldi.Vivaldi",
        "com.operasoftware.Opera", "com.kagi.kagimacOS", "com.duckduckgo.macos.browser",
    ]),
    ("password-manager", [
        "com.apple.keychainaccess", "com.apple.Passwords", "com.1password.1password",
        "com.agilebits.onepassword7", "com.bitwarden.desktop", "org.keepassxc.keepassxc",
        "me.proton.pass.electron", "com.dashlane.dashlanephonefinal", "com.dashlane.Dashlane",
    ]),
    ("system-settings", ["com.apple.ActivityMonitor"]),
    ("installer", ["com.apple.installer", "com.apple.AppStore", "com.apple.DiskUtility"]),
    ("remote-access", [
        "com.apple.ScreenSharing", "com.apple.RemoteDesktop", "com.teamviewer.TeamViewer",
        "com.microsoft.rdc.macos", "com.philandro.anydesk", "com.carriez.RustDesk",
        "tv.parsec.www",
    ]),
    ("security", ["com.apple.DirectoryUtility", "com.apple.Console"]),
    ("file-manager", ["com.apple.finder"]),
]

/// Structural macOS `LSApplicationCategoryType` UTIs that fail safe as high-reach
/// even when the bundle ID is not listed in `desktopHighReachMacos`.
/// Strictly excludes `public.app-category.utilities` (Calculator, etc.).
let desktopHighReachAppCategoryTypes: [String: String] = [
    "public.app-category.developer-tools": "script-editor",
]

func desktopHighReachCategoryFromAppCategoryType(_ raw: String?) -> String? {
    guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !raw.isEmpty else {
        return nil
    }
    return desktopHighReachAppCategoryTypes[raw]
}

func desktopHighReachCategory(_ bundleId: String, appCategoryType: String? = nil) -> String? {
    if let direct = desktopHighReachMacos.first(where: { row in
        row.ids.contains(where: { sameBundleId($0, bundleId) })
    })?.category {
        return direct
    }
    return desktopHighReachCategoryFromAppCategoryType(appCategoryType)
}

/// True when `bundleId` is NOT on the built-in macOS high-reach table, yet its
/// `Info.plist` carries a structural high-reach `LSApplicationCategoryType`
/// (e.g. `public.app-category.developer-tools`).
///
/// SECURITY (RFC 0025 P7/P8): The daemon classifies R5 solely from the built-in
/// high-reach table, while R4 signer re-verification rejects structural
/// developer-tools apps (`high-reach-category`). Keeping structural-only
/// developer-tools apps non-rememberable ensures Settings and prompts never
/// save an entry that would fail R4 verification on every open.
func isStructuralOnlyHighReachApp(_ bundleId: String, appCategoryType: String?) -> Bool {
    desktopHighReachCategory(bundleId) == nil
        && desktopHighReachCategoryFromAppCategoryType(appCategoryType) != nil
}

// MARK: - JSON helpers

private enum StrictDecodedJSONValue: Decodable {
    case object([String: StrictDecodedJSONValue])
    case array([StrictDecodedJSONValue])
    case string(String)
    case bool(Bool)
    case int(Int64)
    case number(Double)
    case null

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let b = try? container.decode(Bool.self) {
            self = .bool(b)
        } else if let i = try? container.decode(Int64.self) {
            self = .int(i)
        } else if let n = try? container.decode(Double.self) {
            self = .number(n)
        } else if let s = try? container.decode(String.self) {
            self = .string(s)
        } else if let a = try? container.decode([StrictDecodedJSONValue].self) {
            self = .array(a)
        } else if let o = try? container.decode([String: StrictDecodedJSONValue].self) {
            self = .object(o)
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "invalid JSON")
        }
    }

    var foundationValue: Any {
        switch self {
        case .object(let o): return o.mapValues(\.foundationValue)
        case .array(let a): return a.map(\.foundationValue)
        case .string(let s): return s
        case .bool(let b): return NSNumber(value: b)
        case .int(let i): return NSNumber(value: i)
        case .number(let n): return NSNumber(value: n)
        case .null: return NSNull()
        }
    }
}

/// JSON as the daemon's JSON.parse accepts it. JSONSerialization alone is looser
/// (it takes a trailing comma and silently strips leading U+FEFF BOMs from decoded
/// strings), so the bytes pass a strict RFC 8259 syntax check first and decode via
/// JSONDecoder to preserve every Unicode scalar verbatim.
func parseJSONValue(_ data: Data) -> Any? {
    guard isStrictJSON(data) else { return nil }
    return (try? JSONDecoder().decode(StrictDecodedJSONValue.self, from: data))?.foundationValue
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

/// True when any JSON object in strict RFC 8259 bytes contains two members with
/// the same decoded key name. Used by `parseDaemonSettings` so a duplicate key
/// cannot hide a conflicting list or version behind `JSONSerialization`.
func hasDuplicateJSONObjectKeys(_ data: Data, maxDepth: Int = 256) -> Bool {
    let bytes = [UInt8](data)
    var i = 0
    func skipSpace() {
        while i < bytes.count, [0x20, 0x09, 0x0A, 0x0D].contains(bytes[i]) { i += 1 }
    }
    func decodeString() -> String? {
        let start = i
        guard start < bytes.count, bytes[start] == 0x22 else { return nil }
        i += 1
        while i < bytes.count {
            if bytes[i] == 0x5C { i += 2; continue }
            if bytes[i] == 0x22 {
                i += 1
                return try? JSONDecoder().decode(String.self, from: Data(bytes[start..<i]))
            }
            i += 1
        }
        return nil
    }
    func scanValue(_ depth: Int) -> Bool {
        skipSpace()
        guard i < bytes.count, depth <= maxDepth else { return true }
        switch bytes[i] {
        case 0x7B:
            i += 1
            skipSpace()
            if i < bytes.count, bytes[i] == 0x7D { i += 1; return false }
            var seen = Set<String>()
            while true {
                skipSpace()
                guard let key = decodeString() else { return true }
                if !seen.insert(key).inserted { return true }
                skipSpace()
                guard i < bytes.count, bytes[i] == 0x3A else { return true }
                i += 1
                if scanValue(depth + 1) { return true }
                skipSpace()
                guard i < bytes.count else { return true }
                if bytes[i] == 0x7D { i += 1; return false }
                guard bytes[i] == 0x2C else { return true }
                i += 1
            }
        case 0x5B:
            i += 1
            skipSpace()
            if i < bytes.count, bytes[i] == 0x5D { i += 1; return false }
            while true {
                if scanValue(depth + 1) { return true }
                skipSpace()
                guard i < bytes.count else { return true }
                if bytes[i] == 0x5D { i += 1; return false }
                guard bytes[i] == 0x2C else { return true }
                i += 1
            }
        case 0x22:
            return decodeString() == nil
        default:
            while i < bytes.count, ![0x2C, 0x7D, 0x5D, 0x20, 0x09, 0x0A, 0x0D].contains(bytes[i]) { i += 1 }
            return false
        }
    }
    return scanValue(0)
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
let daemonSettingsVersionV2 = 2
let maxDesktopApps = 64
/// Per-list entry cap for `desktopAlwaysAllow` and `desktopPermaban` (RFC 0025 section 3.2).
let maxDesktopListEntries = 256
/// Maximum monotonic generation counter representable losslessly in JSON (`2^53 - 1`).
let maxDesktopListsGeneration: UInt64 = 9_007_199_254_740_991

/// How a `desktopAlwaysAllow` entry was added (RFC 0025 section 3.1).
enum DesktopAllowVia: String, CaseIterable, Equatable {
    case prompt
    case settings
    case migrated
}

/// Canonical signer binding value for Apple platform-signed apps (`anchor apple`).
let desktopSignerApple = "apple"

/// Strict signer `teamId` validation (RFC 0025 P7): `"apple"` for Apple-signed
/// platform apps or an exact 10-character uppercase Apple Team ID (`[A-Z0-9]{10}`).
func isValidDesktopSignerTeamId(_ raw: String) -> Bool {
    raw == desktopSignerApple || isAppleTeamID(raw)
}

/// One Permanent Allow entry in a version 2 settings file (RFC 0025 section 3.1, P7).
/// No expiry field exists (owner ruling 2026-12-07).
/// `teamId` binds the verified code signer (`"apple"` or 10-char `[A-Z0-9]{10}`):
/// required for `via: .prompt` and `via: .settings`; optional for `via: .migrated`.
struct DesktopAlwaysAllowEntry: Equatable {
    let id: String
    /// Strict UTC ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SSZ`).
    let added: String
    let via: DesktopAllowVia
    let teamId: String?

    init(id: String, added: String, via: DesktopAllowVia, teamId: String? = nil) {
        self.id = id
        self.added = added
        self.via = via
        self.teamId = teamId
    }
}

/// One person Permaban entry in a version 2 settings file (RFC 0025 section 3.1).
struct DesktopPermabanEntry: Equatable {
    let id: String
    /// Strict UTC ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SSZ`).
    let added: String
}

/// Strict UTC ISO-8601 timestamp check (`YYYY-MM-DDTHH:MM:SSZ`, ASCII only).
func isValidDesktopTimestamp(_ raw: String) -> Bool {
    let b = Array(raw.utf8)
    guard b.count == 20, b[4] == 0x2D, b[7] == 0x2D, b[10] == 0x54,
        b[13] == 0x3A, b[16] == 0x3A, b[19] == 0x5A
    else { return false }
    func digits(_ start: Int, _ len: Int) -> Int? {
        var acc = 0
        for k in start..<(start + len) {
            let c = b[k]
            guard c >= 0x30 && c <= 0x39 else { return nil }
            acc = acc * 10 + Int(c - 0x30)
        }
        return acc
    }
    guard let year = digits(0, 4), let month = digits(5, 2), let day = digits(8, 2),
        let hour = digits(11, 2), let minute = digits(14, 2), let second = digits(17, 2)
    else { return false }
    guard year >= 1970, month >= 1 && month <= 12,
        hour >= 0 && hour <= 23, minute >= 0 && minute <= 59, second >= 0 && second <= 59
    else { return false }
    let isLeap = (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
    let monthDays = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    return day >= 1 && day <= monthDays[month - 1]
}

/// Format `date` as strict UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SSZ`).
func formatDesktopTimestamp(_ date: Date) -> String {
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = TimeZone(secondsFromGMT: 0)!
    let c = cal.dateComponents([.year, .month, .day, .hour, .minute, .second], from: date)
    return String(
        format: "%04d-%02d-%02dT%02d:%02d:%02dZ",
        c.year ?? 1970, c.month ?? 1, c.day ?? 1, c.hour ?? 0, c.minute ?? 0, c.second ?? 0)
}

/// What the file asks the launcher to set. A nil field sets nothing.
struct DaemonSettings: Equatable {
    var version: Int = daemonSettingsVersion
    var capabilities: [String]?
    /// Legacy version 1 desktop allowlist. Mutually exclusive with `desktopAlwaysAllow`.
    var desktopApps: [String]?
    var desktopApp: String?
    var axTreeApps: [String]?
    /// Version 2 Permanent Allow list (RFC 0025 section 3.1).
    var desktopAlwaysAllow: [DesktopAlwaysAllowEntry]?
    /// Version 2 person Permaban list (RFC 0025 section 3.1).
    var desktopPermaban: [DesktopPermabanEntry]?
    /// Version 2 monotonic positive generation counter (>= 1) for replay defense.
    var desktopListsGeneration: UInt64?
    /// Version 2 HMAC-SHA-256 base64 seal over the canonical desktop permission payload.
    var desktopListsSeal: String?
    /// Version 2 registry-driven settings keyed by registry `id` (RFC 0023 section 2.1).
    var settings: [String: SettingValue] = [:]
    /// Diagnostics recorded for `onInvalid: ignore` or `onInvalid: strictest` entries during parse.
    var settingDiagnostics: [SettingDiagnostic] = []

    /// Effective allowed bundle ids regardless of file version.
    var allowedDesktopIds: [String] {
        if let entries = desktopAlwaysAllow { return entries.map(\.id) }
        return desktopApps ?? []
    }

    /// Effective person permaban bundle ids.
    var permabannedDesktopIds: [String] {
        (desktopPermaban ?? []).map(\.id)
    }

    init(
        version: Int = daemonSettingsVersion,
        capabilities: [String]? = nil,
        desktopApps: [String]? = nil,
        desktopApp: String? = nil,
        axTreeApps: [String]? = nil,
        desktopAlwaysAllow: [DesktopAlwaysAllowEntry]? = nil,
        desktopPermaban: [DesktopPermabanEntry]? = nil,
        desktopListsGeneration: UInt64? = nil,
        desktopListsSeal: String? = nil,
        settings: [String: SettingValue] = [:],
        settingDiagnostics: [SettingDiagnostic] = []
    ) {
        self.version = version
        self.capabilities = capabilities
        self.desktopApps = desktopApps
        self.desktopApp = desktopApp
        self.axTreeApps = axTreeApps
        self.desktopAlwaysAllow = desktopAlwaysAllow
        self.desktopPermaban = desktopPermaban
        self.desktopListsGeneration = desktopListsGeneration
        self.desktopListsSeal = desktopListsSeal
        self.settings = settings
        self.settingDiagnostics = settingDiagnostics
    }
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
    /// A built-in Permaban seed entry (e.g. System Settings, SecurityAgent) in a
    /// person list (RFC 0025 section 3.2).
    case builtInBan(String)
    /// Incompatible desktop app keys (e.g. both `desktopApps` and `desktopAlwaysAllow`,
    /// or legacy `desktopApps` inside a version 2 file; RFC 0025 section 3.1).
    case invalidFile
    /// A malformed v2 entry or unknown entry key (`expires` included; RFC 0025 section 3.2).
    case invalidEntry(String)
    case tooManyApps(Int)
    case defaultNotListed(String)
    case noDefaultApp
    case axTreeAppNotListed(String)
    /// A screen-reader accessibility app not listed on both allowed desktop apps and `axTreeApps`.
    case axEnhancedAppNotListed(String)
    /// A hard-line registry key named inside `"settings"` (RFC 0023 section 2.3).
    case hardLineKey(String)
    /// A top-level file key (e.g. `capabilities.enabled`, `desktop.apps`) smuggled inside `"settings"`.
    case topLevelKeyInSettings(String)
    /// A config-store-only setting (no env var) named inside `"settings"` (RFC 0023 section 2.1).
    case storeOnlyKey(String)
    /// A `fail-closed` registry setting value that failed its validator. Names only `id` and `reason` code.
    case invalidSettingValue(id: String, reason: String)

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
        case .builtInBan: return "built-in-ban"
        case .invalidFile: return "invalid-file"
        case .invalidEntry: return "invalid-entry"
        case .tooManyApps: return "too-many-apps"
        case .defaultNotListed: return "default-not-listed"
        case .noDefaultApp: return "no-default-app"
        case .axTreeAppNotListed: return "ax-tree-app-not-listed"
        case .axEnhancedAppNotListed: return "ax-enhanced-app-not-listed"
        case .hardLineKey: return "hard-line-key"
        case .topLevelKeyInSettings: return "top-level-key-in-settings"
        case .storeOnlyKey: return "store-only-key"
        case .invalidSettingValue: return "invalid-setting-value"
        }
    }

    /// The key or value the error names, when it names one.
    var detail: String? {
        switch self {
        case .unknownKey(let s), .wrongType(let s), .unknownCapability(let s), .capabilityNotOffered(let s), .retiredCapability(let s),
            .duplicateCapability(let s), .invalidBundleId(let s), .duplicateApp(let s), .selfApp(let s),
            .builtInBan(let s), .invalidEntry(let s), .defaultNotListed(let s), .axTreeAppNotListed(let s),
            .axEnhancedAppNotListed(let s), .hardLineKey(let s), .topLevelKeyInSettings(let s), .storeOnlyKey(let s):
            return s
        case .invalidSettingValue(let id, let reason):
            return "\(id):\(reason)"
        case .tooManyApps(let n):
            return String(n)
        case .invalidJSON, .rootNotObject, .unsupportedVersion, .emptyCapabilities, .noDefaultApp, .invalidFile:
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
        case .builtInBan(let id): return "\(id) is on Browxai's built-in block list and cannot be listed."
        case .invalidFile: return "The Browxai settings file mixes incompatible desktop app list keys."
        case .invalidEntry(let k): return "An entry in the Browxai settings file is not valid (\(k))."
        case .tooManyApps(let n):
            let cap = n > maxDesktopListEntries ? maxDesktopListEntries : maxDesktopApps
            return "\(n) apps are listed, and at most \(cap) are allowed."
        case .defaultNotListed(let id): return "The default app \(id) is not on the app list."
        case .noDefaultApp: return "Pick the app sessions open on by default."
        case .axTreeAppNotListed(let id): return "The web accessibility tree app \(id) is not on the app list."
        case .axEnhancedAppNotListed(let id): return "The enhanced accessibility app \(id) must be listed on both the app list and web accessibility tree list."
        case .hardLineKey(let id): return "\(id) cannot be set in the Browxai settings file."
        case .topLevelKeyInSettings(let id): return "\(id) belongs at the top level of the Browxai settings file."
        case .storeOnlyKey(let id): return "\(id) is stored in config.json, not in the Browxai settings file."
        case .invalidSettingValue(let id, let reason): return "The value for \(id) in the Browxai settings file is not valid (\(reason))."
        }
    }
}

/// Per-entry state of a desktop app list, in the editor's terms.
enum DesktopEntryValidation: Equatable {
    case valid
    case notBundleId
    case duplicate
    case selfApp
    case builtInBan
}

/// Validate each entry in order. A later entry equal to an earlier one, without
/// regard to case, is the duplicate.
func validateDesktopEntries(_ entries: [String]) -> [DesktopEntryValidation] {
    var seen: [String] = []
    return entries.map { entry in
        guard isValidBundleId(entry) else { return .notBundleId }
        if let ban = builtInPermabanMatch(entry) {
            return ban.isSelf ? .selfApp : .builtInBan
        }
        if seen.contains(where: { sameBundleId($0, entry) }) { return .duplicate }
        seen.append(entry)
        return .valid
    }
}

private let daemonSettingsV1Keys: Set<String> = [
    "version", "capabilities", "desktopApps", "desktopApp", "axTreeApps",
]

private let daemonSettingsV2Keys: Set<String> = [
    "version", "capabilities", "desktopApps", "desktopApp", "axTreeApps",
    "desktopAlwaysAllow", "desktopPermaban", "desktopListsGeneration", "desktopListsSeal",
    "settings",
]

private let desktopAlwaysAllowEntryKeys: Set<String> = ["id", "added", "via", "teamId"]
private let desktopPermabanEntryKeys: Set<String> = ["id", "added"]

private func validateSingleDesktopId(_ id: String) -> DaemonSettingsError? {
    guard isValidBundleId(id) else { return .invalidBundleId(id) }
    if let ban = builtInPermabanMatch(id) {
        return ban.isSelf ? .selfApp(id) : .builtInBan(id)
    }
    return nil
}

private func parseAlwaysAllowList(_ raw: Any) -> Result<[DesktopAlwaysAllowEntry], DaemonSettingsError> {
    guard let list = raw as? [Any] else { return .failure(.wrongType("desktopAlwaysAllow")) }
    if list.count > maxDesktopListEntries { return .failure(.tooManyApps(list.count)) }
    var out: [DesktopAlwaysAllowEntry] = []
    var seen: [String] = []
    for item in list {
        guard let obj = item as? [String: Any] else { return .failure(.wrongType("desktopAlwaysAllow")) }
        if let unknown = obj.keys.sorted().first(where: { !desktopAlwaysAllowEntryKeys.contains($0) }) {
            return .failure(.invalidEntry(unknown))
        }
        guard let id = obj["id"].flatMap(jsonString) else { return .failure(.invalidEntry("id")) }
        if let idErr = validateSingleDesktopId(id) { return .failure(idErr) }
        if seen.contains(where: { sameBundleId($0, id) }) { return .failure(.duplicateApp(id)) }
        guard let added = obj["added"].flatMap(jsonString), isValidDesktopTimestamp(added) else {
            return .failure(.invalidEntry("added"))
        }
        guard let viaRaw = obj["via"].flatMap(jsonString), let via = DesktopAllowVia(rawValue: viaRaw) else {
            return .failure(.invalidEntry("via"))
        }
        var teamId: String? = nil
        if let rawTeam = obj["teamId"] {
            guard let parsedTeam = jsonString(rawTeam), isValidDesktopSignerTeamId(parsedTeam) else {
                return .failure(.invalidEntry("teamId"))
            }
            teamId = parsedTeam
        }
        if (via == .prompt || via == .settings) && teamId == nil {
            return .failure(.invalidEntry("teamId"))
        }
        seen.append(id)
        out.append(DesktopAlwaysAllowEntry(id: id, added: added, via: via, teamId: teamId))
    }
    return .success(out)
}

private func parsePermabanList(_ raw: Any) -> Result<[DesktopPermabanEntry], DaemonSettingsError> {
    guard let list = raw as? [Any] else { return .failure(.wrongType("desktopPermaban")) }
    if list.count > maxDesktopListEntries { return .failure(.tooManyApps(list.count)) }
    var out: [DesktopPermabanEntry] = []
    var seen: [String] = []
    for item in list {
        guard let obj = item as? [String: Any] else { return .failure(.wrongType("desktopPermaban")) }
        if let unknown = obj.keys.sorted().first(where: { !desktopPermabanEntryKeys.contains($0) }) {
            return .failure(.invalidEntry(unknown))
        }
        guard let id = obj["id"].flatMap(jsonString) else { return .failure(.invalidEntry("id")) }
        if let idErr = validateSingleDesktopId(id) { return .failure(idErr) }
        if seen.contains(where: { sameBundleId($0, id) }) { return .failure(.duplicateApp(id)) }
        guard let added = obj["added"].flatMap(jsonString), isValidDesktopTimestamp(added) else {
            return .failure(.invalidEntry("added"))
        }
        seen.append(id)
        out.append(DesktopPermabanEntry(id: id, added: added))
    }
    return .success(out)
}

/// Parse and validate the settings file (version 1 or version 2). The launcher
/// runs the same check before it uses the file, so the daemon never sees a value
/// this refuses.
func parseDaemonSettings(_ data: Data) -> Result<DaemonSettings, DaemonSettingsError> {
    guard let value = parseJSONValue(data), !hasDuplicateJSONObjectKeys(data) else { return .failure(.invalidJSON) }
    guard let root = value as? [String: Any] else { return .failure(.rootNotObject) }
    if let unknown = root.keys.sorted().first(where: { !daemonSettingsV2Keys.contains($0) }) {
        return .failure(.unknownKey(unknown))
    }
    guard let versionNum = root["version"] as? NSNumber, !isJSONBool(versionNum),
        versionNum.doubleValue == Double(daemonSettingsVersion) || versionNum.doubleValue == Double(daemonSettingsVersionV2)
    else { return .failure(.unsupportedVersion) }
    let version = versionNum.intValue

    // SECURITY (RFC 0025 section 3.1): never read both `desktopApps` and
    // `desktopAlwaysAllow`, and never allow unsealed legacy `desktopApps` in v2.
    if root["desktopApps"] != nil && root["desktopAlwaysAllow"] != nil {
        return .failure(.invalidFile)
    }
    if version == daemonSettingsVersion {
        if let v2Only = root.keys.sorted().first(where: { !daemonSettingsV1Keys.contains($0) }) {
            return .failure(.unknownKey(v2Only))
        }
    } else if root["desktopApps"] != nil {
        return .failure(.invalidFile)
    }

    var settings = DaemonSettings(version: version)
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

    if version == daemonSettingsVersion {
        if let raw = root["desktopApps"] {
            guard let list = jsonStringList(raw) else { return .failure(.wrongType("desktopApps")) }
            for (entry, state) in zip(list, validateDesktopEntries(list)) {
                switch state {
                case .valid: continue
                case .notBundleId: return .failure(.invalidBundleId(entry))
                case .selfApp: return .failure(.selfApp(entry))
                case .builtInBan: return .failure(.builtInBan(entry))
                case .duplicate: return .failure(.duplicateApp(entry))
                }
            }
            if list.count > maxDesktopApps { return .failure(.tooManyApps(list.count)) }
            settings.desktopApps = list
        }
    } else {
        if let raw = root["desktopAlwaysAllow"] {
            switch parseAlwaysAllowList(raw) {
            case .failure(let error): return .failure(error)
            case .success(let entries): settings.desktopAlwaysAllow = entries
            }
        }
        if let raw = root["desktopPermaban"] {
            switch parsePermabanList(raw) {
            case .failure(let error): return .failure(error)
            case .success(let entries): settings.desktopPermaban = entries
            }
        }
        if let raw = root["desktopListsGeneration"] {
            guard let num = raw as? NSNumber, !isJSONBool(num) else {
                return .failure(.wrongType("desktopListsGeneration"))
            }
            let d = num.doubleValue
            guard d.isFinite, d >= 1, d <= Double(maxDesktopListsGeneration), d == floor(d) else {
                return .failure(.invalidEntry("desktopListsGeneration"))
            }
            settings.desktopListsGeneration = UInt64(d)
        }
        if let raw = root["desktopListsSeal"] {
            guard let seal = jsonString(raw) else { return .failure(.wrongType("desktopListsSeal")) }
            settings.desktopListsSeal = seal
        }
        if let raw = root["settings"] {
            guard let obj = raw as? [String: Any] else { return .failure(.wrongType("settings")) }
            for key in obj.keys.sorted() {
                guard let spec = settingSpec(id: key) else {
                    return .failure(.unknownKey(key))
                }
                if spec.status == .hardLine {
                    return .failure(.hardLineKey(key))
                }
                guard spec.status == .settable else {
                    return .failure(.unknownKey(key))
                }
                if spec.fileKey != nil {
                    return .failure(.topLevelKeyInSettings(key))
                }
                if spec.env == nil {
                    return .failure(.storeOnlyKey(key))
                }
                guard let validator = spec.validator, let onInvalid = spec.onInvalid else {
                    return .failure(.unknownKey(key))
                }
                let rawValue = obj[key]!
                switch validateSettingJSONValue(validator: validator, raw: rawValue) {
                case .valid(let decoded):
                    settings.settings[key] = decoded
                case .invalid(let code):
                    switch onInvalid {
                    case .failClosed:
                        return .failure(.invalidSettingValue(id: key, reason: code))
                    case .ignore:
                        settings.settingDiagnostics.append(
                            SettingDiagnostic(id: key, code: code, action: .ignored))
                    case .strictest:
                        guard let strict = strictestSettingValue(for: spec) else {
                            return .failure(.invalidSettingValue(id: key, reason: code))
                        }
                        settings.settings[key] = strict
                        settings.settingDiagnostics.append(
                            SettingDiagnostic(id: key, code: code, action: .strictest))
                    }
                }
            }
        }
    }

    let allowedIds = settings.allowedDesktopIds
    let bannedIds = settings.permabannedDesktopIds
    if let raw = root["desktopApp"] {
        guard let app = jsonString(raw) else { return .failure(.wrongType("desktopApp")) }
        if let idErr = validateSingleDesktopId(app) { return .failure(idErr) }
        guard allowedIds.contains(where: { sameBundleId($0, app) }),
            !bannedIds.contains(where: { sameBundleId($0, app) })
        else {
            return .failure(.defaultNotListed(app))
        }
        settings.desktopApp = app
    } else if version == daemonSettingsVersion && (settings.desktopApps?.count ?? 0) > 1 {
        return .failure(.noDefaultApp)
    }

    if let raw = root["axTreeApps"] {
        guard let list = jsonStringList(raw) else { return .failure(.wrongType("axTreeApps")) }
        for (entry, state) in zip(list, validateDesktopEntries(list)) {
            switch state {
            case .valid: continue
            case .notBundleId: return .failure(.invalidBundleId(entry))
            case .selfApp: return .failure(.selfApp(entry))
            case .builtInBan: return .failure(.builtInBan(entry))
            case .duplicate: return .failure(.duplicateApp(entry))
            }
        }
        for entry in list {
            guard allowedIds.contains(where: { sameBundleId($0, entry) }) else {
                return .failure(.axTreeAppNotListed(entry))
            }
        }
        settings.axTreeApps = list
    }

    if case .stringList(let enhanced) = settings.settings["desktop.axEnhancedApps"] {
        let treeIds = settings.axTreeApps ?? []
        for entry in enhanced {
            guard allowedIds.contains(where: { sameBundleId($0, entry) }),
                treeIds.contains(where: { sameBundleId($0, entry) })
            else {
                return .failure(.axEnhancedAppNotListed(entry))
            }
        }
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
    ("toolProfile", ["full", "core", "agy-compact"]),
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
