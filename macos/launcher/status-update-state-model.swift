// Pure model for the update state file (RFC 0022 section 4.7),
// `~/Library/Application Support/Browxai/update-state.json`. A strict validator in
// the style of `parseDaemonSettings`: a version field, unknown keys refused at
// every level, a size cap, and the strict RFC 8259 check of
// status-capability-model.swift. status-update-state-io.swift writes the file
// through `replaceSettingsFile`; this file only reads and encodes.
//
// A file that is invalid or unreadable fails closed: automatic checks and
// automatic install are off, and "Check for Updates..." still works. A missing
// file is a first run: automatic checks on, automatic install off.

import Foundation

let updateStateFileName = "update-state.json"
/// Relative to the home directory, beside `daemon-settings.json`.
let updateStateRelativePath = "Library/Application Support/Browxai/" + updateStateFileName
let updateStateVersion = 1
let maxUpdateStateBytes = 16 * 1024
let maxHeldUpdateVersions = 32
let maxUpdateETagBytes = 256
let maxUpdateFailureCount = 1000

enum UpdateCheckResult: String, CaseIterable, Equatable {
    case upToDate = "up-to-date"
    case available
    case notModified = "not-modified"
    case failed
}

struct UpdateLastCheck: Equatable {
    var at: Date
    var result: UpdateCheckResult
    /// Failed checks in a row, for the backoff. 0 after any answer.
    var failures: Int
}

enum HeldUpdateReason: String, CaseIterable, Equatable {
    /// The new version did not reach `launched`.
    case launch
    /// The new version launched and failed the health check.
    case healthCheck = "health-check"
}

struct HeldUpdate: Equatable {
    var version: String
    var reason: HeldUpdateReason
}

struct UpdateState: Equatable {
    var autoCheck: Bool = true
    var autoInstall: Bool = false
    /// The highest version this Mac installed or ran. Never lowered by the app.
    var highWater: String? = nil
    var lastCheck: UpdateLastCheck? = nil
    var etag: String? = nil
    var held: [HeldUpdate] = []
    var skipped: String? = nil
}

enum UpdateStateError: Error, Equatable {
    case tooLarge
    case invalidJSON
    case rootNotObject
    case unknownKey(String)
    case unsupportedVersion
    case wrongType(String)
    case invalidVersion(String)
    case invalidTime(String)
    case invalidETag
    case tooManyHeld
    case duplicateHeld(String)

    var code: String {
        switch self {
        case .tooLarge: return "too-large"
        case .invalidJSON: return "invalid-json"
        case .rootNotObject: return "root-not-object"
        case .unknownKey: return "unknown-key"
        case .unsupportedVersion: return "unsupported-version"
        case .wrongType: return "wrong-type"
        case .invalidVersion: return "invalid-version"
        case .invalidTime: return "invalid-time"
        case .invalidETag: return "invalid-etag"
        case .tooManyHeld: return "too-many-held"
        case .duplicateHeld: return "duplicate-held"
        }
    }

    var detail: String? {
        switch self {
        case .unknownKey(let s), .wrongType(let s), .invalidVersion(let s), .invalidTime(let s), .duplicateHeld(let s):
            return s
        case .tooLarge, .invalidJSON, .rootNotObject, .unsupportedVersion, .invalidETag, .tooManyHeld:
            return nil
        }
    }
}

private let updateStateKeys: Set<String> = [
    "version", "autoCheck", "autoInstall", "highWater", "lastCheck", "etag", "held", "skipped",
]
private let lastCheckKeys: Set<String> = ["at", "result", "failures"]
private let heldKeys: Set<String> = ["version", "reason"]

private func unknownKey(_ object: [String: Any], allowed: Set<String>, prefix: String) -> UpdateStateError? {
    object.keys.sorted().first(where: { !allowed.contains($0) }).map { .unknownKey(prefix + $0) }
}

private func versionField(_ value: Any, _ key: String) throws -> String {
    guard let s = jsonString(value) else { throw UpdateStateError.wrongType(key) }
    guard parseSemVer(s) != nil else { throw UpdateStateError.invalidVersion(key) }
    return s
}

private func boolField(_ value: Any, _ key: String) throws -> Bool {
    guard isJSONBool(value), let b = value as? Bool else { throw UpdateStateError.wrongType(key) }
    return b
}

/// An ETag as a server sends it: printable ASCII, at most 256 bytes.
func isStorableUpdateETag(_ s: String) -> Bool {
    let bytes = Array(s.utf8)
    return !bytes.isEmpty && bytes.count <= maxUpdateETagBytes && bytes.allSatisfy { $0 >= 0x20 && $0 <= 0x7E }
}

private func parseLastCheck(_ value: Any) throws -> UpdateLastCheck {
    guard let object = value as? [String: Any] else { throw UpdateStateError.wrongType("lastCheck") }
    if let bad = unknownKey(object, allowed: lastCheckKeys, prefix: "lastCheck.") { throw bad }
    guard let atText = object["at"].flatMap(jsonString) else { throw UpdateStateError.wrongType("lastCheck.at") }
    guard let at = parseUpdateTimestamp(atText) else { throw UpdateStateError.invalidTime("lastCheck.at") }
    guard let rawResult = object["result"].flatMap(jsonString), let result = UpdateCheckResult(rawValue: rawResult) else {
        throw UpdateStateError.wrongType("lastCheck.result")
    }
    var failures = 0
    if let raw = object["failures"] {
        guard let n = jsonInteger(raw), n >= 0, n <= maxUpdateFailureCount else {
            throw UpdateStateError.wrongType("lastCheck.failures")
        }
        failures = n
    }
    return UpdateLastCheck(at: at, result: result, failures: failures)
}

private func parseHeld(_ value: Any) throws -> [HeldUpdate] {
    guard let list = value as? [Any] else { throw UpdateStateError.wrongType("held") }
    guard list.count <= maxHeldUpdateVersions else { throw UpdateStateError.tooManyHeld }
    var out: [HeldUpdate] = []
    for item in list {
        guard let object = item as? [String: Any] else { throw UpdateStateError.wrongType("held") }
        if let bad = unknownKey(object, allowed: heldKeys, prefix: "held.") { throw bad }
        guard let rawVersion = object["version"] else { throw UpdateStateError.wrongType("held.version") }
        let version = try versionField(rawVersion, "held.version")
        guard let rawReason = object["reason"].flatMap(jsonString), let reason = HeldUpdateReason(rawValue: rawReason) else {
            throw UpdateStateError.wrongType("held.reason")
        }
        // Same precedence, same version: `updateVersionRefusal` compares holds this way.
        if let v = parseSemVer(version),
            out.contains(where: { parseSemVer($0.version).map { compareSemVer($0, v) == 0 } ?? false })
        {
            throw UpdateStateError.duplicateHeld(version)
        }
        out.append(HeldUpdate(version: version, reason: reason))
    }
    return out
}

/// Parse and validate the update state file.
func parseUpdateState(_ data: Data) -> Result<UpdateState, UpdateStateError> {
    guard data.count <= maxUpdateStateBytes else { return .failure(.tooLarge) }
    guard let value = parseJSONValue(data) else { return .failure(.invalidJSON) }
    guard let root = value as? [String: Any] else { return .failure(.rootNotObject) }
    if let bad = unknownKey(root, allowed: updateStateKeys, prefix: "") { return .failure(bad) }
    guard let version = root["version"].flatMap(jsonInteger), version == updateStateVersion else {
        return .failure(.unsupportedVersion)
    }
    var state = UpdateState()
    do {
        if let v = root["autoCheck"] { state.autoCheck = try boolField(v, "autoCheck") }
        if let v = root["autoInstall"] { state.autoInstall = try boolField(v, "autoInstall") }
        if let v = root["highWater"] { state.highWater = try versionField(v, "highWater") }
        if let v = root["skipped"] { state.skipped = try versionField(v, "skipped") }
        if let v = root["lastCheck"] { state.lastCheck = try parseLastCheck(v) }
        if let v = root["held"] { state.held = try parseHeld(v) }
        if let v = root["etag"] {
            guard let s = jsonString(v) else { return .failure(.wrongType("etag")) }
            guard isStorableUpdateETag(s) else { return .failure(.invalidETag) }
            state.etag = s
        }
    } catch let error as UpdateStateError {
        return .failure(error)
    } catch {
        return .failure(.invalidJSON)
    }
    return .success(state)
}

/// The bytes S2 writes: every key the state sets, keys sorted, defaults written out.
func encodeUpdateState(_ state: UpdateState) -> Data {
    var root: [String: Any] = [
        "version": updateStateVersion, "autoCheck": state.autoCheck, "autoInstall": state.autoInstall,
    ]
    if let v = state.highWater { root["highWater"] = v }
    if let v = state.skipped { root["skipped"] = v }
    if let v = state.etag { root["etag"] = v }
    if let c = state.lastCheck {
        root["lastCheck"] = ["at": formatUpdateTimestamp(c.at), "result": c.result.rawValue, "failures": c.failures]
    }
    if !state.held.isEmpty {
        root["held"] = state.held.map { ["version": $0.version, "reason": $0.reason.rawValue] }
    }
    return (try? JSONSerialization.data(withJSONObject: root, options: [.sortedKeys])) ?? Data("{}".utf8)
}

// MARK: - The file on disk

/// What is on disk. `.invalid` and `.unreadable` are never overwritten by the app
/// (see `effectiveUpdateState`).
enum UpdateStateFile: Equatable {
    case absent
    case unreadable(String)
    case invalid(UpdateStateError)
    case valid(UpdateState)
}

/// The state the app acts on. A file it cannot use turns both automatic
/// behaviours off and holds nothing; a manual check still runs.
///
/// The fail-closed state is for deciding, never for writing back. S2 must not
/// save over a file that reads as `.invalid` or `.unreadable`, after a manual
/// check or any other time: the file may still hold a `highWater` mark or a held
/// list the app cannot read, and overwriting it would erase them. Leave it for
/// the person to fix or remove.
func effectiveUpdateState(_ file: UpdateStateFile) -> UpdateState {
    switch file {
    case .absent: return UpdateState()
    case .unreadable, .invalid: return UpdateState(autoCheck: false, autoInstall: false)
    case .valid(let state): return state
    }
}

func updateStateFile(_ read: CapabilityFileRead) -> UpdateStateFile {
    switch read {
    case .absent: return .absent
    case .unreadable(let why): return .unreadable(why)
    case .bytes(let data):
        switch parseUpdateState(data) {
        case .success(let state): return .valid(state)
        case .failure(let error): return .invalid(error)
        }
    }
}

/// Read through the W1 and W2 rules of `readCapabilityFile`.
func readUpdateState(home: String = NSHomeDirectory()) -> UpdateStateFile {
    updateStateFile(readCapabilityFile(path: home + "/" + updateStateRelativePath, home: home, maxBytes: maxUpdateStateBytes))
}
